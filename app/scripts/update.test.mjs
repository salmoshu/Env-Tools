import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { saveVerified, pickUpdateAsset, registerUpdates } from "../electron/updates.js";

const bytes = Buffer.from("release package fixture".repeat(8192));
const digest = createHash("sha256").update(bytes).digest("hex");
const manifest = {
  version: "1.0.2",
  files: {
    linux: { name: "app.tar.gz", sha256: digest },
    win32: { name: "app.exe", installer: true, sha256: digest.toUpperCase() },
  },
};

test("更新清单要求摘要、平台类型和单一文件名", () => {
  for (const patch of [
    { sha256: undefined }, { sha256: "x".repeat(64) }, { installer: true },
    { name: "../app.tar.gz" }, { name: "C:\\app.tar.gz" }, { name: "app.exe" }, { url: "http://invalid/" },
  ]) {
    const meta = { version: manifest.version, files: { linux: { ...manifest.files.linux, ...patch } } };
    assert.throws(() => pickUpdateAsset(meta, "linux"));
  }
  assert.equal(pickUpdateAsset(manifest, "win32").sha256, digest);
  assert.equal(pickUpdateAsset(manifest, "linux").installer, false);
});

test("下载截断或校验失败时不留下可执行包，完整下载才到 100%", async () => {
  const d = await mkdtemp(join(tmpdir(), "envtools-update-test-"));
  try {
    const file = join(d, "app.exe");
    const asset = pickUpdateAsset(manifest, "win32");
    const progress = [];
    const track = n => progress.push(n);
    const res = (body, size) => new Response(body, { headers: { "Content-Length": String(size) } });
    await assert.rejects(saveVerified(res(bytes, bytes.length + 1), file, asset, track), /incomplete/);
    await assert.rejects(saveVerified(res("wrong", 5), file, asset, track), /sha256/);
    assert.deepEqual(await readdir(d), []);
    assert.ok(!progress.includes(100));
    await saveVerified(res(bytes, bytes.length), file, asset, track);
    assert.equal(progress.at(-1), 100);
    assert.deepEqual(await readFile(file), bytes);
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});

test("后续更新检查失败时清除旧目标，不启动安装器", async () => {
  const callbacks = {};
  let response = manifest;
  registerUpdates({
    app: { isPackaged: true, getVersion: () => "1.0.1" },
    ipcMain: { handle: (key, cb) => { callbacks[key] = cb; } },
    fetchViaNet: async () => Response.json(response),
    launch: () => assert.fail("unexpected installer"),
  });
  assert.equal((await callbacks["update-check"]()).available, true);
  response = { version: "1.0.3", files: {} };
  assert.equal((await callbacks["update-check"]()).ok, false);
  assert.match((await callbacks["update-install"]()).error, /no pending update/);
});
