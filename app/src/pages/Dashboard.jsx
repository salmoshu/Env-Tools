// 全量窗口默认页：会话用量分析（多 agent）+ 套餐配额总览。
// 数据两条线：analytics 走 get-analytics（Rust 原生引擎），
// 配额走 usage-update 广播（60s 定时 + 订阅时补推）。
// v0.7.1：配额跟随 agent 筛选、目标默认"全部来源"、token 趋势折线图、i18n。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AGENT_COLORS, AGENT_LABELS, abbrev, abbrev2, esc, fmtTokens, activateOnKeys, fmt, fmtPct, fmtReset, fmtSpan, fmtTimestamp,
  isNewerVersion, levelClass, readDisplaySelection, writeDisplaySelection, sortByDisplayOrder, timeFractionOf, tipRow, tipTitle,
} from "../utils.js";
import {
  CalendarHeatmap, GroupedBars, DonutChart, LineChart, MODEL_PALETTE,
  SERIES_DEFS, StackedBars, ProjectBars,
} from "../components/charts.jsx";
import { RefreshIcon } from "../components/Titlebar.jsx";
import SectionSidebar from "../components/SectionSidebar";
import Select from "../components/Select.jsx";
import AnalyticsRange from "../components/AnalyticsRange.jsx";
import { calendarYear, fetchAnalytics, readPeriod, trendBuckets } from "../analyticsRange.js";
import { sessionGroups, useSessionPage } from "../useSessionPage.js";
import { latestUsage } from "../usageTarget.js";
import ResetChances from "../components/ResetChances.jsx";
import BrandIcon from "../components/BrandIcon.jsx";
import UpgradeOverlay from "../components/UpgradeOverlay.jsx";
import QuotaPicker, { openQuotaSettings, QuotaStart } from "../components/QuotaPicker.jsx";
import AgentAccountControl from "../components/AgentAccountControl.jsx";
import KimiWebAuth from "../components/KimiWebAuth.jsx";
import { agentAccountId } from "../components/AgentAccountPicker.jsx";
import { agentProviderKey, matchesViewedAccount, useAgentAccountStates } from "../agentAccounts.js";
import {
  compactQuotaEstimateCache, mergeQuotaEstimate, quotaAmountText, quotaEstimateRequest, quotaEstimateResult, quotaEstimateView,
} from "../quotaEstimate.js";
import { quotaWeeklyChoices, quotaWeeklySnapshot, updateWeeklySnapshot } from "../quotaProviders.js";
import { t, useLang } from "../i18n.js";
import { useInstallState, setInstallResult, upgradingTargets as getUpgradingTargets } from "../installState.js";

const ANALYTICS_REFRESH_MS = 5 * 60 * 1000;
const LIVE_RATE_REFRESH_MS = 5000;
// 首屏秒开：按 目标|agent|范围 缓存最近一次分析载荷，启动先画旧数据，
// 新鲜数据到达后无缝替换（meta 行的"更新于"时间戳自然暴露陈旧度）

// 组合缓存只存内存：此前每次刷新都把最多 8 份大 JSON 从 localStorage
// 读出再整体写回（同步主线程 IO，单次数 MB），是周期性卡顿的主要来源。
// 内存 Map 同样避免切组合白屏，只是不再跨重启保留。
const analyticsMemoryCache = new Map();

function writeAnalyticsCache(combo, payload) {
  analyticsMemoryCache.set(combo, payload);
  const keys = [...analyticsMemoryCache.keys()];
  while (keys.length > 8) analyticsMemoryCache.delete(keys.shift());
}
const AGENT_KEY = "ai-usage-monitor.analytics-agent";
const TARGET_KEY = "ai-usage-monitor.target";
const TREND_KEY = "ai-usage-monitor.history-granularity";
// 会话明细：分组 / 排序偏好持久化；可排序的数值列（表头点击切换升降序）
const SESSIONS_SORT_KEY = "ai-usage-monitor.sessions-sort";
const SESSIONS_GROUP_KEY = "ai-usage-monitor.sessions-group";
const SESSION_SORTABLE = ["total", "requests", "last", "rate"];
// 会话行"结束于 X 前"阈值：更近的视为仍在进行
const SESSION_LIVE_THRESHOLD_SEC = 300;
// 速率卡全屏（近 1 天活跃）视图的项目折叠偏好：项目名集合，跨会话持久
const RATE_COLLAPSED_KEY = "ai-usage-monitor.rate-collapsed";
// 分析区块的默认顺序与拖拽重排持久化键（v0.7.32）
// v0.7.34：trend 并入 daily 卡（粒度选择器切换 日=堆叠柱 / 周/年=折线），
// 存储顺序里的旧 "trend" id 因不在默认列表而被自动剔除
const CARD_ORDER_KEY = "ai-usage-monitor.card-order";
const CARD_DEFAULT_ORDER = ["yearly", "daily", "share", "dailyModel", "cacheRate", "topProjects", "sessions"];
// 用量分析左侧边栏（v0.8.2）：与磁盘页同款分组导航，按信息类型切换视图。
// overview = KPI + 套餐配额 + 周窗口总览；其余视图只渲染对应卡片。
const ANALYTICS_VIEW_KEY = "ai-usage-monitor.analytics-view";
const ANALYTICS_VIEWS = ["overview", "trends", "projects", "sessions"];
const ANALYTICS_NAV = [
  { group: "", items: [
    { id: "overview", icon: "◎", label: "dash.navOverview" },
  ] },
  { group: "dash.navGroupUsage", items: [
    { id: "trends", icon: "↗", label: "dash.navTrends" },
    { id: "projects", icon: "▥", label: "dash.navProjects" },
  ] },
  { group: "dash.navGroupDetail", items: [
    { id: "sessions", icon: "≣", label: "dash.navSessions" },
  ] },
];
const SESSION_GROUP_OPTIONS = ["none", "project", "agent"];

const AGENT_PROVIDERS = {
  kimi: ["Kimi Code"],
  "kimi-work": ["Kimi Code"],
  codex: ["OpenAI Codex"],
  glm: ["GLM"],
  deepseek: ["DeepSeek"],
  dsh: ["DeepSeek"],
  // ZCode 走智谱 GLM Coding Plan，筛选 zcode 时配额区显示 GLM 卡
  zcode: ["GLM"],
};
// GLM / DeepSeek are model vendors selected inside an agent session, so they
// stay available in analytics labels but are not agent filter choices.
const AGENT_FILTER_OPTIONS = Object.entries(AGENT_LABELS)
  .filter(([value]) => value !== "glm" && value !== "deepseek");
const AGENT_FILTER_VALUES = new Set(AGENT_FILTER_OPTIONS.map(([value]) => value));

function RateModelLabel({ agent, model }) {
  const agentLabel = AGENT_LABELS[agent] || agent || "—";
  if (!model) return agentLabel;
  return `${agent ? `${agentLabel}/` : ""}${model.split("/").pop()}`;
}

