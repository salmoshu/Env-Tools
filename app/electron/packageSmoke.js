// An explicit offline self-test for packagers and the installer. Exercise the
// real preload, production renderer and bundled native binary with no live IPC.
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");

function prepare(app, ipcMain) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "envtools-smoke-"));
  app.setPath("userData", dir);
  app.setPath("sessionData", dir);
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch("disable-background-networking");
  app.on("quit", () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* cache still held by Chromium */ }
  });
  return {
    handle(channel) {
      ipcMain.handle(channel, () => {
        if (channel === "list-targets") return { targets: [{ id: "local", label: "Local", kind: "local" }] };
        if (channel === "get-settings") return { ok: true };
        if (channel === "window-is-maximized") return false;
        return { ok: false, error: "offline smoke test" };
      });
    },
    on() {},
  };
}

async function run({ app, BrowserWindow, backend }) {
  const version = execFileSync(backend, ["--version"], { encoding: "utf8", timeout: 15000, windowsHide: true }).trim();
  if (version !== "env-tools-api " + app.getVersion()) throw Error("Backend version mismatch: " + version);
  const window = new BrowserWindow({
    show: false,
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false },
  });
  const errors = [];
  window.webContents.on("preload-error", (_, file, err) => errors.push(file + " " + err.message));
  window.webContents.on("render-process-gone", (_, details) => errors.push(details.reason));
  window.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] },
    (_details, cb) => cb({ cancel: true }));
  await window.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  const loaded = await window.webContents.executeJavaScript(`
    (async () => {
      if (typeof window.api?.componentDetect !== "function") return false;
      for (let i=0; i<100; i++) {
        if (document.querySelectorAll(".main-tab").length >= 3) return true;
        await new Promise(resolve => setTimeout(resolve, 60));
      }
      return false;
    })()
  `);
  if (errors.length || !loaded) throw Error("Window failed to initialize " + errors.join(", "));
  console.log("[smoke] desktop and " + version + " ready");
}

module.exports = { prepare, run };
