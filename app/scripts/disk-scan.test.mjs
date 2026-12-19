import { test } from "node:test";
import assert from "node:assert/strict";
import { driveRoot, mountKey } from "../src/disk/drivePaths.js";

test("盘符切换始终传入根目录，Linux 保留大小写和反斜杠", () => {
  assert.equal(driveRoot("D:", true), "D:\\");
  assert.equal(driveRoot(" E:\\ ", true), "E:\\");
  assert.equal(mountKey("e:", true), mountKey("E:/", true));
  assert.equal(driveRoot("\\\\host\\share", true), "\\\\host\\share");
  assert.notEqual(mountKey("/mnt/data", false), mountKey("/mnt/Data", false));
  assert.notEqual(mountKey("/mnt/data\\", false), mountKey("/mnt/data", false));
  assert.equal(mountKey("/", false), "/");
});

import { cleanKind, scanStamps } from "../src/disk/cleanSelection.js";

test("清理确认按恢复方式区分环境、手动重装、模型和用户文件", () => {
  assert.equal(cleanKind({ rule_id: "conda-envs", restore: "never" }), "environment");
  assert.equal(cleanKind({ rule_id: "docker", restore: "never" }), "docker");
  assert.equal(cleanKind({ rule_id: "ollama", category: "ml_models", restore: "manual" }), "model");
  assert.equal(cleanKind({ restore: "manual" }), "manual");
  assert.equal(cleanKind({ restore: "automatic" }), "cache");
  assert.equal(cleanKind({ restore: "never" }), "userfile");
  assert.equal(cleanKind({}), "userfile");
  assert.deepEqual(scanStamps([null, { path: "one", stamp: null }, { path: "two", stamp: "scanned" }]), { two: "scanned" });
});
