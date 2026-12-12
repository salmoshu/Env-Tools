import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DISK_ZH, dt } from "../src/disk/i18n.js";
import { cleanJunk, junkBytes, junkView } from "../src/disk/junkModel.js";

const file = { label: "portable.exe", path: "/dl/tools/portable.exe", stamp: "scan", size_bytes: 80, safe: true, stale_days: 90 };
const temp = { label: "User temporary files", path: "/temp", location: "user-temp", size_bytes: 140, safe: true };
const admin = { ...temp, path: "/system", location: "system-temp", needs_admin: true };
const partial = { ...temp, path: "/locked", location: "crash-dumps", read_error: "access" };
const groups = [
  { id: "cache", title: "Temporary files and caches", items: [temp, admin, partial], cleanable: true },
  { id: "download", title: "Installers and executables", items: [file, { ...file, path: "/second", size_bytes: 50, stale_days: 180 }], cleanable: true },
  { id: "large", title: "Large", items: [file], cleanable: true },
  { id: "info", title: "Prefetch", items: [{ ...temp, path: "/prefetch" }], cleanable: false },
];
const view = (query = "", filter = "all", order = "size") =>
  junkView(groups, query, filter, order, s => DISK_ZH[s] || s);

test("清理确认和搜索保留路径中的美元符、花括号和特殊文件名", () => {
  const name = "D:/Downloads/$$/logs-$&-{size}.bak";
  assert.equal(dt("{path} {size}", { path: name, size: "1 MB" }), name + " 1 MB");
  assert.equal(dt("constructor"), "constructor");
  const items = [{ ...file, path: name }];
  assert.equal(junkView([{ ...groups[1], items }], "$& {size}", "review", "size", dt).candidates[0].path, name);
});

test("垃圾文件只计一次，推荐项排除个人文件、管理员目录、无法完整读取和仅供查看的目录", () => {
  const report = view();
  assert.deepEqual(report.counts, { all: 6, review: 4, recommended: 1, info: 1 });
  assert.equal(junkBytes(report.candidates), 550);
  assert.deepEqual(report.recommended.map(i => i.path), [temp.path]);
  assert.equal(view("", "info").candidates.length, 0);
});

test("中文分类和路径组合搜索后，批量清理只处理筛选结果，按修改时间排序不改变原数据", () => {
  assert.deepEqual(view("安装包 TOOLS", "review").candidates.map(i => i.path), [file.path]);
  assert.equal(view("tools").recommended.length, 0);
  assert.equal(view("", "all", "oldest").rows[0].items[0].path, "/second");
  assert.equal(groups[1].items[0].path, file.path);
});

test("一批中部分失败仍汇总已移入的项，逐文件携带快照，受保护目录只传位置 id", async () => {
  const items = view().rows.flatMap(g => g.items).filter(i => [file.path, temp.path, "/prefetch"].includes(i.path));
  const calls = [];
  const result = await cleanJunk(items, async (command, args) => {
    calls.push([command, args]);
    if (command === "clean_locations") throw new Error("location failed");
    return { freed_bytes: 80, moved: 1, errors: ["skipped"] };
  }, "progress", () => {});
  assert.deepEqual(calls, [
    ["clean_paths", { paths: [file.path], stamps: { [file.path]: "scan" }, source: "Junk files" }],
    ["clean_locations", { ids: ["user-temp"], token: "progress" }],
  ]);
  assert.equal(result.bytes, 80);
  assert.equal(result.moved, 1);
  assert.deepEqual(result.errors, ["skipped", "Error: location failed"]);
});

test("后端垃圾文件分类和清理位置在中文界面有翻译", () => {
  const rust = fs.readFileSync(new URL("../backend-rs/src/junk.rs", import.meta.url), "utf8");
  for (const section of [rust.split("const PERSONAL:")[1].split("];")[0], rust.split("for (id, label) in [")[1].split("] {")[0]]) {
    for (const [, key] of section.matchAll(/"([^"]+)"/g)) {
      if (/^[A-Z]/.test(key)) assert.ok(DISK_ZH[key], key);
    }
  }
});