function useLiveRate(target, agent, expanded, enabled) {
  const key = `${target}|${agent}|${expanded}`;
  const [snapshot, setSnapshot] = useState(null);
  useEffect(() => {
    if (!enabled || !window.api.getLiveRate) return;
    let cancelled = false;
    let pending = false;
    let unsupported = false;
    let timer;
    const refresh = async () => {
      if (cancelled || document.hidden || pending || unsupported) return;
      pending = true;
      try {
        const result = await window.api.getLiveRate(agent, target, expanded);
        if (cancelled) return;
        if (result?.unsupported) unsupported = true;
        if (result?.ok && result.rate) setSnapshot({ key, rate: result.rate });
      } catch {
        // 保留上一次已读到的样本。用户仍能正常看用量和配额。
      } finally {
        pending = false;
        if (!cancelled && !unsupported && !document.hidden) timer = setTimeout(refresh, LIVE_RATE_REFRESH_MS);
      }
    };
    const onVisibility = () => {
      clearTimeout(timer);
      refresh();
    };
    refresh();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [agent, enabled, expanded, key, target]);
  return snapshot?.key === key ? snapshot.rate : null;
}

function MembershipLine({ account }) {
  const membership = account.membership;
  if (!membership || membership.error || !membership.ends_at) return null;
  if (membership.error) {
    return <div className="qmembership error">{membership.error}</div>;
  }
  const autoRenew = Boolean(membership.auto_renew);
  const endMs = new Date(membership.ends_at).getTime();
  if (!Number.isFinite(endMs)) return null;
  const leftSeconds = Math.floor((endMs - Date.now()) / 1000);
  const ended = leftSeconds < 0;
  const span = fmtSpan(Math.abs(leftSeconds));
  const pad = (n) => String(n).padStart(2, "0");
  const endDate = new Date(endMs);
  const endText = `${endDate.getFullYear()}-${pad(endDate.getMonth() + 1)}-${pad(endDate.getDate())} ` +
    `${pad(endDate.getHours())}:${pad(endDate.getMinutes())}`;
  const left = ended ? `ended ${span} ago` : `${autoRenew ? "renews" : "ends"} in ${span}`;
  return (
    <div className="qmembership">
      <span>{autoRenew ? "Renews" : "Ends"}</span>
      <strong>{endText}</strong>
      <em className={ended ? "ended" : ""}>{left}</em>
    </div>
  );
}

// 厂商百分比保持原样，token 模式使用后端按窗口校准的等效容量。
const QUOTA_TOKEN_MODE_KEY = "ai-usage-monitor.quota-token-mode";
const QUOTA_DISPLAY_CACHE_KEY = "ai-usage-monitor.quota-display-cache.v1";

function useQuotaEstimates(accounts, target) {
  const [scopes, setScopes] = useState(() => {
    try { return compactQuotaEstimateCache(JSON.parse(localStorage.getItem(QUOTA_DISPLAY_CACHE_KEY))); } catch { return {}; }
  });
  const inFlight = useRef(new Set());
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const requests = accounts.flatMap((account) => (account.windows || [])
    .map((w) => quotaEstimateRequest(account, w, agentAccountId(account)))
    .filter(Boolean));
  const fingerprint = JSON.stringify(requests);
  useEffect(() => {
    for (const query of requests) {
      const id = JSON.stringify([target, query.storeKey, query.at, query.resetAt, query.pct, query.share]);
      if (inFlight.current.has(id)) continue;
      inFlight.current.add(id);
      window.api.getAnalyticsRolling(query.key, query.elapsed, target, {
        at: query.at,
        window: query.windowSeconds,
        account: query.account,
        history: true,
        pct: query.pct,
        plan: query.plan,
        share: query.share,
      }).then((result) => {
        if (!mounted.current || !result?.ok) return;
        const next = quotaEstimateResult(query, result);
        setScopes((prev) => {
          const known = prev[target]?.[query.storeKey];
          const merged = mergeQuotaEstimate(known, next);
          return merged === known ? prev : { ...prev, [target]: { ...prev[target], [query.storeKey]: merged } };
        });
      }).catch(() => {}).finally(() => {
        inFlight.current.delete(id);
      });
    }
  }, [fingerprint, target]);
  useEffect(() => {
    const timer = setTimeout(() => {
      try { localStorage.setItem(QUOTA_DISPLAY_CACHE_KEY, JSON.stringify(compactQuotaEstimateCache(scopes))); } catch {}
    }, 250);
    return () => clearTimeout(timer);
  }, [scopes]);
  return scopes[target] || {};
}

function quotaCapacityHint(capacity) {
  const confidence = t(`dash.quotaConfidence.${capacity.confidence || "low"}`);
  const summary = t("dash.quotaEstimateModel")
    .replace("{confidence}", confidence)
    .replace("{windows}", String(capacity.windows || 0));
  return capacity.low > 0 && capacity.high >= capacity.low
    ? `${summary} · ${t("dash.quotaEstimateRange").replace("{low}", abbrev2(capacity.low)).replace("{high}", abbrev2(capacity.high))}`
    : summary;
}

const QUOTA_WEEKLY_PROVIDER_KEY = "ai-usage-monitor.quota-weekly-provider";
const QUOTA_WEEKLY_WINDOWS = [
  { field: "seven_day", label: "7d", color: "var(--c-input)", dash: "7 4" },
  { field: "five_hour", label: "5h", color: "var(--c-output)", dash: "2 4" },
];

function QuotaWeeklyCard({ target, weekStart, accounts, selected, visible, period }) {
  const [snapshot, setSnapshot] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [preferred, setPreferred] = useState(() => {
    try { return localStorage.getItem(QUOTA_WEEKLY_PROVIDER_KEY) || ""; } catch { return ""; }
  });
  const [inventory, setInventory] = useState(null);
  const [picks, setPicks] = useState({});
  const snapshots = useRef(new Map());
  useEffect(() => {
    if (!visible || !window.api.getQuotaHistoryAccounts) return;
    let disposed = false;
    let pending = false;
    const refresh = async () => {
      if (disposed || pending) return;
      pending = true;
      try {
        const result = await window.api.getQuotaHistoryAccounts(target);
        if (!disposed && result?.ok && Array.isArray(result.accounts)) {
          setInventory({ target, rows: result.accounts });
        }
      } catch { /* Older agents can still use live and failed account identities. */ }
      finally { pending = false; }
    };
    refresh();
    const off = window.api.onAnalyticsInvalidated(refresh);
    return () => { disposed = true; off?.(); };
  }, [target, visible]);
  const history = inventory?.target === target ? inventory.rows : [];
  const { options, provider, accounts: available, account: fallback } =
    quotaWeeklyChoices(accounts, selected, preferred, history);
  const pickKey = JSON.stringify([target, provider]);
  const account = available.find(a => agentAccountId(a) === picks[pickKey]) || fallback;
  const showSpend = provider === "deepseek";
  const accountId = account ? agentAccountId(account) : null;
  const queryKey = accountId ? JSON.stringify([target, provider, accountId, weekStart, period]) : null;
  useEffect(() => {
    if (!visible || !queryKey) {
      setRefreshing(false);
      return;
    }
    let cancelled = false;
    let pending = false;
    const refresh = async () => {
      if (pending || cancelled) return;
      pending = true;
      setRefreshing(true);
      let result;
      try {
        result = window.api.getQuotaWeekly
          ? await window.api.getQuotaWeekly(target, provider, accountId, weekStart, period)
          : { ok: false, unsupported: true };
      } catch {} finally {
        pending = false;
        if (!cancelled) setRefreshing(false);
      }
      if (cancelled) return;
      setSnapshot(updateWeeklySnapshot(snapshots.current, queryKey, result));
    };
    refresh();
    const timer = setInterval(refresh, ANALYTICS_REFRESH_MS);
    const off = window.api.onAnalyticsInvalidated(refresh);
    return () => { cancelled = true; clearInterval(timer); off?.(); };
  }, [target, provider, accountId, weekStart, queryKey, visible, period]);
  const currentSnapshot = quotaWeeklySnapshot(snapshot, queryKey);
  const weeks = currentSnapshot?.weeks || [];
  const currency = currentSnapshot?.currency === "USD" ? "USD" : "CNY";
  const money = useMemo(() => new Intl.NumberFormat(undefined, { style: "currency", currency }).format, [currency]);
  const series = showSpend ? [{
    label: t("dash.quotaWeeklySpend"), color: "var(--c-input)",
    data: weeks.map((week) => Number.isFinite(week.spent) ? week.spent : null),
  }].filter((item) => item.data.some((value) => value !== null)) : QUOTA_WEEKLY_WINDOWS.map(({ field, label, color }) => ({
    label, color, data: weeks.map((week) => {
      const total = week[field]?.total;
      return Number.isFinite(total) && total > 0 ? total : null;
    }),
  })).filter((item) => item.data.some((value) => value !== null));
  const references = currentSnapshot?.references;
  const refLines = QUOTA_WEEKLY_WINDOWS.flatMap(({ field, label, color, dash }) => {
    const reference = references?.[field];
    if (!Number.isFinite(reference?.total) || reference.total <= 0) return [];
    const count = reference.rejected > 0 ? `${reference.windows}/${reference.windows + reference.rejected}` : reference.windows;
    return [{
      label, color, dash, value: reference.total,
      summary: t("dash.quotaWeeklyReference").replace("{window}", label) +
        (field === "seven_day" ? t("dash.quotaWeeklyEstimateNote") : ""),
      hint: [references.plan, t("dash.quotaWeeklyReferenceWindows").replace("{n}", count)].filter(Boolean).join(" · "),
    }];
  });
  const accountName = account?.account_label || account?.label || accountId;
  const emptyMessage = !account ? "dash.quotaWeeklyNoAccount"
    : !currentSnapshot ? "state.loading"
      : currentSnapshot.unsupported ? "dash.quotaWeeklyUnsupported"
        : currentSnapshot.failed ? "dash.quotaWeeklyFailed"
          : showSpend ? "dash.quotaWeeklyNoSpend" : "dash.quotaWeeklyNoEstimate";
  const crossesYears = weeks[0]?.start.slice(0, 4) !== weeks.at(-1)?.end.slice(0, 4);
  if (!options.length) return null;
  return (
    <section className="card quota-weeks" aria-busy={refreshing}>
      <div className="card-head-row">
        <h2>{t("dash.quotaWeekly")}</h2>
        <div className="card-head-actions">
          <span
            className={`quota-weeks-refresh${refreshing ? " active" : ""}`}
            role={refreshing ? "status" : undefined}
            aria-label={refreshing ? t("state.loading") : undefined}
          ><RefreshIcon spinning={refreshing} /></span>
          {available.length > 1 ? (
            <Select value={accountId} ariaLabel={t("dash.quotaWeeklyAccount")} align="right"
              options={available.map(a => [agentAccountId(a), a.account_label || a.label || agentAccountId(a)])}
              onChange={id => setPicks(prev => ({ ...prev, [pickKey]: id }))} />
          ) : accountName ? <span className="quota-weeks-account" title={accountName}>{accountName}</span> : null}
          <Select
            value={provider}
            ariaLabel={t("dash.quotaWeeklyProvider")}
            align="right"
            onChange={(value) => {
              setPreferred(value);
              try { localStorage.setItem(QUOTA_WEEKLY_PROVIDER_KEY, value); } catch {}
            }}
            options={options.map((item) => [item.key, item.label])}
          />
        </div>
      </div>
      {currentSnapshot?.stale && <div className="table-hint" role="status">
        {t("dash.quotaWeeklyStale").replace("{time}", new Date(currentSnapshot.updatedAt).toLocaleString())}
      </div>}
      {series.length || refLines.length ? <GroupedBars
        className="tall"
        zoomable
        labels={weeks.map((w) => crossesYears ? w.start : w.start.slice(5))}
        series={series}
        refLines={refLines}
        formatValue={showSpend ? money : undefined}
        columnTip={(i) => {
          const week = weeks[i];
          const range = `${week.start} – ${week.end}`;
          const current = week.current ? ` · ${t("dash.quotaWeekCurrent")}` : "";
          const details = series.map(({ label, color, data }) => data[i] == null
            ? "" : tipRow(label, `≈ ${showSpend ? money(data[i]) : fmtTokens(data[i])}`, color)).join("");
          return tipTitle(range + current) +
            (week.plan ? tipRow(t("dash.quotaWeeklyPlan"), week.plan) : "") + details;
        }}
      /> : <div className={`table-hint${snapshot?.weeks?.length && !currentSnapshot && account ? " quota-weeks-pending" : ""}`}>
        {t(emptyMessage)}
      </div>}
      {showSpend && series.length > 0 && <div className="table-hint">{t("dash.quotaWeeklySpendHint")}</div>}
    </section>
  );
}

function QuotaCard({ target, device, readOnly, account, versions, onUpgrade, upgrading, providerKey, accountState, tokenMode, estimates, onRefresh }) {
  const updated = account.fetched_at
    ? new Date(account.fetched_at).toLocaleTimeString("en-GB", { hour12: false })
    : "";
  const info = versions[account.provider] || {};
  const newer = info.current && info.latest && isNewerVersion(info.latest, info.current);
  const isUpgrading = upgrading?.targets.includes(account.provider);
  const upgradeHint = t("upgrade.runningBadge");
  const isGlm = account.provider === "GLM";
  const shownWindows = account.windows || [];
  const stats = Array.isArray(account.stats) && account.stats.length > 0 ? account.stats : null;
  const [webAuthOpen, setWebAuthOpen] = useState(false);
  // Kimi 会员等级/月额度依赖 kimi.com 网页会话：缺失或过期时直接在卡片内
  // 引导重新授权，而不是只留一个 plan=unknown。
  const webSession = account.web_session;
  const webState = webSession && webSession.state;
  const showWebNotice = account.provider === "Kimi Code" && webState && webState !== "ok";
  const webAuthIssue = webState === "expired" || webState === "missing";
  const webMessage = webAuthIssue
    ? t(webState === "missing" ? "dash.kimiWebMissing" : "dash.kimiWebExpired")
    : t(webState === "degraded" ? "dash.kimiWebDegraded" : "dash.kimiWebError");
  return (
    <>
    <div className="qcard" data-provider-key={providerKey || undefined}>
      <div className="qcard-head qcard-head-summary">
        <BrandIcon of={account.provider} size={16} />
        <span className="qname" title={account.provider}>{account.provider}{readOnly && account.account_label ? ` · ${account.account_label}` : ""}</span>
        {isUpgrading ? (
          <span className="qver qver-status" role="status" title={upgradeHint}>
            <span className="spin-dot" aria-hidden="true" />
            <span className="qver-status-text">{upgradeHint}</span>
          </span>
        ) : newer && onUpgrade ? (
          <span
            className="qver upgrade"
            role="button"
            tabIndex={0}
            title={t("upgrade.click")}
            onClick={() => onUpgrade(account.provider)}
            onKeyDown={activateOnKeys(() => onUpgrade(account.provider))}
          >
            v{info.current} <span className="new">→ {info.latest}</span>
          </span>
        ) : newer ? (
          <span className="qver" title={`v${info.current} → ${info.latest}`}>v{info.current} <span className="new">→ {info.latest}</span></span>
        ) : info.current ? (
          <span className="qver" title={`v${info.current}`}>v{info.current}</span>
        ) : null}
        <AgentAccountControl provider={providerKey} state={accountState} />
        <span className="plan" title={account.plan || "unknown"}>{account.plan || "unknown"}</span>
        {account.available === false ? (
          <span className="stale-tag" title={t("dash.dsUnavailableHint")}>{t("dash.dsUnavailable")}</span>
        ) : null}
        {account.stale ? (
          <span className="stale-tag" title={t("dash.quotaStaleHint")}>{t("dash.quotaStale")}</span>
        ) : null}
        <span className="qupdated">{updated}</span>
      </div>
      {showWebNotice ? (
        <div className={`kimi-web-notice ${webAuthIssue ? "auth" : "warn"}`} title={webSession.message || ""}>
          <span className="kimi-web-notice-text">{webMessage}</span>
          {readOnly ? null : webAuthIssue ? (
            <button type="button" className="kimi-web-btn" onClick={() => setWebAuthOpen(true)}>
              {t("dash.kimiWebReauth")}
            </button>
          ) : (
            <button type="button" className="kimi-web-btn" onClick={() => onRefresh && onRefresh()}>
              {t("state.retry")}
            </button>
          )}
        </div>
      ) : null}
      <MembershipLine account={account} />
      {stats ? (
        <div className="qstats">
          {stats.map((s, index) => (
            <div className="qstat" key={`stat-${index}`}>
              <span className="qstat-label">{s.label}</span>
              <span className="qstat-value">{s.value}</span>
              {s.sub ? <span className="qstat-sub">{s.sub}</span> : null}
            </div>
          ))}
        </div>
      ) : (!isGlm ? (account.extra_lines || []).map((line, index) => (
        <div className="qextra" key={`extra-${index}`}>{line}</div>
      )) : null)}
      {shownWindows.map((w, index) => {
        const pct = w.used_percent == null ? 0 : Math.max(0, Math.min(100, w.used_percent));
        const fraction = timeFractionOf(w);
        const reset = fmtReset(w.reset_after_seconds);
        const showUsage = w.usage && !isGlm;
        const tail = reset
          ? <span className="reset">{reset}</span>
          : (showUsage
            ? <span className="reset">Usage {w.usage}</span>
            : null);
        // 当前服务商百分比乘以同账号已校准的容量。已观测 token 在提示中单列。
        let amount = "";
        let pctTitle;
        if (tokenMode === "tokens") {
          const estimate = quotaEstimateView(estimates, account, w, agentAccountId(account));
          amount = quotaAmountText(estimate);
          if (amount) {
            const tips = [];
            if (estimate.capacity) {
              tips.push(`${t("dash.quotaEstimateEquivalent")} · ${quotaCapacityHint(estimate.capacity)}`);
            }
            const seen = estimate.capacity
              ? (estimate.tokens != null ? estimate : null)
              : estimate.observed;
            if (seen) {
              tips.push(t("dash.quotaEstimateObserved")
                .replace("{tokens}", fmtTokens(seen.tokens))
                .replace("{n}", String(seen.sourceCount)));
              if (!estimate.capacity && (estimate.pending || seen.at !== estimate.at)) {
                tips.push(t("dash.quotaEstimateRecordedAt").replace("{time}", fmtTimestamp(seen.at)));
              }
            }
            if (!estimate.pending && !estimate.coverageComplete) tips.push(t("dash.quotaEstimateIncomplete"));
            if (!estimate.pending && estimate.unassignedTokens > 0) {
              tips.push(t("dash.quotaUnassigned").replace("{n}", estimate.unassignedTokens.toLocaleString()));
            }
            if (!estimate.pending && estimate.historyError) tips.push(t("dash.quotaHistoryError"));
            else if (estimate.externalActivity) tips.push(t("dash.quotaEstimateExternal"));
            else if (["early_reset", "meter_decreased", "observed_usage_decreased"].includes(estimate.reason)) {
              tips.push(t("dash.quotaEstimateDiscontinuity"));
            }
            pctTitle = tips.join("\n");
          }
        }
        return (
          <div className="qquota" key={index}>
            <div className="qrow">
              <span>{String(w.label || "")}</span>
              <span className="pct" title={pctTitle}>
                {`${pct.toFixed(1)}%`}
                {amount ? <>{" · "}<span className="qtoken-amount">{amount}</span></> : null}
                {tail ? " · " : ""}{tail}
              </span>
            </div>
            <div className="bar">
              <div className={`fill ${levelClass(pct)}`} style={{ width: `${pct}%` }} />
              {fraction != null
                ? <div className="marker" style={{ left: `${(fraction * 100).toFixed(1)}%` }} />
                : null}
            </div>
            {w.sub ? <div className="qwin-sub">{w.sub}</div> : null}
          </div>
        );
      })}
      <ResetChances account={account} target={target} device={device} readOnly={readOnly} />
    </div>
    {!readOnly && webAuthOpen ? (
      <KimiWebAuth target={target}
        account={account}
        onClose={() => setWebAuthOpen(false)}
        onSaved={() => onRefresh && onRefresh()}
      />
    ) : null}
    </>
  );
}

/** 配额异常占位卡片：按 provider 类型分级引导，API 型绝不引导"去登录" */
function QuotaErrorCard({ readOnly, err, onFix, providerKey, accountState, refreshing = false }) {
  const [expanded, setExpanded] = useState(false);
  // 与页头共用实际刷新周期，直到刷新完成信号或刷新看门狗结束。
  const retry = () => {
    if (!refreshing && onFix) onFix("refresh");
  };
  const message = String((err && err.error) || t("state.unknownError"));
  const provider = String((err && err.provider) || "");
  const accountLabel = err && err.account_label ? ` · ${err.account_label}` : "";
  const lower = message.toLowerCase();
  const isApiProvider = provider === "DeepSeek" || provider === "GLM";
  // 网络类错误优先归类：断网/代理不可达时不能误导用户去登录或加 key
  const isNetwork =
    /network request failed|failed to fetch|networkerror|cannot reach|timed?\s*out|dns|econn|enotfound|erefused|unreachable|socket hangup|offline|connection (refused|reset|failed)|proxy/i.test(message);
  const kind = isNetwork
    ? "network"
    : isApiProvider
      ? "keys"
      : /login|expired|unauthorized|401|credential|oauth|token/i.test(message)
        ? "login"
        : /api.?key|not set|configure|balance/i.test(lower)
          ? "keys"
          : "retry";
  const hints = { login: t("err.loginHint"), keys: t("err.keysHint"), retry: t("err.retryHint"), network: t("err.networkHint") };
  const loginFeedback = err && err.login_feedback;
  return (
    <div
      className="qcard qcard-error"
      data-provider-key={providerKey || agentProviderKey(provider) || undefined}
      data-account-id={(err && err.account_id) || "default"}
    >
      <div className="qcard-head">
        <BrandIcon of={provider} size={16} />
        <span className="qname">{provider}{accountState && accountState.accounts.length > 1 ? "" : accountLabel}</span>
        <AgentAccountControl provider={providerKey} state={accountState} />
        <span className="plan">{t("dash.unavailable")}</span>
      </div>
      <div className="qerror-hint">{hints[kind]}</div>
      <MembershipLine account={err} />
      <button className="qerror-toggle" onClick={() => setExpanded(!expanded)}>
        {expanded ? t("state.hideDetails") : t("state.details")}
      </button>
      {expanded && <div className="qerror-detail">{message}</div>}
      <div className="qerror-actions">
        {!readOnly && kind === "login" && (
          <button className="qerror-btn" onClick={() => onFix && onFix("login")}>{t("err.goLogin")}</button>
        )}
        {!readOnly && kind === "keys" && (
          <button className="qerror-btn" onClick={() => onFix && onFix("settings")}>{t("err.addKey")}</button>
        )}
        <button className="qerror-btn ghost" disabled={refreshing} aria-busy={refreshing} onClick={retry}>
          <RefreshIcon spinning={refreshing} /> {t(refreshing ? "state.retrying" : "state.retry")}
        </button>
      </div>
      {loginFeedback ? <div className={`qerror-login-feedback${loginFeedback.ok ? " ok" : ""}`}>{loginFeedback.text}</div> : null}
    </div>
  );
}

function targetLabel(item) {
  if (!item) return "";
  if (item.kind === "aggregate") return item.includesWsl === false
    ? t("dash.targetSingle").replace("{os}", item.label)
    : t("dash.targetMerged");
  if (item.kind === "local") {
    return `${item.os || item.label || "local"} (${t("dash.targetCurrent")})`;
  }
  if (item.kind === "wsl") return `${t("dash.targetWsl")} · ${item.distro}`;
  if (item.kind === "ssh") return item.label;
  return item.label;
}

/** 按 agent 筛选配额：选 kimi 时配额区只显示 Kimi */
function filterByAgent(list, agent) {
  const allowed = AGENT_PROVIDERS[agent];
  if (!allowed) return list;
  return list.filter((item) => allowed.includes(item.provider));
}

export default function Dashboard({ lastPayload, refreshing, onRefresh, visible = true }) {
  const [report, setReport] = useState(null);
  const [view, setView] = useState(() => {
    try {
      const saved = localStorage.getItem(ANALYTICS_VIEW_KEY);
      return ANALYTICS_VIEWS.includes(saved) ? saved : "overview";
    } catch { return "overview"; }
  });
  const selectView = (next) => {
    setView(next);
    // 切换分组时退出铺满，避免下一次进入其它分组时残留旧卡片的展开态
    setExpandedCard(null);
    try { localStorage.setItem(ANALYTICS_VIEW_KEY, next); } catch {}
  };
  const [analyticsError, setAnalyticsError] = useState("");
  const [busy, setBusy] = useState(false);
  const [period, setPeriod] = useState(readPeriod);
  const [calendarSelection, setCalendarSelection] = useState(null);
  const [agent, setAgent] = useState(() => {
    try {
      const saved = localStorage.getItem(AGENT_KEY) || "all";
      return AGENT_FILTER_VALUES.has(saved) ? saved : "all";
    } catch { return "all"; }
  });
  const changeAgent = (value) => {
    setAgent(value);
    try { localStorage.setItem(AGENT_KEY, value); } catch {}
  };
  const [targets, setTargets] = useState([
    { id: "aggregate", kind: "aggregate" },
    { id: "local", kind: "local", label: "local" },
  ]);
  const [target, setTarget] = useState(() => {
    try { return localStorage.getItem(TARGET_KEY) || "aggregate"; } catch { return "aggregate"; }
  });
  const analyticsKey = JSON.stringify([target, agent, period]);
  const analytics = report?.key === analyticsKey ? report.payload : null;
  const [usage, setUsage] = useState(null);
  const [sessionsSort, setSessionsSort] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(SESSIONS_SORT_KEY) || "null");
      if (saved && SESSION_SORTABLE.includes(saved.key) && (saved.dir === 1 || saved.dir === -1)) {
        return saved;
      }
    } catch {}
    return { key: "total", dir: -1 };
  });
  const [sessionsGroup, setSessionsGroup] = useState(() => {
    try {
      const saved = localStorage.getItem(SESSIONS_GROUP_KEY);
      return SESSION_GROUP_OPTIONS.includes(saved) ? saved : "none";
    } catch { return "none"; }
  });
  // 速率卡全屏视图：折叠的项目名集合（会话多的项目收起省空间）
  const [rateCollapsed, setRateCollapsed] = useState(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(RATE_COLLAPSED_KEY) || "[]");
      return new Set(Array.isArray(stored) ? stored.filter((n) => typeof n === "string") : []);
    } catch { return new Set(); }
  });
  const toggleRateProject = (name) => {
    setRateCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      try { localStorage.setItem(RATE_COLLAPSED_KEY, JSON.stringify([...next])); } catch {}
      return next;
    });
  };
  // 分析区块拖拽重排（v0.7.32）：8 个卡片在 flex-wrap 容器里按 CSS order
  // 排布，拖拽手柄按下时才开启 draggable；顺序持久化 localStorage
  const [cardOrder, setCardOrder] = useState(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(CARD_ORDER_KEY) || "null");
      if (Array.isArray(stored)) {
        const next = stored.filter((id) => CARD_DEFAULT_ORDER.includes(id));
        for (const id of CARD_DEFAULT_ORDER) if (!next.includes(id)) next.push(id);
        const yearlyAt = next.indexOf("yearly");
        if (yearlyAt > 0) next.unshift(...next.splice(yearlyAt, 1));
        return next;
      }
    } catch {}
    return CARD_DEFAULT_ORDER;
  });
  const [dragCard, setDragCard] = useState(null);
  const [dropTarget, setDropTarget] = useState(null);
  useEffect(() => {
    // 原生拖拽期间不派发 mouseup；手柄按下未拖动即松开时在此复位
    const clear = () => setDragCard(null);
    window.addEventListener("mouseup", clear);
    return () => window.removeEventListener("mouseup", clear);
  }, []);
  const dragStart = (event, id) => {
    event.dataTransfer.setData("text/plain", id);
    event.dataTransfer.effectAllowed = "move";
  };
  const dragEnd = () => { setDragCard(null); setDropTarget(null); };
  const dropCard = (targetId) => {
    const source = dragCard;
    setDropTarget(null);
    setDragCard(null);
    if (!source || source === targetId) return;
    setCardOrder((prev) => {
      const next = prev.filter((id) => id !== source);
      const at = next.indexOf(targetId);
      next.splice(at >= 0 ? at : next.length, 0, source);
      try { localStorage.setItem(CARD_ORDER_KEY, JSON.stringify(next)); } catch {}
      return next;
    });
  };
  const dragHandle = (id) => (
    <span
      className="card-drag"
      title={t("dash.reorderHint")}
      onMouseDown={() => setDragCard(id)}
    >⠿</span>
  );
  const cardMods = (id) => ({
    style: { order: cardOrder.indexOf(id) },
    draggable: dragCard === id,
    onDragStart: (event) => dragStart(event, id),
    onDragEnd: dragEnd,
    onDragOver: (event) => {
      event.preventDefault();
      setDropTarget((prev) => (prev === id ? prev : id));
    },
    onDrop: () => dropCard(id),
  });
  const [trendGran, setTrendGran] = useState(() => {
    try {
      const saved = localStorage.getItem(TREND_KEY);
      return ["hourly", "day", "week", "month"].includes(saved) ? saved : "auto";
    } catch { return "auto"; }
  });
  // 周起点与速度口径（设置页）：趋势分桶边界与 Speed 列/速率卡的计算方式
  const [weekStart, setWeekStart] = useState("monday");
  const [speedMode, setSpeedMode] = useState("gen");
  const [upgradeProvider, setUpgradeProvider] = useState(null);
  const [loginFeedback, setLoginFeedback] = useState({});
  // 铺满视图的卡片 id（每日 Token 及以下各区块）；Esc 退出
  const [expandedCard, setExpandedCard] = useState(null);
  useEffect(() => {
    if (!expandedCard) return;
    const onKey = (event) => { if (event.key === "Escape") setExpandedCard(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expandedCard]);
  const cardCls = (id, base = "card") => `${base}${expandedCard === id ? " card-expanded" : ""}`;
  const expandBtn = (id) => (
    <span className="card-head-actions">
      {/* 全屏（铺满）时卡片内部也提供刷新入口：滚远后不必回页头找按钮 */}
      {expandedCard === id ? (
        <button
          type="button"
          className="refresh-inline"
          title={`${t("tip.refresh")} (F5)`}
          aria-keyshortcuts="F5"
          disabled={refreshing}
          onClick={() => onRefresh && onRefresh()}
        >
          <RefreshIcon spinning={refreshing} /> {t("tip.refresh")}
        </button>
      ) : null}
      <button
        type="button"
        className="refresh-inline card-expand-btn"
        title={expandedCard === id ? t("dash.collapseView") : t("dash.expandView")}
        onClick={() => setExpandedCard(expandedCard === id ? null : id)}
      >
        <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          {expandedCard === id
            ? (<><path d="M11 7H7v4" /><path d="M11 11 7 7" /><path d="M1 5h4v4" /><path d="M1 1l4 4" /></>)
            : (<><path d="M7 1h4v4" /><path d="M11 1 7 5" /><path d="M5 11H1V7" /><path d="M1 11l4-4" /></>)}
        </svg>
      </button>
    </span>
  );

  useEffect(() => {
    window.api.getSettings().then((result) => {
      if (result && result.ok) {
        if (result.week_start) setWeekStart(result.week_start);
        if (result.speed_mode) setSpeedMode(result.speed_mode);
      }
    }).catch(() => {});
  }, []);
  // 升级状态来自全局 installState：切页后"升级中…"徽章与结果提示都还在
  const install = useInstallState();
  const analyticsInFlight = useRef(new Map());
  // 当前展示的 目标|agent|范围 组合：切换时先画该组合的内存缓存载荷
  const analyticsCombo = useRef("");
  const analyticsHash = useRef("");
  const [lang] = useLang();

  const device = targets.find(item => item.kind === "local")?.device;
  const readOnly = target !== "local" && target !== "aggregate";
  const remoteUsage = useMemo(() => latestUsage(id => window.api.getUsage(id), setUsage), []);
  const refreshUsage = remoteUsage.refresh;
  useEffect(() => {
    if (!target.startsWith("ssh:") || !visible) return;
    setUsage(null);
    refreshUsage(target);
    const timer = setInterval(() => refreshUsage(target), 60000);
    return () => { clearInterval(timer); remoteUsage.cancel(); };
  }, [target, visible, remoteUsage, refreshUsage]);
  useEffect(() => { setUpgradeProvider(null); }, [target]);

  const requestAnalytics = useCallback(async (nextPeriod, nextAgent, nextTarget, force = false) => {
    const combo = JSON.stringify([nextTarget, nextAgent, nextPeriod]);
    // 组合切换（含首次进入）时先画该组合的缓存载荷，冷扫描期间不白屏
    if (analyticsCombo.current !== combo) {
      analyticsCombo.current = combo;
      analyticsHash.current = "";
      setReport({ key: combo, payload: analyticsMemoryCache.get(combo) || null });
      setAnalyticsError("");
      setBusy(false);
    }
    const pending = analyticsInFlight.current.get(combo);
    if (pending) {
      pending.queued ||= force;
      return;
    }
    const request = { queued: false };
    analyticsInFlight.current.set(combo, request);
    //  spinner 延迟 200ms：快速返回的请求不产生额外整页渲染
    const busyTimer = setTimeout(() => {
      if (analyticsCombo.current === combo) setBusy(true);
    }, 200);
    try {
      const result = await fetchAnalytics(nextPeriod, nextAgent, nextTarget);
      // 慢的 WSL 查询不能挡住选取本机，也不能用迟到的结果盖掉当前目标。
      if (analyticsCombo.current !== combo) return;
      if (result && result.ok && result.analytics) {
        // 内容没变就不 setAnalytics：定时刷新此前每分钟都强制整页重渲染。
        // 指纹由后端算好，避免在渲染进程对大 JSON 做序列化
        const fingerprint = result.analytics.content_hash || JSON.stringify(result.analytics);
        if (force || fingerprint !== analyticsHash.current) {
          analyticsHash.current = fingerprint;
          setReport({ key: combo, payload: result.analytics });
          writeAnalyticsCache(combo, result.analytics);
        }
        setAnalyticsError("");
      } else {
        setAnalyticsError((result && result.error) || t("dash.analyticsFailed"));
      }
    } catch (error) {
      if (analyticsCombo.current === combo) {
        setAnalyticsError(`Analytics failed: ${error.message || error}`);
      }
    } finally {
      clearTimeout(busyTimer);
      analyticsInFlight.current.delete(combo);
      if (analyticsCombo.current === combo) {
        setBusy(false);
        if (request.queued) requestAnalytics(nextPeriod, nextAgent, nextTarget, true);
      }
    }
  }, []);

  useEffect(() => {
    if (!visible) return;
    let current = true;
    window.api.listTargets().then((result) => {
      if (!current) return;
      if (result && result.targets) {
        setTargets(result.targets);
        // 目标列表就绪后校验当前选择：不在列表（或旧的 local 默认）则回落到汇总
        const ids = new Set(result.targets.map((item) => item.id));
        setTarget((prev) => {
          if (ids.has(prev)) return prev;
          const legacy = result.targets.filter(item => item.kind === "ssh" && `ssh:${item.host}` === prev);
          const next = legacy.length === 1 ? legacy[0].id : "aggregate";
          try { localStorage.setItem(TARGET_KEY, next); } catch {}
          return next;
        });
      }
    }).catch(() => {});
    return () => { current = false; };
  }, [visible]);

  useEffect(() => {
    requestAnalytics(period, agent, target);
    const timer = setInterval(() => requestAnalytics(period, agent, target), ANALYTICS_REFRESH_MS);
    return () => clearInterval(timer);
  }, [period, agent, target, requestAnalytics]);

  // 手动刷新（页头/全屏卡/配额错误卡的重试按钮）会清空后端分析缓存并广播
  // analytics-invalidated：在此重拉，让图表与配额卡一起变新——此前没人订阅
  // 该广播，手动刷新只更新配额区，图表区看起来"没反应"
  useEffect(() => window.api.onAnalyticsInvalidated(() => {
    refreshUsage(target);
    requestAnalytics(period, agent, target, true);
  }), [period, agent, target, requestAnalytics, refreshUsage]);

  const usagePayload = target.startsWith("ssh:")
    ? (usage?.target === target ? usage.payload : null)
    : lastPayload;
  const data = usagePayload && usagePayload.data;
  // 多场升级并发时，仅当前平台/发行版的 provider 显示角标。
  const upgradingTargets = getUpgradingTargets(install, data);
  const upgrading = upgradingTargets.length ? { targets: upgradingTargets } : null;
  const errors = (data && data.errors) || [];
  const versions = (data && data.versions) || {};
  const allAccounts = (data && data.accounts) || [];
  const localStates = useAgentAccountStates(allAccounts, !readOnly);
  const accountStates = readOnly ? {} : localStates;
  const [displaySel, setDisplaySel] = useState(readDisplaySelection);
  const [editingQuotas, setEditingQuotas] = useState(false);
  const isViewed = (item) => matchesViewedAccount(item, allAccounts, accountStates);
  const calibrationAccounts = allAccounts.filter((item) => displaySel.has(item.provider) && isViewed(item));
  // agent 筛选联动配额：只看 kimi 时配额区只显示 Kimi
  const agentAccounts = filterByAgent(allAccounts, agent);
  // Kimi 网页会话问题已在卡片内联引导，不再重复生成错误卡（兼容旧后端载荷）
  const agentErrors = filterByAgent(errors, agent)
    .filter((err) => !String((err && err.error) || "").includes("kimi_web_"));
  const updateSelection = (next) => {
    setDisplaySel(next);
    writeDisplaySelection(next);
  };
  const selected = (item) => displaySel.has(item.provider) && isViewed(item);
  const accounts = sortByDisplayOrder(agentAccounts.filter(selected), (item) => item.provider);
  const shownErrors = sortByDisplayOrder(agentErrors.filter(selected), (item) => item.provider);
  const filteredOut = AGENT_PROVIDERS[agent] && !AGENT_PROVIDERS[agent].some((name) => displaySel.has(name));

  // 套餐配额显示口径：百分比（原样）/ token 额度估算（已用/≈总，开关持久化）
  const [quotaTokenMode, setQuotaTokenMode] = useState(() => {
    try { return localStorage.getItem(QUOTA_TOKEN_MODE_KEY) === "tokens" ? "tokens" : "pct"; } catch { return "pct"; }
  });
  const toggleQuotaTokenMode = () => {
    setQuotaTokenMode((prev) => {
      const next = prev === "tokens" ? "pct" : "tokens";
      try { localStorage.setItem(QUOTA_TOKEN_MODE_KEY, next); } catch {}
      return next;
    });
  };
  const quotaEstimates = useQuotaEstimates(calibrationAccounts, target);

  // --- 分析数据派生 ---
  const { buckets, labels, unit } = useMemo(
    () => trendBuckets(analytics, trendGran, weekStart), [analytics, trendGran, weekStart],
  );
  const activity = useMemo(() => calendarYear(analytics, calendarSelection), [analytics, calendarSelection]);
  const unitLabel = t({ day: "dash.trendDaily", week: "dash.trendWeekly", month: "dash.trendMonthly" }[unit]);
  const chartKey = `${analyticsKey}|${unit}|${weekStart}`;
  const rank = (analytics && analytics.model_rank) || [];
  const models = (analytics && analytics.models) || [];
  const topModels = rank.slice(0, 8);
  const otherTotal = rank.slice(8).reduce((sum, item) => sum + item.total, 0);
  const pieItems = topModels.map((item, i) => ({
    name: item.model,
    value: item.total,
    color: MODEL_PALETTE[i % MODEL_PALETTE.length],
  }));
  if (otherTotal > 0) pieItems.push({ name: "other", value: otherTotal, color: "#8D9390" });

  const hourly = trendGran === "hourly";
  const trendRows = hourly ? (analytics?.today_hourly || []) : buckets;
  const trendLabels = hourly ? trendRows.map((row) => String(row.hour).padStart(2, "0")) : labels;
  const dailyChart = view === "trends" && trendLabels.length > 0 && (
    <StackedBars
      className="tall"
      zoomable
      key={hourly ? "hourly" : chartKey}
      labels={trendLabels}
      series={SERIES_DEFS.map(([key, , color]) => ({ color, data: trendRows.map((row) => row[key]) }))}
      columnTip={(i, total) => {
        const entry = trendRows[i];
        const label = hourly ? `${trendLabels[i]}:00 – ${trendLabels[i]}:59` : entry.date;
        return `<b>${esc(label)}</b>` +
          SERIES_DEFS.map(([key, name, color]) =>
            `<div class="tt-row"><span class="swatch" style="background:${color}"></span>${name}` +
            `<span class="tt-val">${fmtTokens(entry[key])}</span></div>`).join("") +
          `<div class="tt-row">${t("dash.ttTotal")}<span class="tt-val">${fmtTokens(total)}</span></div>` +
          `<div class="tt-row">${t("dash.ttRequests")}<span class="tt-val">${fmt(entry.requests)}</span></div>` +
          (hourly ? "" : `<div class="tt-row">${t("dash.ttCacheHit")}<span class="tt-val">${fmtPct(entry.cache_hit_rate)}</span></div>`);
      }}
    />
  );

  const kpi = (analytics && analytics.kpi) || {};
  const liveRate = useLiveRate(target, agent, expandedCard === "rate", visible && view === "overview");
  const rateData = liveRate || kpi.rate;
  const todayCacheRate = analytics?.today_cache_rate ?? analytics?.daily?.at(-1)?.cache_hit_rate ?? null;
  let wowHtml = "";
  if (kpi.week_over_week != null) {
    const percent = (kpi.week_over_week * 100).toFixed(1);
    const up = kpi.week_over_week >= 0;
    wowHtml = <span className={up ? "up" : "down"}>{up ? "+" : ""}{percent}%</span>;
  }

  // 升级执行（确认后异步进行；卡片显示动态提醒，结果落入升级提示条）
  const beginUpgrade = useCallback(async (targets) => {
    // 只拦截同目标的重复升级，其它组件可并发安装/升级
    const data = (usagePayload && usagePayload.data) || {};
    const duplicate = getUpgradingTargets(install, data).some((target) => targets.includes(target));
    if (duplicate) return;
    try {
      const result = await window.api.upgrade(target, targets, data.environment, data.windows_setup_script);
      setInstallResult({ ok: Boolean(result && result.ok), error: result && result.error });
    } catch (err) {
      setInstallResult({ ok: false, error: String(err.message || err) });
    } finally {
      // 升级完成后刷新用量数据（版本号变化）
      if (onRefresh) onRefresh();
    }
  }, [install.runs, usagePayload, onRefresh, target]);

  // 速率展示口径：设置页 speedMode = gen 时优先纯生成速率（无逐请求计时回退吞吐）
  const fmtRate = (v) => (v >= 100 ? abbrev(Math.round(v)) : v.toFixed(1));
  const pickRate = (item) =>
    speedMode === "gen" ? (item.gen_rate != null ? item.gen_rate : item.rate) : item.rate;
  const rateText = (item, recent = false) => {
    const v = recent && speedMode === "gen" && Object.hasOwn(item, "latest_gen_rate")
      ? (item.latest_gen_rate ?? item.rate)
      : pickRate(item);
    return v != null ? `${fmtRate(v)} tok/s` : "—";
  };
  const rateSampleTitle = (item) => {
    if (speedMode !== "gen") return t("dash.speedHintThroughput");
    if (item.latest_gen_rate == null) return t("dash.rateSampleFallback");
    const sampled = item.sample_at || item.last;
    const age = Math.max(0, Math.floor(Date.now() / 1000) - sampled);
    return t("dash.rateLatestRequest").replace("{d}", fmtSpan(age));
  };
  // agent/模型 展示：agent 取会话所属 CLI（kimi/kimi-work/codex/zcode/omp），而不是按
  // 模型名前缀的计费归因——自定义模型名带 deepseek/ 前缀时，Kimi Code 会话
  // 不再被显示成 DeepSeek。模型名自带的 provider 前缀只取末段，避免
  // kimi/kimi-code/k3-256k 这类双重前缀；悬浮提示保留完整模型名
  const rateModelLabel = (agent, model) => {
    const agentLabel = AGENT_LABELS[agent] || agent || "—";
    if (!model) return agentLabel;
    const bare = model.split("/").pop();
    if (!agent) return bare;
    return `${agentLabel}/${bare}`;
  };

  const nowMinute = Math.floor(Date.now() / 60000);
  const nowSec = nowMinute * 60;
  const sessions = useSessionPage(
    view === "sessions" && visible ? analytics : null, period, agent, target, sessionsSort, sessionsGroup, speedMode,
  );
  const sessionsGrand = sessions.total;
  const groupPlan = sessionGroups(sessions.rows, sessionsGroup);
  const header = (key, label, left = false) => {
    const sortable = SESSION_SORTABLE.includes(key);
    const arrow = sessionsSort.key === key ? (sessionsSort.dir < 0 ? " ▼" : " ▲") : "";
    const toggleSort = () => {
      setSessionsSort((prev) => {
        const next = prev.key === key ? { key, dir: -prev.dir } : { key, dir: -1 };
        try { localStorage.setItem(SESSIONS_SORT_KEY, JSON.stringify(next)); } catch {}
        return next;
      });
    };
    return (
      <th
        className={`${sortable ? "sortable" : ""}${left ? " l" : ""}`}
        data-key={sortable ? key : undefined}
        role={sortable ? "button" : undefined}
        tabIndex={sortable ? 0 : undefined}
        onClick={() => {
          if (!sortable) return;
          toggleSort();
        }}
        onKeyDown={sortable ? activateOnKeys(toggleSort) : undefined}
      >
        {label}{arrow}
      </th>
    );
  };

  const renderSessionRow = (session) => {
    const comps = [
      ["input", session.input],
      ["output", session.output],
      ["cache_read", session.cache_read],
      ["cache_creation", session.cache_creation],
    ];
    const base = Math.max(1, session.total || 0);
    const share = sessionsGrand > 0 ? ((session.total || 0) / sessionsGrand) * 100 : 0;
    const ago = Math.max(0, nowSec - (session.last || 0));
    return (
      <tr key={session.session_key || session.session_id}>
        <td className="l mono" title={session.session_id}>
          {session.session_id.replace("session_", "").replace(/^codex-/, "").slice(0, 8)}…
        </td>
        <td className="l" title={session.work_dir}>{session.project}</td>
        <td className="l"><span className="sess-agent"><BrandIcon of={session.cli || session.agent} size={12} />{AGENT_LABELS[session.cli || session.agent] || session.cli || session.agent}</span></td>
        <td className="l mono" title={(session.models || []).join(", ")}>
          {(session.models || []).length > 1
            ? `${session.models.length} models`
            : rateModelLabel(session.cli || session.agent, (session.models || [])[0])}
        </td>
        <td
          className="sess-tokens"
          title={comps.map(([key, value]) => `${key.replace("_", " ")}: ${fmtTokens(value)}`).join(" · ")}
        >
          <b>{fmtTokens(session.total)}</b>
          <span className="sess-bar">
            {comps.map(([key, value]) => value > 0 ? (
              <i key={key} style={{ width: `${((value / base) * 100).toFixed(1)}%`, background: `var(--c-${key})` }} />
            ) : null)}
          </span>
        </td>
        <td className="mono sess-share">{share.toFixed(1)}%</td>
        <td>{fmt(session.requests)}</td>
        <td
          className="l mono"
          title={`${fmtTimestamp(session.first, true)} → ${fmtTimestamp(session.last, true)}`}
        >
          {fmtSpan(Math.max(0, session.last - session.first))}
          <span className="sess-ago">
            {ago <= SESSION_LIVE_THRESHOLD_SEC
              ? ` · ${t("dash.sessLive")}`
              : ` · ${t("dash.rateEndedAgo").replace("{d}", fmtSpan(ago))}`}
          </span>
        </td>
        <td className="mono">{rateText(session)}</td>
      </tr>
    );
  };

  const sessionsCard = view === "sessions" ? (
    <section
      {...cardMods("sessions")}
      className={`${cardCls("sessions")} card-w-full${dragCard === "sessions" ? " dragging" : ""}${dropTarget === "sessions" && dragCard && dragCard !== "sessions" ? " drop-target" : ""}`}
    >
      <div className="card-head-row">
        {dragHandle("sessions")}
        <h2>{t("dash.sessions")}</h2>
        <div className="card-head-actions">
          <label className="days-field">{t("dash.groupBy")}
            <Select
              value={sessionsGroup}
              ariaLabel={t("dash.groupBy")}
              onChange={(value) => {
                setSessionsGroup(value);
                try { localStorage.setItem(SESSIONS_GROUP_KEY, value); } catch {}
              }}
              options={SESSION_GROUP_OPTIONS.map((value) =>
                [value, t(`dash.group${value[0].toUpperCase()}${value.slice(1)}`)])}
            />
          </label>
          {expandBtn("sessions")}
        </div>
      </div>
      <div className="table-hint">{t("dash.sessionsHint")}</div>
      <div className="table-hint" style={{ opacity: 0.7 }}>
        {speedMode === "gen" ? t("dash.speedHint") : t("dash.speedHintThroughput")}
      </div>
      <div className="table-wrap" key={sessions.page}>
        <table>
          <thead>
            <tr>
              {header("session", "Session", true)}
              {header("project", "Project", true)}
              {header("agent", "Agent", true)}
              {header("models", "Models", true)}
              {header("total", "Tokens")}
              {header("share", "Share")}
              {header("requests", "Reqs")}
              {header("last", "Activity", true)}
              {header("rate", "Speed")}
            </tr>
          </thead>
          {sessionsGroup === "none" ? (
            <tbody>
              {sessions.rows.map(renderSessionRow)}
            </tbody>
          ) : (
            (groupPlan || []).map((g) => (
              <tbody key={g.key}>
                <tr className="group-row">
                  <td className="l" colSpan={9} title={g.workDir || g.key}>
                    {sessionsGroup === "agent" ? <BrandIcon of={g.key} size={13} /> : null}
                    {sessionsGroup === "agent" ? (AGENT_LABELS[g.key] || g.key) : g.key}
                    <span className="group-stats">
                      {t("dash.sessionsCount").replace("{n}", String(g.count))} · {fmtTokens(g.total)} {t("dash.tokens")}
                      {sessionsGrand > 0 ? ` · ${((g.total / sessionsGrand) * 100).toFixed(1)}%` : ""}
                    </span>
                  </td>
                </tr>
                {g.shown.map(renderSessionRow)}
              </tbody>
            ))
          )}
        </table>
      </div>
      {sessions.loading || sessions.failed || !sessions.count ? (
        <div className="status">{t(sessions.failed || analyticsError ? "dash.analyticsFailed"
          : sessions.loading ? "state.loading" : "state.noData")}</div>
      ) : (
        <div className="session-pages">
          <span>{t("dash.sessionsCount").replace("{n}", fmt(sessions.count))} · {fmtTokens(sessionsGrand)} {t("dash.tokens")}</span>
          {sessions.pages > 1 ? <>
            <button className="tool-btn ghost" disabled={sessions.page <= 1} onClick={() => sessions.go(sessions.page - 1)}>{t("dash.previous")}</button>
            <span>{sessions.page} / {sessions.pages}</span>
            <button className="tool-btn ghost" disabled={sessions.page >= sessions.pages} onClick={() => sessions.go(sessions.page + 1)}>{t("dash.next")}</button>
          </> : null}
        </div>
      )}
    </section>
  ) : null;

  // 速率 KPI 卡：hook 必须无条件调用。此前嵌在 view === "overview" 的条件 JSX 里，
  // 切分组时 hook 数量变化会触发 React #300，整页被错误边界接管后数据需重新加载。
  const rateCard = useMemo(() => (
    <div className={cardCls("rate", "kpi-card rate-card")}>
      <div className="kpi-label rate-label">
        <span className="rate-label-text">
          {lang === "zh"
            ? `${t("dash.kpiRate")}（${expandedCard === "rate" ? t("dash.rateActive1d") : t("dash.rateLatestHint")}）`
            : `${t("dash.kpiRate")} (${expandedCard === "rate" ? t("dash.rateActive1d") : t("dash.rateLatestHint")})`}
        </span>
        {expandBtn("rate")}
      </div>
      {expandedCard === "rate" ? (() => {
        // 全屏：近 1 天活跃明细（项目 → 会话 → 模型），旧版远端后端无此字段时回退空态
        const active = (rateData || {}).active_1d;
        const projects = (active && active.projects) || [];
        if (!projects.length) {
          return <div className="status">{t("state.noData")}</div>;
        }
        const sessionCount = projects.reduce((n, p) => n + (p.sessions || []).length, 0);
        return (
          <>
            <div className="table-hint">
              {t("dash.rateActiveSummary")
                .replace("{p}", String(projects.length))
                .replace("{n}", String(sessionCount))
                .replace("{t}", fmtTokens(active.tokens || 0))}
            </div>
            <div className="act-list">
              {projects.map((proj) => {
                const collapsed = rateCollapsed.has(proj.name);
                return (
                <div className="act-proj" key={proj.name}>
                  <div className="act-proj-head">
                    {/* v0.7.32：头部恢复 0.7.30 原样式（名称左、统计右、无整头点击态），
                        折叠收放改为独立按钮并加大尺寸 */}
                    <button
                      type="button"
                      className={`act-proj-toggle${collapsed ? " closed" : ""}`}
                      aria-expanded={!collapsed}
                      title={collapsed ? t("dash.rateExpandProject") : t("dash.rateCollapseProject")}
                      onClick={() => toggleRateProject(proj.name)}
                    >
                      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M2.5 4.5 6 8l3.5-3.5" />
                      </svg>
                    </button>
                    <span className="act-proj-name" title={proj.path || proj.name}>{proj.name}</span>
                    <span className="act-proj-stats">
                      {fmtTokens(proj.tokens)} {t("dash.tokens")} · {t("dash.sessionsCount").replace("{n}", String((proj.sessions || []).length))}
                    </span>
                  </div>
                  {collapsed ? null : (proj.sessions || []).map((s) => {
                    // 最新用过的模型置顶；会话头速率取该模型自己的速率，
                    // 与顶部模型行保持一致（不再显示整段会话的加权平均）
                    const models = (s.models || []).slice().sort(
                      (a, b) => (b.last || 0) - (a.last || 0) || (b.tokens || 0) - (a.tokens || 0),
                    );
                    const latestModel = models[0];
                    return (
                    <div className="act-session" key={s.session_key || s.session_id}>
                      <div className="act-session-row">
                        <span className="mono act-sid" title={s.session_id}>
                          {String(s.session_id).replace("session_", "").replace(/^codex-/, "").slice(0, 8)}…
                        </span>
                        <span className="act-agent" title={rateModelLabel(s.cli || s.agent, latestModel?.model)}>
                          <BrandIcon of={s.cli || s.agent} size={11} />
                          <span><RateModelLabel agent={s.cli || s.agent} model={latestModel?.model} /></span>
                        </span>
                        <span className="act-meta">
                          {fmtTokens(s.output)} out · {s.requests} req · {t("dash.rateEndedAgo").replace("{d}", fmtSpan(s.ended_ago_seconds || 0))}
                        </span>
                        <span className="act-rate" title={rateSampleTitle(latestModel || s)}>
                          {rateText(latestModel || s, true)}
                        </span>
                      </div>
                      <div className="act-models">
                        {models.map((m) => (
                          <div className="act-model-row" key={m.model}>
                            <span className="mono act-model-name" title={`${s.agent}/${m.model}`}>
                              <RateModelLabel agent={s.cli || s.agent} model={m.model} />
                            </span>
                            <span className="act-meta">
                              {fmtTokens(m.tokens)} {t("dash.tokens")} · {fmtTokens(m.output)} out · {m.requests} req
                            </span>
                            <span className="act-rate" title={rateSampleTitle(m)}>{rateText(m, true)}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                    );
                  })}
                </div>
                );
              })}
            </div>
          </>
        );
      })() : (() => {
        const latest = (rateData || {}).latest_sessions || [];
        if (!latest.length) {
          return <div className="kpi-sub">{t("state.noData")}</div>;
        }
        // 同名项目出现多次时用 #1/#2/#3 区分（按最近活跃排序，#1 最新）；
        // 完整会话 id 在悬浮提示里，行内不再占空间
        const projCount = {};
        for (const item of latest) projCount[item.project] = (projCount[item.project] || 0) + 1;
        const projSeen = {};
        return (
          <div className="rate-rows">
            {latest.map((item) => {
              const dupIdx = (projSeen[item.project] = (projSeen[item.project] || 0) + 1);
              const tag = projCount[item.project] > 1 ? `#${dupIdx}` : null;
              return (
                <div
                  className="rate-row"
                  key={item.session_key || item.session_id || `${item.project}#${dupIdx}`}
                  title={`${item.project} · ${item.session_id || "?"} · ${item.model || item.agent} · ${t("dash.rateEndedAgo").replace("{d}", fmtSpan(item.ended_ago_seconds || 0))}`}
                >
                  <span className="rate-name">{item.project}</span>
                  {tag ? <span className="rate-tag">{tag}</span> : null}
                  <span className="rate-model" title={[AGENT_LABELS[item.cli || item.agent] || item.cli || item.agent, item.model].filter(Boolean).join(" / ")}>
                    <BrandIcon of={item.cli || item.agent} size={12} />
                    <RateModelLabel agent={item.cli || item.agent} model={item.model} />
                  </span>
                  <span className="rate-val" title={rateSampleTitle(item)}>{rateText(item, true)}</span>
                </div>
              );
            })}
          </div>
        );
      })()}
    </div>
  ), [rateData, expandedCard, speedMode, rateCollapsed, lang, dragCard, dropTarget, nowMinute, refreshing, onRefresh]);

  return (
    <div className="page page-flex">
      <div className="analytics-shell">
      <SectionSidebar label={t("nav.analytics")} groups={ANALYTICS_NAV} view={view} onSelect={selectView} translate={t} />
      <div className="analytics-content">
      <header className="page-head">
        <div>
          <h1>{t("nav.analytics")}</h1>
          <div className="meta">
            {analytics
              ? t("dash.meta")
                .replace("{from}", analytics.date_range[0])
                .replace("{days}", analytics.days)
                .replace("{at}", String(analytics.generated_at || "").match(/\d{2}:\d{2}(?::\d{2})?/)?.[0] || "—")
              : t("state.loading")}
          </div>
        </div>
        <div className="head-controls">
          <AnalyticsRange period={period} dateRange={analytics?.date_range} onChange={setPeriod} />
          <label className="days-field">{t("dash.target")}
            <Select
              value={target}
              ariaLabel={t("dash.target")}
              onChange={(value) => {
                setTarget(value);
                try { localStorage.setItem(TARGET_KEY, value); } catch {}
              }}
              options={targets.map((item) => [item.id, targetLabel(item)])}
            />
          </label>
          <label className="days-field">{t("dash.agent")}
            <Select
              value={agent}
              ariaLabel={t("dash.agent")}
              onChange={changeAgent}
              options={AGENT_FILTER_OPTIONS.map(([value, label]) =>
                [value, value === "all" ? t("dash.agentAll") : label])}
            />
          </label>
          <button
            type="button"
            className="btn refresh-inline"
            title={`${t("tip.refresh")} (F5)`}
            aria-keyshortcuts="F5"
            disabled={refreshing}
            onClick={() => onRefresh && onRefresh()}
          >
            <RefreshIcon spinning={refreshing} /> {t("tip.refresh")}
          </button>
        </div>
      </header>
      <div className="page-body">
      {analytics && !analytics.history_version && <div className="table-hint">{t("dash.legacyRange")}</div>}
      <div className={`error-card${analyticsError ? "" : " hidden"}`} style={{ margin: "0 0 12px" }}>
        {analyticsError}
      </div>
      {/* 概览保持挂载，保留周图状态。 */}
      <div className="analytics-view" style={{ display: view === "overview" ? undefined : "none" }}>
      <div className="kpi-row">
        <div className="kpi-card">
          <div className="kpi-label">{t("dash.kpiWeek")}{agent !== "all" ? ` · ${AGENT_LABELS[agent]}` : ""}</div>
          <div className="kpi-value">{fmtTokens(kpi.week_total)}</div>
          <div className="kpi-sub">
            {wowHtml}
            {wowHtml ? ` ${t("dash.kpiWeekSub")}` : (kpi.prev_week_total > 0 ? "" : t("dash.kpiWeekSub"))}
            {kpi.prev_week_total > 0
              ? ` · ${t("dash.kpiWeekBase").replace("{v}", fmtTokens(kpi.prev_week_total))}`
              : ""}
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">{t("dash.kpiToday")}</div>
          <div className="kpi-value">{fmtTokens(kpi.today_total)}</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">{t("dash.kpiCacheToday")}</div>
          <div className="kpi-value">{fmtPct(todayCacheRate)}</div>
        </div>
        {rateCard}
      </div>

      <section className="block">
        <div className="quotas-head">
          <h2>{t("dash.quotas")}{agent !== "all" ? ` · ${AGENT_LABELS[agent]}` : ""}</h2>
          <div className="quota-actions">
            {displaySel.size > 0 && !editingQuotas && (
              <button
                type="button"
                className={`qtoken-switch${quotaTokenMode === "tokens" ? " on" : ""}`}
                role="switch"
                aria-checked={quotaTokenMode === "tokens"}
                title={t("dash.quotaTokenToggle")}
                onClick={toggleQuotaTokenMode}
              >
                <span className="qtoken-track"><span className="qtoken-knob" /></span>
                <span className="qtoken-label">{t("dash.quotaTokenLabel")}</span>
              </button>
            )}
            {(displaySel.size > 0 || editingQuotas) && (
              <button type="button" className="quota-link" aria-expanded={editingQuotas}
                onClick={() => setEditingQuotas(!editingQuotas)}>
                {t(editingQuotas ? "dash.quotaDone" : "dash.quotaManage")}
              </button>
            )}
          </div>
        </div>
        {readOnly && <div className="table-hint">{t(target.startsWith("ssh:") ? "dash.remoteReadOnly" : "dash.wslReadOnly")}</div>}
        {editingQuotas ? (
          <QuotaPicker data={data} selected={displaySel} onChange={updateSelection} />
        ) : !displaySel.size ? (
          <QuotaStart onAdd={() => setEditingQuotas(true)} />
        ) : filteredOut ? (
          <div className="quota-filter-empty">
            {t("dash.quotaFiltered")}
            <button type="button" className="quota-link" onClick={() => changeAgent("all")}>{t("dash.agentAll")}</button>
          </div>
        ) : (
          <>
            {usagePayload && usagePayload.error ? (
              <div className="quota-unavailable">
                {t("dash.quotaUnavailable")} — {usagePayload.error}
                <span>{t("dash.quotaUnavailableHint")}</span>
              </div>
            ) : null}
            <div className="quota-grid" style={{ marginTop: (usagePayload && usagePayload.error) ? 10 : 0 }}>
              {accounts.map((account) => (
                <QuotaCard
                  key={`${target}:${account.provider}:${account.account_id || "default"}`}
                  target={target} device={device} readOnly={readOnly}
                  account={account}
                  versions={versions}
                  onUpgrade={readOnly ? null : setUpgradeProvider}
                  upgrading={readOnly ? null : upgrading}
                  providerKey={agentProviderKey(account.provider)}
                  accountState={accountStates[agentProviderKey(account.provider)]}
                  tokenMode={quotaTokenMode}
                  estimates={quotaEstimates}
                  onRefresh={target.startsWith("ssh:") ? () => refreshUsage(target) : onRefresh}
                />
              ))}
              {(usagePayload && !usagePayload.error ? shownErrors : []).map((err) => {
                const errorKey = `${target}:${err.provider}:${err.account_id || "default"}`;
                const providerKey = agentProviderKey(err.provider);
                const displayError = loginFeedback[errorKey] ? { ...err, login_feedback: loginFeedback[errorKey] } : err;
                return (<QuotaErrorCard
                  key={`${errorKey}:${err.error}`} readOnly={readOnly}
                  err={displayError}
                  providerKey={providerKey}
                  accountState={accountStates[providerKey]}
                  refreshing={refreshing}
                  onFix={async (action) => {
                    if (action === "refresh") {
                      if (target.startsWith("ssh:")) await refreshUsage(target);
                      else if (onRefresh) onRefresh();
                    } else if (action === "login" && providerKey) {
                      setLoginFeedback((prev) => ({ ...prev, [errorKey]: { ok: true, text: t("err.loginStarting") } }));
                      const result = await window.api.loginAgent(target, providerKey, data && data.environment, err.account_id || "default");
                      if (!result || !result.ok) {
                        setLoginFeedback((prev) => ({ ...prev, [errorKey]: { ok: false, text: t("err.loginNeedsSettings") } }));
                        openQuotaSettings(providerKey);
                      } else {
                        setLoginFeedback((prev) => ({ ...prev, [errorKey]: { ok: true, text: t("err.loginStarted") } }));
                        setTimeout(() => { if (onRefresh) onRefresh(); }, 1200);
                      }
                    } else {
                      openQuotaSettings(providerKey);
                    }
                  }}
                />
                );
              })}
              {!accounts.length && !shownErrors.length && !usagePayload?.error && (
                <div className="status">{t(data ? "state.noData" : "state.loading")}</div>
              )}
            </div>
          </>
        )}
      </section>

      <QuotaWeeklyCard target={target} period={period} weekStart={weekStart}
        accounts={[...calibrationAccounts, ...allAccounts, ...errors]}
        selected={displaySel} visible={visible && view === "overview"} />
      </div>

      <div className="dashboard-cards">
      {view === "trends" ? (<section
        {...cardMods("daily")}
        className={`${cardCls("daily")} card-w-full${dragCard === "daily" ? " dragging" : ""}${dropTarget === "daily" && dragCard && dragCard !== "daily" ? " drop-target" : ""}`}
      >
        <div className="card-head-row">
          {dragHandle("daily")}
          <h2>{t("dash.trend")}</h2>
          <div className="card-head-actions">
            <Select
              value={trendGran}
              ariaLabel={t("dash.granularity")}
              onChange={(value) => {
                setTrendGran(value);
                try { localStorage.setItem(TREND_KEY, value); } catch {}
              }}
              options={[
                ["auto", t("dash.auto") + (trendGran === "auto" ? " · " + unitLabel : "")],
                ["hourly", t("dash.trendHourly")],
                ["day", t("dash.trendDaily")],
                ["week", t("dash.trendWeekly")],
                ["month", t("dash.trendMonthly")],
              ]}
            />
            {expandBtn("daily")}
          </div>
        </div>
        <div className="legend">
          {SERIES_DEFS.map(([key, name, color]) => (
            <span className="item" key={key}>
              <span className="swatch" style={{ background: color }} />{name}
            </span>
          ))}
        </div>
        {!analytics && !analyticsError
          ? <div className="status">{t("state.loading")}</div>
          : trendLabels.length
            ? dailyChart
            : <div className="status">{t("state.noData")}</div>}
      </section>) : null}

      {view === "trends" ? (<section
        {...cardMods("yearly")}
        className={`${cardCls("yearly")} card-w-flex${dragCard === "yearly" ? " dragging" : ""}${dropTarget === "yearly" && dragCard && dragCard !== "yearly" ? " drop-target" : ""}`}
      >
          <div className="card-head-row">
            {dragHandle("yearly")}
            <h2>{t("dash.yearly")}</h2>
            <div className="card-head-actions">
              {activity.years.length > 1 ? (
                <Select value={activity.year} onChange={setCalendarSelection}
                  ariaLabel={t("dash.yearly")} options={activity.years.map((year) => [year, year])} />
              ) : <span className="table-hint">{activity.year}</span>}
              {expandBtn("yearly")}
            </div>
          </div>
          {activity.calendar && <CalendarHeatmap calendar={activity.calendar} />}
        </section>) : null}
        {view === "projects" ? (<section
          {...cardMods("share")}
          className={`${cardCls("share", "card card-model-share")} card-w-side${dragCard === "share" ? " dragging" : ""}${dropTarget === "share" && dragCard && dragCard !== "share" ? " drop-target" : ""}`}
        >
          <div className="card-head-row">
            {dragHandle("share")}
            <h2>{t("dash.modelShare")}</h2>
            {expandBtn("share")}
          </div>
          <DonutChart items={pieItems} />
        </section>) : null}

      {view === "trends" ? (<section
        {...cardMods("dailyModel")}
        className={`${cardCls("dailyModel")} card-w-full${dragCard === "dailyModel" ? " dragging" : ""}${dropTarget === "dailyModel" && dragCard && dragCard !== "dailyModel" ? " drop-target" : ""}`}
      >
        <div className="card-head-row">
          {dragHandle("dailyModel")}
          <h2>{t("dash.dailyModel").replace("{unit}", unitLabel)}</h2>
          {expandBtn("dailyModel")}
        </div>
        <div className="legend">
          {models.map((model, i) => (
            <span className="item" key={model}>
              <span className="swatch" style={{ background: MODEL_PALETTE[i % MODEL_PALETTE.length] }} />
              {model}
            </span>
          ))}
        </div>
        <StackedBars
          zoomable
          key={chartKey}
          labels={labels}
          series={models.map((model, i) => ({
            color: MODEL_PALETTE[i % MODEL_PALETTE.length],
            data: buckets.map((row) => row.models[i] || 0),
          }))}
          columnTip={(i) => {
            const { date, models: perModel, total } = buckets[i];
            return `<b>${esc(date)}</b>` +
              models.map((model, j) => perModel[j]
                ? `<div class="tt-row"><span class="swatch" style="background:${MODEL_PALETTE[j % MODEL_PALETTE.length]}"></span>${esc(model)}` +
                  `<span class="tt-val">${fmtTokens(perModel[j])}</span></div>`
                : "").join("") +
              `<div class="tt-row">${t("dash.ttTotal")}<span class="tt-val">${fmtTokens(total)}</span></div>`;
          }}
        />
      </section>) : null}

      {view === "trends" ? (<section
        {...cardMods("cacheRate")}
        className={`${cardCls("cacheRate")} card-w-half${dragCard === "cacheRate" ? " dragging" : ""}${dropTarget === "cacheRate" && dragCard && dragCard !== "cacheRate" ? " drop-target" : ""}`}
      >
          <div className="card-head-row">
            {dragHandle("cacheRate")}
            <h2>{t("dash.cacheRate").replace("{unit}", unitLabel)}</h2>
            {expandBtn("cacheRate")}
          </div>
          <LineChart key={chartKey} zoomable labels={labels} values={buckets.map((entry) => entry.cache_hit_rate)} />
        </section>) : null}
        {view === "projects" ? (<section
          {...cardMods("topProjects")}
          className={`${cardCls("topProjects")} card-w-half${dragCard === "topProjects" ? " dragging" : ""}${dropTarget === "topProjects" && dragCard && dragCard !== "topProjects" ? " drop-target" : ""}`}
        >
          <div className="card-head-row">
            {dragHandle("topProjects")}
            <h2>{t("dash.topProjects")}</h2>
            {expandBtn("topProjects")}
          </div>
          {(() => {
            // 常规视图前 10 够聚焦；铺满视图展示全部
            const ranked = (analytics && analytics.project_rank) || [];
            const shown = expandedCard === "topProjects" ? ranked : ranked.slice(0, 10);
            return shown.length
              ? <ProjectBars items={shown} />
              : <div className="status">{t("state.noData")}</div>;
          })()}
        </section>) : null}

      {sessionsCard}
      </div>
      {!readOnly && upgradeProvider && (
        <UpgradeOverlay
          provider={upgradeProvider}
          payload={usagePayload || { data: {} }}
          onClose={() => setUpgradeProvider(null)}
          onStart={(targets) => beginUpgrade(targets)}
        />
      )}
      </div>
      </div>
      </div>
    </div>
  );
}
