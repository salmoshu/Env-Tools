import { sortByDisplayOrder } from "./utils.js";

// The board filter is local to the floating window. Settings still determine
// which providers are shown and their order. Balance-only accounts have no bars.
export function boardQuotaView(accounts, preferred, { enabled, order }, errors = []) {
  const configured = accounts.filter((account) => enabled?.has(account.provider));
  // 只有配置中的 Agent 全都已移除时才回退。临时取数失败不能让已隐藏的 Agent 出现。
  const fallback = enabled?.size > 0 && !configured.length && !errors.some((error) => enabled?.has(error.provider));
  const available = sortByDisplayOrder(
    (fallback ? accounts : configured).filter((account) => account.windows?.length),
    (account) => account.provider, order,
  );
  const selected = available.find((account) => account.provider === preferred);
  return {
    providers: available.map((account) => account.provider),
    provider: selected?.provider || "",
    visible: selected ? [selected] : available,
  };
}

export function boardPercent(value) {
  const percent = typeof value === "string" && value.trim() ? Number(value) : value;
  return Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : null;
}
