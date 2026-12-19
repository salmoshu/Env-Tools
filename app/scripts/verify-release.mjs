// Invoke on a clean checkout, the expanded target-specific bundle or the merged
// CI artifacts. No command in this file installs an app or publishes a release.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createReadStream, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve, dirname, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import assert from "node:assert/strict";
import { pickUpdateAsset } from "../electron/updates.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const text = file => readFileSync(file, "utf8").trim();
const json = file => JSON.parse(text(file));

export function checkVersions(dir = root, tag) {
  const v = text(join(dir, "VERSION"));
  assert.match(v, /^\d+\.\d+\.\d+$/, "Invalid VERSION");
  const backend = join(dir, "app/backend-rs");
  const pkg = json(join(dir, "app/package.json"));
  assert.equal(pkg.version, v, "package.json version");
  const cargo = text(join(backend, "Cargo.toml")).split(/^\[(?!package\])/m)[0];
  assert.equal(cargo.match(/^version\s*=\s*"([^"]+)"/m)?.[1], v, "Cargo.toml version");
  const lock = text(join(backend, "Cargo.lock"));
  assert.equal(lock.match(/^name = "env-tools-api"\r?\nversion = "([^"]+)"/m)?.[1], v, "Cargo.lock version");
  if (tag !== undefined) assert.equal(tag, "v" + v, "Git tag and VERSION disagree");
  return v;
}

function requireFile(file) {
  const stat = lstatSync(file);
  assert.ok(stat.isFile() && stat.size > 0, "Missing or empty file " + file);
}

function checkTree(src, dst) {
  for (const item of readdirSync(src, { withFileTypes: true })) {
    const a = join(src, item.name), b = join(dst, item.name);
    if (item.isDirectory()) checkTree(a, b);
    else {
      requireFile(b);
      assert.ok(readFileSync(a).equals(readFileSync(b)), "Stale bundled asset " + relative(root, a));
    }
  }
}

export function verifyPackage(dir, platform, version, smoke) {
  assert.ok(["win32","linux"].includes(platform), "Unexpected platform");
  const win = platform === "win32";
  const exe = join(dir, win ? "Env-Tools.exe" : "Env-Tools");
  const res = join(dir, "resources"), app = join(res, "app");
  const backend = join(app, "backend-rs/target/release", win ? "env-tools-api.exe" : "env-tools-api");
  const required = [exe, backend,
    ...["package.json", "dist/index.html", "dist/assets/app.js", "dist/assets/index.css",
      "electron/main.js", "electron/preload.js"].map(f => join(app, f)),
    ...["scripts/setup.sh", "scripts/setup.ps1", "scripts/tools.sh", "scripts/tools.ps1",
      "linux/nodejs/runtime-check.sh", "linux/ai-tools/setup_ai_tools.sh",
      "linux/ai-tools/codex-profile/codex", "linux/ai-tools/codex-profile/codex-resolve.cjs",
      "windows/nodejs/runtime-check.ps1", "windows/ai-tools/setup_ai_tools.ps1",
      "windows/zcode/setup_zcode.ps1", "windows/openssh/setup_openssh.ps1"].map(f => join(res, f))];
  if (win) required.push(join(dir, "Start-EnvTools.ps1"), join(app, "agent/env-agent-linux"));
  required.forEach(requireFile);
  assert.equal(text(join(res, "VERSION")), version);
  assert.equal(json(join(app, "package.json")).version, version);
  checkTree(join(root, "app/electron"), join(app, "electron"));
  checkTree(join(root, "app/dist"), join(app, "dist"));
  for (const name of ["linux", "windows"]) {
    for (const rel of readdirSync(join(res, name), { recursive: true })) {
      const file = join(res, name, rel);
      assert.doesNotMatch(rel, /(?:^|[\\/])(?:kdesk|runtime|log|\.node-[^\\/]*)(?:[\\/]|$)/i,
        "Local install files in distribution: " + rel);
      if (/\.sh$|[\\/]codex-profile[\\/]codex$/.test("/" + rel)) {
        assert.ok(!readFileSync(file).includes(13), "Unexpected CR in shell file " + rel);
      }
    }
  }
  if (!smoke) return;
  assert.equal(process.platform, platform, "Smoke test requires a native runner");
  const invoke = (command, args) => {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const r = spawnSync(command, args, { cwd: dir, env, encoding: "utf8", windowsHide: true, timeout: 50000 });
    if (r.error) throw r.error;
    assert.equal(r.status, 0, [command, r.stdout, r.stderr].join("\n"));
    return r.stdout.trim();
  };
  assert.equal(invoke(backend, ["--version"]), "env-tools-api " + version);
  invoke(exe, ["--envtools-smoke"]);
}

async function sha256(file) {
  requireFile(file);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export async function makeFeed(dir, version) {
  const win = `env-tools-setup-v${version}-win32-x64.exe`;
  const zip = `env-tools-desktop-v${version}-win32-x64.zip`;
  const linux = `env-tools-desktop-v${version}-linux-x64.tar.gz`;
  const meta = { version, files: {
    win32: { name: win, installer: true, sha256: await sha256(join(dir, "pkg-win32", win)) },
    linux: { name: linux, sha256: await sha256(join(dir, "pkg-linux", linux)) },
  }};
  const sums = ["win32", "linux"].map(key => {
    const asset = pickUpdateAsset(meta, key);
    return asset.sha256 + "  " + asset.name;
  });
  sums.push((await sha256(join(dir, "pkg-win32", zip))) + "  " + zip);
  writeFileSync(join(dir, "latest.json"), JSON.stringify(meta, null, 2) + "\n");
  writeFileSync(join(dir, "SHA256SUMS"), sums.join("\n") + "\n");
  return meta;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { values } = parseArgs({ options: {
    tag: { type: "string" }, package: { type: "string" }, platform: { type: "string" },
    smoke: { type: "boolean" }, artifacts: { type: "string" },
  }});
  const v = checkVersions(root, values.tag);
  if (values.smoke) assert.ok(values.package, "--smoke needs --package");
  if (values.package) verifyPackage(resolve(values.package), values.platform, v, values.smoke);
  if (values.artifacts) await makeFeed(resolve(values.artifacts), v);
  console.log("Env-Tools v" + v + " verified", values);
}
