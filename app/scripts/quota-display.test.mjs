import assert from "node:assert/strict";
import { test } from "node:test";
import { DISPLAY_SELECTION_KEY, readDisplaySelection, writeDisplaySelection } from "../src/utils.js";
import { quotaWeeklyChoices, quotaWeeklySnapshot, updateWeeklySnapshot } from "../src/quotaProviders.js";

test("首次启动、无效配置和显式清空都保持无卡片，已有选择继续生效", (ctx) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  ctx.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  });
  const store = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) },
  });
  assert.equal(readDisplaySelection().size, 0);
  assert.equal(store.size, 0);
  for (const invalid of ["unexpected", "false", "null", "{}", '[null, 13, " "]']) {
    store.set(DISPLAY_SELECTION_KEY, invalid);
    assert.equal(readDisplaySelection().size, 0);
  }
  store.set(DISPLAY_SELECTION_KEY, '["OpenAI Codex","GLM"]');
  assert.deepEqual([...readDisplaySelection()], ["OpenAI Codex", "GLM"]);
  writeDisplaySelection(new Set(["Kimi Code"]));
  assert.deepEqual([...readDisplaySelection()], ["Kimi Code"]);
  writeDisplaySelection(new Set());
  assert.equal(store.get(DISPLAY_SELECTION_KEY), "[]");
  assert.equal(readDisplaySelection().size, 0);
});

test("周窗口只列出已勾选供应商，当前供应商被隐藏后自动切换", () => {
  const accounts = [
    { provider: "Kimi Code", account_id: "default" },
    { provider: "OpenAI Codex", account_id: "default" },
    { provider: "GLM", account_id: "default" },
    { provider: "DeepSeek", account_id: "default" },
  ];
  const selected = new Set(["Kimi Code", "OpenAI Codex"]);
  const choices = quotaWeeklyChoices(accounts, selected, "glm");
  assert.deepEqual(choices.options.map((item) => item.key), ["kimi", "codex"]);
  assert.equal(choices.provider, "kimi");
  assert.equal(choices.account.provider, "Kimi Code");
  assert.equal(quotaWeeklyChoices(accounts, selected, "codex").provider, "codex");
  assert.equal(quotaWeeklyChoices(accounts, new Set(["GLM"]), "kimi").provider, "glm");
  const unavailable = quotaWeeklyChoices([], new Set(["GLM"]), "glm");
  assert.equal(unavailable.provider, "glm");
  assert.equal(unavailable.account, null);
  assert.equal(quotaWeeklyChoices(accounts, new Set(["DeepSeek"]), "kimi").provider, "deepseek");
  assert.equal(quotaWeeklyChoices(accounts, new Set(["DeepSeek"]), "kimi").account.provider, "DeepSeek");
  assert.equal(quotaWeeklyChoices(accounts, new Set(), "kimi").options.length, 0);
});

test("切换账号或供应商时只渲染当前查询的周额度快照", () => {
  const kimi = { key: "kimi", weeks: [{ total: 10 }], references: { seven_day: 20 } };
  const codex = { key: "codex", weeks: [{ total: 30 }], references: { seven_day: 40 } };
  assert.equal(quotaWeeklySnapshot(kimi, "codex"), null);
  assert.equal(quotaWeeklySnapshot(codex, "codex"), codex);
  assert.equal(quotaWeeklySnapshot({ key: "kimi", failed: true }, "codex"), null);
  assert.equal(quotaWeeklySnapshot(kimi, ""), null);
});

test("实时服务离线时仍可选择历史账号，账号不重复且不跨厂商", () => {
  const history = [
    { key: "codex", account_id: "work" },
    { key: "codex", account_id: "personal" },
    { key: "kimi", account_id: "other" },
  ];
  const selected = new Set(["OpenAI Codex"]);
  const offline = quotaWeeklyChoices([], selected, "codex", history, "personal");
  assert.deepEqual(offline.accounts.map(a => a.account_id), ["work", "personal"]);
  assert.equal(offline.account.account_id, "personal");
  const online = quotaWeeklyChoices([{ provider: "OpenAI Codex", account_id: "work", label: "Work" }],
    selected, "codex", history);
  assert.equal(online.accounts.length, 2);
  assert.equal(online.account.label, "Work");
});

test("周图失败时标明上次成功时间，查询之间不互相覆盖", () => {
  const cache = new Map();
  const a = JSON.stringify(["local", "codex", "work", "monday", "30"]);
  const b = JSON.stringify(["ssh:lab", "codex", "work", "monday", "30"]);
  const sample = { ok: true, weeks: [{ total: 123 }] };
  updateWeeklySnapshot(cache, a, sample, 200);
  assert.equal(updateWeeklySnapshot(cache, b, { ok: false }, 300).weeks, undefined);
  const stale = updateWeeklySnapshot(cache, a, undefined, 400);
  assert.equal(stale.stale, true);
  assert.equal(stale.updatedAt, 200);
  assert.equal(stale.weeks[0].total, 123);
  assert.equal(updateWeeklySnapshot(cache, a, sample, 500).stale, undefined);
  for (let i = 0; i < 20; i++) updateWeeklySnapshot(cache, String(i), sample);
  assert.equal(cache.size, 16);
});
