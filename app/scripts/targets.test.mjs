import { test } from "node:test";
import assert from "node:assert/strict";
import { localAction } from "../electron/targets.js";
import { latestUsage } from "../src/usageTarget.js";

test("账号操作必须显式指向本机，SSH、WSL 和缺失目标一律拒绝", async () => {
  const calls = [];
  const handler = localAction((event, provider, id) => calls.push([provider, id]));
  for (const target of [undefined, null, "", "ssh:host", "wsl:Ubuntu", "codex", {}]) {
    assert.equal((await handler({}, target, "codex", "default")).ok, false);
  }
  assert.equal(calls.length, 0);
  for (const target of ["local", "aggregate"]) await handler({}, target, "codex", "work");
  assert.deepEqual(calls, [["codex", "work"], ["codex", "work"]]);
});

test("切换目标、连续刷新和离开页面都会使旧的配额响应失效", async () => {
  const pending = [], received = [];
  const usage = latestUsage(() => new Promise(resolve => pending.push(resolve)), value => received.push(value));
  const a = usage.refresh("ssh:a");
  const b = usage.refresh("ssh:b");
  const c = usage.refresh("ssh:b");
  pending[2]({ data: 3 });
  pending[1]({ data: 2 });
  pending[0]({ data: 1 });
  await Promise.all([a, b, c]);
  assert.deepEqual(received, [{ target: "ssh:b", payload: { data: 3 } }]);
  const d = usage.refresh("ssh:a");
  usage.cancel();
  pending[3]({ data: 4 });
  await d;
  assert.equal(received.length, 1);
});

import { connections, migrateConnections } from "../electron/targets.js";
import { registerAnalytics } from "../electron/analyticsIpc.js";

test("旧 SSH 连接按主机、用户和端口迁移，删除其中一个不影响另一条", () => {
  const legacy = [22, 2222].map(port => ({ id: "ssh:dev", host: "dev", port, user: "a" }));
  const entries = migrateConnections([...legacy, { ...legacy[0], user: "b" }, {}, legacy[0]]);
  assert.equal(new Set(entries.map(c => c.id)).size, 3);
  assert.deepEqual(connections(entries.slice(1)), entries.slice(1));
  assert.throws(() => connections([{ host: "dev", port: 70000 }]));
});

test("汇总图表、速率和校准均只查本机加 WSL，SSH 断开不回落到本机", async () => {
  const calls = [], handlers = {};
  registerAnalytics({
    ipcMain: { handle: (name, fn) => { handlers[name] = (...args) => fn(null, ...args); } },
    resolveTargetAgent: id => id === "ssh:b" ? { base: "remote", historyScope: "ssh:dev" } : null,
    backendFetch: async (path, _, payload) => {
      calls.push([path, payload]);
      return { ok: true, tokens: 10, failedSources: 1 };
    },
    fetchWithTimeout: async (url, opts) => {
      calls.push([url, opts]);
      return { ok: true, json: async () => ({ ok: true, tokens: 100 }) };
    },
  });
  await handlers["get-analytics"](30, "all", "aggregate");
  await handlers["get-live-rate"]("all", "aggregate", true);
  const r = await handlers["get-analytics-rolling"]("codex", 100, "aggregate", { pct: 10, window: 200 });
  assert.equal(r.tokens, 10);
  assert.equal(r.coverageComplete, false);
  assert.equal(calls.length, 4);
  assert.ok(calls.slice(0, 3).every(([path]) => path.includes("aggregate=1")));
  assert.equal(calls[3][1].complete, false);
  assert.equal((await handlers["get-analytics"](30, "all", "ssh:gone")).ok, false);
  assert.equal(calls.length, 4);
  await handlers["get-quota-weekly"]("ssh:b", "codex", "work", "sunday");
  assert.match(calls[4][0], /^remote\/api\/quota\/history\/weekly\?.*scope=ssh%3Adev/);
});

test("远程账号历史走当前连接，保存失败不能误报已记录", async () => {
  const handlers = {}, calls = [];
  registerAnalytics({
    ipcMain: { handle: (name, fn) => { handlers[name] = (...args) => fn(null, ...args); } },
    resolveTargetAgent: () => ({ base: "remote", historyScope: "ssh:lab" }),
    backendFetch: () => { throw Error("unexpected local call"); },
    fetchWithTimeout: async (url) => {
      calls.push(url);
      return { ok: true, json: async () => url.endsWith("/record")
        ? { ok: false, recorded: false, reason: "history_write_failed" }
        : { ok: true, accounts: [], tokens: 42 } };
    },
  });
  await handlers["get-quota-history-accounts"]("ssh:b");
  assert.match(calls[0], /^remote\/api\/quota\/history\/accounts\?scope=ssh%3Alab/);
  const result = await handlers["get-analytics-rolling"]("codex", 100, "ssh:b", { window: 600, pct: 17, account: "work" });
  assert.equal(result.recorded, false);
  assert.equal(result.historyError, "history_write_failed");
  assert.equal(result.tokens, 42);
});

test("目标列表复用已解码的发行版名，Linux 后端不提供不可读的 Windows 发行版", async () => {
  const { registerTargets } = await import("../electron/sshTargets.js");
  function targets(listDistros) {
    const handlers = {};
    registerTargets({
      ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
      app: { on() {} }, listDistros, currentOsLabel: () => "Local", hostname: "test-pc", hasBackend: () => true,
    });
    return handlers["list-targets"]();
  }
  const win = await targets(async () => ["发行版 A", "docker-desktop", "Ubuntu"]);
  assert.deepEqual(win.targets.map(t => t.id), ["aggregate", "local", "wsl:发行版 A", "wsl:Ubuntu"]);
  assert.equal(win.targets[1].device, "test-pc · Local");
  assert.equal(win.targets[0].includesWsl, true);
  const linux = await targets(null);
  assert.equal(linux.targets[0].includesWsl, false);
  assert.ok(linux.targets.every(t => t.kind !== "wsl" && !t.label.includes("WSL")));
});
