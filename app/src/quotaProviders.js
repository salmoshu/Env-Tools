const WEEKLY_PROVIDERS = [
  { key: "kimi", provider: "Kimi Code", label: "Kimi" },
  { key: "codex", provider: "OpenAI Codex", label: "Codex" },
  { key: "glm", provider: "GLM", label: "GLM" },
  { key: "deepseek", provider: "DeepSeek", label: "DeepSeek" },
];

export function quotaWeeklyChoices(accounts, selected, preferred) {
  const options = WEEKLY_PROVIDERS.filter((item) => selected?.has(item.provider));
  const active = options.find((item) => item.key === preferred) || options[0] || null;
  return {
    options,
    provider: active?.key || "",
    account: active ? accounts.find((account) => account.provider === active.provider) || null : null,
  };
}

export function quotaWeeklySnapshot(snapshot, queryKey) {
  return queryKey && snapshot?.key === queryKey ? snapshot : null;
}
