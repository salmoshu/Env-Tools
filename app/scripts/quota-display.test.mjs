import assert from "node:assert/strict";
import { test } from "node:test";
import { DISPLAY_SELECTION_KEY, readDisplaySelection, writeDisplaySelection } from "../src/utils.js";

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
