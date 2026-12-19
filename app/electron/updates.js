const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { pipeline } = require("node:stream/promises");

const UPDATE_FEED = process.env.AI_USAGE_UPDATE_FEED
  || "https://github.com/salmoshu/Env-Tools/releases/latest/download/latest.json";


// v0.7.0 起仓库公开，release 资产匿名可下载：不再需要任何 GitHub token。
// githubHeaders 保留 UA 与 Accept，便于将来扩展私有源。
function githubHeaders(extra = {}) {
  return {
    "User-Agent": "env-tools-app",
    ...extra,
  };
}

function compareVersions(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
}


function pickUpdateAsset(meta, platform = process.platform) {
  if (!/^\d+\.\d+\.\d+$/.test(meta?.version)) throw Error("invalid update version");
  const asset = meta.files?.[platform];
  if (!asset || typeof asset.name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(asset.name)) {
    throw Error("missing or invalid update filename");
  }
  const installer = platform === "win32" && asset.name.endsWith(".exe");
  const archive = platform === "win32" ? asset.name.endsWith(".zip") : asset.name.endsWith(".tar.gz");
  if ((!installer && !archive) || (asset.installer && !installer)) throw Error("unexpected update package type");
  if (typeof asset.sha256 !== "string" || !/^[a-fA-F0-9]{64}$/.test(asset.sha256)) throw Error("missing or invalid sha256");
  if (asset.url && new URL(asset.url).protocol !== "https:") throw Error("non-HTTPS update URL");
  return { name: asset.name, installer, sha256: asset.sha256.toLowerCase(), url: asset.url };
}

// Stream the response once. Publish the filename only after the full byte
// count and the mandatory digest match the same release manifest.
async function saveVerified(res, file, asset, progress) {
  if (!res.ok || !res.body) throw Error(`download failed: HTTP ${res.status}`);
  const size = Number(res.headers.get("content-length")) || 0;
  let received = 0, percent = 0;
  const hash = createHash("sha256");
  const partial = file + ".part";
  const handle = await fs.promises.open(partial, "wx", 0o600);
  try {
    await pipeline(res.body, async function* track(source) {
      for await (const chunk of source) {
        hash.update(chunk);
        received += chunk.byteLength;
        const next = size ? Math.min(99, Math.floor(100 * received / size)) : 0;
        if (next > percent) progress(percent = next);
        yield chunk;
      }
    }, handle.createWriteStream());
    if (!received || (size && size !== received)) throw Error("incomplete update download");
    if (hash.digest("hex") !== asset.sha256) throw Error("sha256 mismatch");
    await fs.promises.rename(partial, file);
    progress(100);
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.promises.unlink(partial).catch(() => {});
    throw error;
  }
}

function registerUpdates({ app, ipcMain, liveWindows, fetchViaNet, launch = spawn }) {
  let lastUpdateInfo = null;
  let installing = false;
  let generation = 0;

  ipcMain.handle("update-check", async () => {
    const request = ++generation;
    lastUpdateInfo = null;
    const current = app.getVersion();
    try {
      let meta;
      try {
        const res = await fetchViaNet(UPDATE_FEED, {
          headers: githubHeaders(),
          timeoutMs: 20000,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        meta = await res.json();
      } catch (feedErr) {
        // 兜底：latest 短链延迟时，走公开 GitHub API 定位 latest.json
        const api = await fetchViaNet("https://api.github.com/repos/salmoshu/Env-Tools/releases/latest", {
          headers: githubHeaders({ Accept: "application/vnd.github+json" }),
          timeoutMs: 20000,
        });
        if (!api.ok) {
          throw new Error(
            `feed HTTP ${String(feedErr.message || feedErr).slice(0, 40)}; api HTTP ${api.status}`,
          );
        }
        const release = await api.json();
        const metaAsset = (release.assets || []).find((a) => a.name === "latest.json");
        if (!metaAsset) throw new Error("latest release has no latest.json");
        const res2 = await fetchViaNet(metaAsset.browser_download_url, {
          headers: githubHeaders(),
          timeoutMs: 30000,
        });
        if (!res2.ok) throw new Error(`latest.json download HTTP ${res2.status}`);
        meta = JSON.parse(await res2.text());
        // 记录平台资产的直链，下载时匿名走 browser_download_url
        for (const key of Object.keys(meta.files || {})) {
          const match = (release.assets || []).find((a) => a.name === meta.files[key].name);
          if (match) meta.files[key].url = match.browser_download_url;
        }
      }
      if (!/^\d+\.\d+\.\d+$/.test(meta?.version)) throw Error("invalid update version");
      const available = compareVersions(meta.version, current) > 0;
      const asset = available ? pickUpdateAsset(meta) : null;
      if (generation !== request) throw Error("superseded update check");
      lastUpdateInfo = available ? meta : null;
      return {
        ok: true,
        current,
        latest: meta.version,
        available,
        asset: asset ? asset.name : null,
      };
    } catch (err) {
      return { ok: false, error: err.message, current };
    }
  });

  function sendUpdateProgress(payload) {
    for (const w of liveWindows()) w.webContents.send("update-progress", payload);
  }

  ipcMain.handle("update-install", async () => {
    if (!app.isPackaged) return { ok: false, error: "auto-update works only in packaged builds" };
    if (installing) return { ok: false, error: "an update is already running" };
    const info = lastUpdateInfo;
    if (!info) return { ok: false, error: "no pending update — run check first" };
    installing = true;
    let work;
    try {
      const asset = pickUpdateAsset(info);
      const url = asset.url || `https://github.com/salmoshu/Env-Tools/releases/download/v${info.version}/${asset.name}`;
      const currentDir = path.dirname(app.getPath("exe"));
      const exeName = process.platform === "win32" ? "Env-Tools.exe" : "Env-Tools";
      const backend = path.join(currentDir, "resources", "app", "backend-rs", "target", "release",
        process.platform === "win32" ? "env-tools-api.exe" : "env-tools-api");
      if (!asset.installer && !fs.existsSync(backend)) throw Error("backend binary missing");
      work = await fs.promises.mkdtemp(path.join(app.getPath("temp"), "env-tools-update-"));
      const file = path.join(work, asset.name);
      const progress = percent => sendUpdateProgress({ phase: "download", percent });
      progress(0);
      const response = await fetchViaNet(url, {
        headers: githubHeaders({ Accept: "application/octet-stream" }), timeoutMs: 300000,
      });
      await saveVerified(response, file, asset, progress);
      sendUpdateProgress({ phase: "install", percent: 100 });
      const child = launch(asset.installer ? file : backend,
        asset.installer ? ["/S"] : ["apply-update", "--archive", file, "--cur", currentDir, "--exe", exeName],
        { detached: true, stdio: "ignore", windowsHide: true });
      await once(child, "spawn");
      child.unref();
      sendUpdateProgress({ phase: "restart", percent: 100 });
      setTimeout(() => app.quit(), 1500);
      return { ok: true };
    } catch (err) {
      installing = false;
      if (work) await fs.promises.rm(work, { recursive: true, force: true }).catch(() => {});
      return { ok: false, error: err.message };
    }
  });
}

module.exports = { registerUpdates, compareVersions, pickUpdateAsset, saveVerified };
