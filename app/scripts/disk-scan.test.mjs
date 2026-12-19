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
