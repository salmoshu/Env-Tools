import assert from "node:assert/strict";
import { test } from "node:test";
import { openInstalledApps } from "../electron/installedApps.js";
import { invoke } from "../src/disk/adapter.js";

test("卸载页将名称原样传给设置搜索，名称不会拼入 URI 或 PowerShell 命令", async (t) => {
  const name = '示例 "Alpha" & $(1+1) $&';
  const calls = [];
  const shell = { openExternal: async (url) => calls.push(url) };
  const run = async (file, args, options) => {
    assert.match(file, /\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
    assert.match(args.at(-1), /filter-installed-apps\.ps1$/);
    assert.ok(!args.join(" ").includes(name));
    assert.ok(options.windowsHide && options.timeout > 0);
    calls.push(options.env.ENV_TOOLS_INSTALLED_APP);
  };
  globalThis.window = { api: { diskOpenInstalledApps: value => openInstalledApps(value, shell, run) } };
  t.after(() => { delete globalThis.window; });
  assert.equal(await invoke("open_installed_apps", { name }), true);
  assert.deepEqual(calls, ["ms-settings:appsfeatures", name]);
});

test("没有可用名称或自动筛选失败时保留设置列表，打开设置失败则报告错误", async () => {
  const pages = [];
  const shell = { openExternal: async url => pages.push(url) };
  let attempts = 0;
  const unavailable = async () => { attempts++; throw new Error("unavailable"); };
  for (const name of [undefined, " ", "bad\x00name", "a".repeat(513), "Autodesk Fusion"]) {
    assert.equal(await openInstalledApps(name, shell, unavailable), false);
  }
  assert.deepEqual(pages, Array(5).fill("ms-settings:appsfeatures"));
  const cannotOpen = { openExternal: async () => { throw new Error("cannot open"); } };
  await assert.rejects(openInstalledApps("App", cannotOpen, unavailable), /cannot open/);
  assert.equal(attempts, 1);
});
