const WEEKLY_PROVIDERS = [
  { key: "kimi", provider: "Kimi Code", label: "Kimi" },
  { key: "codex", provider: "OpenAI Codex", label: "Codex" },
  { key: "glm", provider: "GLM", label: "GLM" },
  { key: "deepseek", provider: "DeepSeek", label: "DeepSeek" },
];

export function quotaWeeklyChoices(accounts, selected, preferred, history = [], selectedId) {
  const options = WEEKLY_PROVIDERS.filter((item) => selected?.has(item.provider));
  const active = options.find((item) => item.key === preferred)
    || options.find(item => accounts.some(a => a.provider === item.provider) || history.some(a => a.key === item.key))
    || options[0] || null;
  const known = new Map();
  if (active) {
    // Live selection comes first, followed by failed and archived accounts.
    for (const a of accounts) {
      if (a?.provider !== active.provider) continue;
      const id = a.account_id || a.id || "default";
      if (!known.has(id)) known.set(id, a);
    }
    for (const a of history) {
      if (a.key !== active.key || !a.account_id || known.has(a.account_id)) continue;
      known.set(a.account_id, { provider: active.provider, account_id: a.account_id });
    }
  }
  return {
    options,
    provider: active?.key || "",
    accounts: [...known.values()],
    account: known.get(selectedId) || known.values().next().value || null,
  };
}

export function quotaWeeklySnapshot(snapshot, queryKey) {
  return queryKey && snapshot?.key === queryKey ? snapshot : null;
}

// Cache only successes by full query identity. A failed refresh may display an
// older result from the same target, account, range and week convention.
export function updateWeeklySnapshot(cache, key, result, now = Date.now()) {
  if (result?.ok && Array.isArray(result.weeks)) {
    const next = { key, weeks: result.weeks, references: result.references, currency: result.currency, updatedAt: now };
    cache.delete(key);
    cache.set(key, next);
    if (cache.size > 16) cache.delete(cache.keys().next().value);
    return next;
  }
  const prior = cache.get(key);
  return prior ? { ...prior, stale: true } : { key, failed: true, unsupported: Boolean(result?.unsupported) };
}
