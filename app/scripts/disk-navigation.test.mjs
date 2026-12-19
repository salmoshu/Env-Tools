import test from "node:test";
import assert from "node:assert/strict";
import { DISK_ZH } from "../src/disk/i18n.js";
import { diskNavigation, filterTools } from "../src/disk/navigation.js";

test("磁盘侧栏使用单行标题，清理与系统功能按工作区分组", () => {
  for (const windows of [true, false]) {
    const { main, cleanup, system } = diskNavigation(windows, !windows);
    assert.deepEqual(main.map(item => item.id), ["overview", "cleanup", "deep", "apps", "bin", "more"]);
    assert.equal(main[4].label, windows ? "Recycle Bin" : "Trash");
    assert.deepEqual(cleanup.map(item => item.id), ["dev", "projects", "ai", "browsers", "junk"]);
    assert.deepEqual(system.map(item => item.id), ["uninstall", "startup", "system"]);
    for (const { label, sub } of main) {
      assert.ok(DISK_ZH[label], label);
      assert.equal(sub, undefined);
    }
    for (const { label } of [...cleanup, ...system]) assert.ok(DISK_ZH[label], label);
  }
});

test("更多工具保留低频功能及中英文组合搜索", () => {
  const { groups } = diskNavigation(true);
  const search = term => filterTools(groups, term, key => DISK_ZH[key] || key)
    .flatMap(group => group.items.map(item => item.id));
  assert.deepEqual(search(" 开发   pYtHoN "), ["python"]);
  assert.deepEqual(search("git"), ["worktrees"]);
  assert.deepEqual(search("沙盒"), ["sandboxes"]);
  assert.deepEqual(search("not-a-tool"), []);
  assert.deepEqual(new Set(search("  ")), new Set([
    "models", "python", "worktrees", "desktop", "sandboxes", "dupes", "speed", "health", "history", "about",
  ]));
});

test("Linux 隐藏未实现的卸载、启动项和回收站管理，保留文件分析和浏览器清理", () => {
  const { main, cleanup, system, groups } = diskNavigation(false, false);
  assert.deepEqual(main.map(item => item.id), ["overview", "cleanup", "deep", "apps", "more"]);
  assert.deepEqual(system.map(item => item.id), ["system"]);
  assert.ok(cleanup.some(item => item.id === "browsers"));
  const more = groups.flatMap(group => group.items);
  assert.ok(!more.some(item => ["speed", "sandboxes"].includes(item.id)));
  assert.equal(more.find(item => item.id === "health").sub, "Capacity and forecast");
});
