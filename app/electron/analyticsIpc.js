// 查询统计、速率及额度时使用相同的目标和范围。汇总只含应用本机与 WSL。
function paramsFor(target, options, keys = ["range", "from", "to"]) {
  const params = new URLSearchParams();
  for (const key of keys) if (options?.[key] != null) params.set(key, options[key]);
  if (target === "aggregate") params.set("aggregate", "1");
  if (target.startsWith("wsl:")) params.set("wsl_distro", target.slice(4));
  return params;
}

function registerAnalytics({ ipcMain, resolveTargetAgent, backendFetch, fetchWithTimeout, analyticsTimeout, settingsTimeout }) {
  async function query(target, path, timeoutMs, body) {
    if (!target.startsWith("ssh:")) {
      if (target !== "local" && target !== "aggregate" && !target.startsWith("wsl:")) {
        return { ok: false, error: "Unknown analytics target" };
      }
      return backendFetch(path, timeoutMs, body);
    }
    const remote = resolveTargetAgent(target);
    if (!remote) return { ok: false, error: "SSH target is not connected" };
    const response = await fetchWithTimeout(remote.base + path, {
      headers: { ...remote.headers, ...(body && { "Content-Type": "application/json" }) },
      ...(body && { method: "POST", body: JSON.stringify(body) }),
      timeoutMs,
    });
    return response.ok ? response.json() : { ok: false, unsupported: response.status === 404, error: `SSH agent: HTTP ${response.status}` };
  }
  function register(name, handler) {
    ipcMain.handle(name, async (_event, ...args) => {
      try { return await handler(...args); }
      catch (err) { return { ok: false, error: String(err.message || err) }; }
    });
  }

  register("get-analytics", (days, agent, target = "local", options) => {
    const params = paramsFor(target, options, ["range", "from", "to", "page", "sort", "order", "group", "speed"]);
    params.set("days", days || 30);
    params.set("agent", agent || "all");
    return query(target, `/api/analytics?${params}`, analyticsTimeout);
  });

  register("get-live-rate", (agent, target = "local", expanded) => {
    const params = paramsFor(target);
    params.set("agent", agent || "all");
    params.set("active", expanded ? "1" : "0");
    return query(target, `/api/analytics/rate?${params}`, 30000);
  });

  // 归档保存在远端各自的用户目录中，沿用旧版 scope 才能读取原有样本。
  const scopeOf = target => resolveTargetAgent(target)?.historyScope || target;
  register("get-quota-history-accounts", (target = "local") => {
    const params = new URLSearchParams({ scope: scopeOf(target) });
    return query(target, `/api/quota/history/accounts?${params}`, settingsTimeout);
  });
  register("get-quota-weekly", (target = "local", provider, account, weekStart, period) => {
    const params = paramsFor(target, period);
    params.set("agent", provider);
    params.set("account_id", account);
    params.set("scope", scopeOf(target));
    params.set("week_start", weekStart);
    return query(target, `/api/quota/history/weekly?${params}`, settingsTimeout);
  });

  register("get-analytics-rolling", async (agent, seconds, target = "local", opts) => {
    const extra = opts || {};
    const params = paramsFor(target, extra, ["at", "window", "plan"]);
    const scope = scopeOf(target);
    params.set("agent", agent || "kimi");
    params.set("seconds", seconds ?? 3600);
    params.set("scope", scope);
    if (extra.account) params.set("account_id", extra.account);
    if (extra.history) params.set("history", "1");
    for (const key of ["pct", "share"]) if (Number.isFinite(extra[key])) params.set(key, extra[key]);
    const result = await query(target, `/api/analytics/rolling?${params}`, analyticsTimeout);
    if (!result?.ok || !Number.isFinite(extra.pct) || !extra.window) return result;
    const complete = result.coverageComplete !== false && !(result.failedSources > 0);
    const payload = {
      provider: agent, account: extra.account || "default", window: Number(extra.window), scope,
      cohort: result.coverageKey || "", plan: extra.plan || "", at: Number(extra.at || result.at),
      elapsed: Number(seconds), pct: extra.pct, share: extra.share, tokens: Number(result.tokens || 0), complete,
    };
    const assessment = await query(target, "/api/quota/history/record", settingsTimeout, payload).catch(() => null);
    return assessment?.ok && Array.isArray(assessment.history)
      ? { ...result, ...assessment, coverageComplete: complete }
      : { ...result, recorded: false, coverageComplete: complete,
          historyError: assessment?.reason || assessment?.error || "history_unavailable" };
  });
}

module.exports = { registerAnalytics };
