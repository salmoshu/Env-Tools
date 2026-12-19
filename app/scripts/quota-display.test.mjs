import assert from "node:assert/strict";
import { test } from "node:test";
import { DISPLAY_SELECTION_KEY, readDisplaySelection, writeDisplaySelection } from "../src/utils.js";
import { quotaWeeklyChoices, quotaWeeklySnapshot } from "../src/quotaProviders.js";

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
