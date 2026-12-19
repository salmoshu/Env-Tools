// 校准容量可跨同套餐的快照保留，历史观测用量只在同一个重置周期内沿用。

import { abbrev2 } from "./utils.js";

const QUOTA_ESTIMABLE_MAX_SECONDS = 32 * 86400;
const QUOTA_ESTIMATE_MAX_AGE = 90 * 86400;
const RESET_TOLERANCE_SECONDS = 120;
const MONTH = 30 * 86400;
const QUOTA_PROVIDER_KEYS = {
  "Kimi Code": "kimi",
  "OpenAI Codex": "codex",
  GLM: "glm",
};

export function quotaEstimateMeta(provider, w, accountId = "default", plan = "") {
  const key = QUOTA_PROVIDER_KEYS[provider];
  const windowSeconds = w?.window_seconds;
  const reset = w?.reset_after_seconds;
  const pct = w?.used_percent;
  if (!key || !Number.isInteger(windowSeconds) || windowSeconds <= 0 || windowSeconds > QUOTA_ESTIMABLE_MAX_SECONDS
    || !Number.isInteger(reset) || reset < 0 || reset > windowSeconds || !Number.isFinite(pct) || pct < 0 || pct > 100) {
    return null;
  }
  const monthly = windowSeconds >= 27 * 86400;
  const formattedShare = String(w.sub || "").match(/^Kimi Code share:\s*([\d.]+)%$/i);
  const share = w.quota_share_percent ?? (formattedShare ? Number(formattedShare[1]) : null);
  return {
    key,
    account: String(accountId || "default"),
    plan: String(plan || ""),
    elapsed: windowSeconds - reset,
    windowSeconds,
    windowKey: monthly ? MONTH : windowSeconds,
    share: key === "kimi" && monthly && Number.isFinite(share) && share >= 0 && share <= 100 ? share : null,
    pct,
  };
}

export function quotaEstimateStoreKey(meta) {
  return JSON.stringify([meta.key, meta.account, meta.plan, meta.windowKey, meta.share != null]);
}

export function quotaEstimateRequest(account, w, id) {
  const meta = quotaEstimateMeta(account.provider, w, id, account.plan);
  const at = Math.floor(Date.parse(account.fetched_at) / 1000);
  return meta && Number.isFinite(at) && at > 0
    ? { ...meta, at, resetAt: at + w.reset_after_seconds, storeKey: quotaEstimateStoreKey(meta) } : null;
}

function validCapacity(capacity) {
  return capacity && Number.isFinite(capacity.total) && capacity.total > 0;
}

export function quotaEstimateResult(query, result) {
  let capacity = validCapacity(result.estimate) ? result.estimate : null;
  // Older SSH agents return history without a fitted model. Reuse their
  // history at low confidence only, without inventing a ratio from a live point.
  if (!Object.hasOwn(result, "estimate") && query.share == null && Array.isArray(result.history)) {
    const history = result.history.filter((value) => Number.isFinite(value) && value > 0).sort((a, b) => a - b);
    const mid = history.length >>> 1;
    if (history.length) {
      const total = history.length % 2 ? history[mid] : (history[mid - 1] + history[mid]) / 2;
      capacity = { total, samples: history.length, windows: history.length, confidence: "low", method: "legacy" };
    }
  }
  const sourceCount = result.sourceCount || 1;
  const tokens = Number.isFinite(result.tokens) && result.tokens >= 0 ? result.tokens : null;
  const coverageComplete = result.coverageComplete !== false && !(result.failedSources > 0);
  return {
    at: query.at, resetAt: query.resetAt, elapsed: query.elapsed, pct: query.pct,
    tokens,
    capacity,
    capacityAt: capacity ? capacity.as_of || query.at : null,
    observed: tokens > 0 ? { tokens, at: query.at, resetAt: query.resetAt, coverageComplete, sourceCount } : null,
    coverageKey: result.coverageKey ?? null,
    coverageComplete,
    sourceCount,
    externalActivity: Boolean(result.externalActivity),
    reason: result.reason || "",
    historyError: Boolean(result.historyError),
    unassignedTokens: Math.max(0, Number(result.unassignedTokens) || 0),
  };
}

function sameObservedWindow(observed, snapshot) {
  return observed && observed.at <= snapshot.at
    && Math.abs(observed.resetAt - snapshot.resetAt) <= RESET_TOLERANCE_SECONDS;
}

function usableCapacity(entry, at) {
  return validCapacity(entry?.capacity) && entry.capacityAt >= at - QUOTA_ESTIMATE_MAX_AGE;
}

export function mergeQuotaEstimate(previous, next) {
  if (!previous || previous.coverageKey !== next.coverageKey) {
    return previous?.at > next.at ? previous : next;
  }
  if (previous.at > next.at) return previous;
  const keepCapacity = usableCapacity(previous, next.at) && (!next.capacity || !next.coverageComplete);
  const olderObservation = sameObservedWindow(previous.observed, next) ? previous.observed : null;
  const replaceObservation = next.observed && (
    next.coverageComplete || !olderObservation
    || (!olderObservation.coverageComplete && next.observed.tokens >= olderObservation.tokens)
  );
  return {
    ...next,
    capacity: keepCapacity ? previous.capacity : next.capacity,
    capacityAt: keepCapacity ? previous.capacityAt : next.capacityAt,
    observed: replaceObservation ? next.observed : olderObservation,
  };
}

// 只缓存用于界面回显的最近小批数据，按目标和校准键分别保存。
export function compactQuotaEstimateCache(scopes, at = Date.now() / 1000) {
  const entries = Object.entries(scopes || {}).flatMap(([scope, values]) => Object.entries(values || {})
    .filter(([, entry]) => Number.isFinite(entry?.at)
      && (usableCapacity(entry, at) || entry.observed?.resetAt >= at - RESET_TOLERANCE_SECONDS))
    .map(([key, entry]) => [scope, key, entry]));
  entries.sort((a, b) => b[2].at - a[2].at);
  const cached = Object.create(null);
  for (const [scope, key, entry] of entries.slice(0, 64)) {
    (cached[scope] ??= Object.create(null))[key] = entry;
  }
  return cached;
}

export function quotaEstimateView(estimates, account, w, id) {
  const query = quotaEstimateRequest(account, w, id);
  if (!query) return null;
  const entry = estimates[query.storeKey];
  if (!entry) return { pending: true };
  const matching = entry.at === query.at && entry.resetAt === query.resetAt && entry.pct === query.pct;
  const capacity = usableCapacity(entry, query.at) ? entry.capacity : null;
  return {
    ...entry,
    capacity,
    observed: sameObservedWindow(entry.observed, query) ? entry.observed : null,
    pending: !matching,
    tokens: matching ? entry.tokens : null,
    reason: matching ? entry.reason : "",
    externalActivity: matching && entry.externalActivity,
    estimatedUsed: capacity ? capacity.total * query.pct / 100 : null,
  };
}

export function quotaAmountText(estimate) {
  if (estimate?.capacity) return `≈ ${abbrev2(estimate.estimatedUsed)}/  ${abbrev2(estimate.capacity.total)}`;
  return estimate?.observed?.tokens > 0 ? `≈ ${abbrev2(estimate.observed.tokens)}` : "";
}
