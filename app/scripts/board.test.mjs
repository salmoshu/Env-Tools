import assert from "node:assert/strict";
import { test } from "node:test";
import { boardPercent, boardQuotaView } from "../src/boardQuota.js";

const kimi = { provider: "Kimi Code", windows: [
  { label: "5h Window", used_percent: 0 }, { label: "7d Window", used_percent: 59 },
  { label: "Monthly Total", used_percent: 78.5 },
] };
const codex = { provider: "OpenAI Codex", windows: [{ label: "7d Window", used_percent: 99.4 }] };
const glm = { provider: "GLM", windows: [{ label: "Tools Quota", used_percent: 84 }] };
const balance = { provider: "DeepSeek", windows: [], stats: [{ label: "Balance", value: 8 }] };
const display = { enabled: new Set([kimi.provider, codex.provider, glm.provider, balance.provider]), order: [codex.provider, kimi.provider, glm.provider] };

test("看板只列出有额度窗口的 Agent，按设置排序并保留每个窗口", () => {
  const model = boardQuotaView([kimi, balance, glm, codex], "", display);
  assert.deepEqual(model.providers, display.order);
  assert.deepEqual(model.visible, [codex, kimi, glm]);
  assert.equal(model.visible.flatMap((account) => account.windows).length, 5);
  assert.deepEqual(boardQuotaView([balance], "", display).visible, []);
});

test("悬浮窗可单独筛选 Agent，切换不会写回设置页的勾选", () => {
  const prefs = { ...display, enabled: new Set([kimi.provider, codex.provider]) };
  const model = boardQuotaView([kimi, glm, codex], codex.provider, prefs);
  assert.deepEqual(model.providers, [codex.provider, kimi.provider]);
  assert.deepEqual(model.visible, [codex]);
  assert.equal(model.provider, codex.provider);
  assert.deepEqual([...prefs.enabled], [kimi.provider, codex.provider]);
  const fallback = boardQuotaView([kimi, glm, codex], glm.provider, prefs);
  assert.equal(fallback.provider, "");
  assert.deepEqual(fallback.visible, [codex, kimi]);
});

test("暂时取数失败时保留显示设置，已移除的 Agent 不会让看板一直空白", () => {
  const prefs = { ...display, enabled: new Set([glm.provider]) };
  const errors = [{ provider: glm.provider, error: "timeout" }];
  assert.deepEqual(boardQuotaView([kimi], "", prefs, errors).visible, []);
  assert.deepEqual(boardQuotaView([kimi, glm], "", prefs).visible, [glm]);
  assert.deepEqual(boardQuotaView([kimi], "", prefs).visible, [kimi]);
});

test("看板的缺失读数不冒充 0%，显示值与进度条宽度都限制在 0–100", () => {
  for (const value of [null, undefined, NaN, Infinity, "", " ", false, "unknown"]) assert.equal(boardPercent(value), null);
  assert.equal(boardPercent(0), 0);
  assert.equal(boardPercent("43.2"), 43.2);
  assert.equal(boardPercent(-1), 0);
  assert.equal(boardPercent(100.4), 100);
});

test("首次使用、清空或仅选择余额卡片时不会回退到全部账号", () => {
  for (const enabled of [null, new Set(), new Set([balance.provider])]) {
    const view = boardQuotaView([kimi, codex, balance], kimi.provider, { ...display, enabled });
    assert.deepEqual(view.visible, []);
    assert.deepEqual(view.providers, []);
  }
});
