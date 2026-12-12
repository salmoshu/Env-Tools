import test from "node:test";
import assert from "node:assert/strict";
import { DISK_ZH } from "../src/disk/i18n.js";
import { diskNavigation, filterTools } from "../src/disk/navigation.js";

test("磁盘保留六个常用入口，另外十五页在更多工具中各出现一次", () => {
  for (const windows of [true, false]) {
    const { main, groups, tools } = diskNavigation(windows);
    assert.deepEqual(main.map(i => i.id), ["overview", "junk", "deep", "dupes", "uninstall", "bin", "more"]);
    assert.equal(main[5].label, windows ? "Recycle Bin" : "Trash");
    const entries = groups.flatMap(g => g.items);
    assert.equal(entries.length, 15);
    assert.deepEqual(tools, new Set([
      "dev", "models", "python", "projects", "worktrees", "ai", "sandboxes", "system",
      "desktop", "browsers", "speed", "startup", "health", "history", "about",
    ]));
    for (const group of groups) assert.ok(DISK_ZH[group.group], group.group);
    for (const { label, sub } of [...main, ...entries]) {
      if (label !== "Python") assert.ok(DISK_ZH[label], label);
      if (!sub.startsWith("node_modules")) assert.ok(DISK_ZH[sub], sub);
    }
  }
});

test("更多工具支持中文、英文、原功能名和组合搜索，清空后恢复全部分组", () => {
  const { groups } = diskNavigation(true);
  const search = term => filterTools(groups, term, key => DISK_ZH[key] || key)
    .flatMap(group => group.items.map(item => item.id));
  assert.deepEqual(search(" 开发   pYtHoN "), ["python"]);
  assert.deepEqual(search("git"), ["worktrees"]);
  assert.deepEqual(search("Docker"), ["system"]);
  assert.deepEqual(search("沙盒"), ["sandboxes"]);
  assert.deepEqual(search("浏览器"), ["browsers"]);
  assert.deepEqual(search("not-a-tool"), []);
  assert.equal(search("  ").length, 15);
});
