import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkVersions, makeFeed } from "./verify-release.mjs";

test("提交中的四个版本一致并阻止标签漂移", () => {
  const v = checkVersions();
  assert.equal(checkVersions(undefined, "v" + v), v);
  assert.throws(() => checkVersions(undefined, "v" + v + ".1"), /Git tag/);
});

test("发布只使用指定平台和版本的资产，缺任一资产时中止", async () => {
  const dir = await mkdtemp(join(tmpdir(), "envtools-feed-"));
  try {
    for (const platform of ["linux", "win32"]) await mkdir(join(dir, "pkg-" + platform));
    await writeFile(join(dir, "pkg-linux/env-tools-desktop-v1.2.3-linux-x64.tar.gz"), "linux");
    await writeFile(join(dir, "pkg-win32/env-tools-setup-v1.2.3-win32-x64.exe"), "setup");
    await assert.rejects(makeFeed(dir, "1.2.3"));
    await writeFile(join(dir, "pkg-win32/env-tools-desktop-v1.2.3-win32-x64.zip"), "zip");
    const result = await makeFeed(dir, "1.2.3");
    assert.notEqual(result.files.linux.sha256, result.files.win32.sha256);
    assert.equal((await readFile(join(dir, "SHA256SUMS"), "utf8")).trim().split("\n").length, 3);
    assert.deepEqual(JSON.parse(await readFile(join(dir, "latest.json"), "utf8")), result);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
