import test from "node:test";
import assert from "node:assert/strict";
import { invoke } from "../src/disk/adapter.js";

test("磁盘扫描合并相同并发查询，参数不同和失败后重试独立执行", async () => {
  const calls = [];
  const deferred = [];
  globalThis.window = { api: {
    diskInvoke: (cmd, args) => new Promise((resolve, reject) => {
      calls.push([cmd, args]);
      deferred.push({ resolve, reject });
    }),
  } };
  try {
    const a = invoke("overview_map", { root: "C:" });
    const b = invoke("overview_map", { root: "C:" });
    const c = invoke("overview_map", { root: "D:" });
    assert.equal(calls.length, 2);
    deferred[0].resolve(1);
    deferred[1].reject(Error("offline"));
    await assert.rejects(c, /offline/);
    assert.deepEqual(await Promise.all([a, b]), [1, 1]);
    const retry = invoke("overview_map", { root: "D:" });
    assert.equal(calls.length, 3);
    deferred[2].resolve(2);
    assert.equal(await retry, 2);
  } finally { delete globalThis.window; }
});
