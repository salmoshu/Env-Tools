// 悬浮看板只展示额度窗口。账号管理、升级和重置留在主窗口。
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import Titlebar, { PinIcon, RefreshIcon } from "../components/Titlebar.jsx";
import Select from "../components/Select.jsx";
import BrandIcon from "../components/BrandIcon.jsx";
import { agentProviderKey, matchesViewedAccount, useAgentAccountStates } from "../agentAccounts.js";
import { boardPercent, boardQuotaView } from "../boardQuota.js";
import { t } from "../i18n.js";
import {
  DISPLAY_ORDER_KEY, DISPLAY_SELECTION_KEY, fmtReset, levelClass, readDisplayOrder,
  readDisplaySelection, timeFractionOf,
} from "../utils.js";

const BOARD_PROVIDER_KEY = "ai-usage-monitor.board-provider";
const SHORT_NAMES = { "Kimi Code": "Kimi", "OpenAI Codex": "Codex" };

function readDisplay() {
  return { enabled: readDisplaySelection(), order: readDisplayOrder() };
}

function windowLabel(label) {
  if (label === "Monthly Total") return "month";
  if (label === "Tools Quota") return t("board.tools");
  return String(label || "—").replace(/\s+window$/i, "");
}

function QuotaRow({ account, quota }) {
  const label = windowLabel(quota.label);
  const percent = boardPercent(quota.used_percent);
  const elapsed = timeFractionOf(quota);
  const name = `${account.provider} · ${label}`;
  const hint = [account.account_label, name, fmtReset(quota.reset_after_seconds),
    account.stale && t("dash.quotaStale")].filter(Boolean).join(" · ");
  return (
    <div className="board-quota" title={hint}>
      <span className="board-period">{label}</span>
      <div className="bar" role="progressbar" aria-label={name} aria-valuenow={percent ?? undefined}
        aria-valuemin={0} aria-valuemax={100}>
        {percent != null ? <div className={`fill ${levelClass(percent)}`} style={{ width: `${percent}%` }} /> : null}
        {Number.isFinite(elapsed) ? <div className="marker" style={{ left: `${elapsed * 100}%` }} /> : null}
      </div>
      <span className="board-percent">{percent == null ? "—" : `${percent.toFixed(1)}%`}</span>
    </div>
  );
}

export default function Board({ lastPayload, refreshing, onRefresh }) {
  const frame = useRef(null);
  const [pinned, setPinned] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [display, setDisplay] = useState(readDisplay);
  const [preferred, setPreferred] = useState(() => {
    try { return localStorage.getItem(BOARD_PROVIDER_KEY) || ""; } catch { return ""; }
  });
  const accounts = lastPayload?.data?.accounts || [];
  const errors = lastPayload?.data?.errors || [];
  const states = useAgentAccountStates(accounts);
  const { providers, provider, visible } = boardQuotaView(
    accounts.filter((account) => matchesViewedAccount(account, accounts, states)), preferred, display,
  );
  useEffect(() => {
    window.api.getPinState().then(setPinned);
    const onStorage = (event) => {
      if (!event.key || event.key === DISPLAY_SELECTION_KEY || event.key === DISPLAY_ORDER_KEY) setDisplay(readDisplay());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    const clearControlFocus = () => {
      const active = document.activeElement;
      if (frame.current?.contains(active) && active.matches("button, select")) active.blur();
    };
    // 窗口手动拉高后，内容下方的空白属于 #root，也要响应点击。
    const onPointerDown = (event) => {
      if (event.button === 0 && !event.target.closest("button, select")) clearControlFocus();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    const offCaptionPress = window.api.onBoardCaptionPress(clearControlFocus);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      offCaptionPress();
    };
  }, []);

  // 测量内容自身，避免把 #root 的 100vh 最小高度当成内容高度。
  // 展开下拉时把绝对定位的菜单也计入，避免矮窗口裁掉选项。
  useLayoutEffect(() => {
    const element = frame.current;
    const fit = () => window.api.fitHeight(Math.max(element.offsetHeight, element.scrollHeight));
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    fit();
    return () => observer.disconnect();
  }, [provider, filterOpen]);

  const changeProvider = (next) => {
    setPreferred(next);
    try { localStorage.setItem(BOARD_PROVIDER_KEY, next); } catch {}
    window.scrollTo(0, 0);
  };
  return (
    <div className="board-frame" ref={frame}>
      <Titlebar onLogoClick={() => window.api.openMainFromBoard()}>
        <Select
          className="board-filter"
          ariaLabel={t("board.filter")}
          value={provider}
          onChange={changeProvider}
          onOpenChange={setFilterOpen}
          options={[["", t("dash.agentAll")], ...providers.map((name) => [name, SHORT_NAMES[name] || name])]}
        />
        <span className="btn-spacer" />
        <button type="button" className="btn" title={`${t("tip.refresh")} (F5)`}
          aria-label={t("tip.refresh")} disabled={refreshing} onClick={() => onRefresh?.()}>
          <RefreshIcon spinning={refreshing} />
        </button>
        <button type="button" className={`btn${pinned ? " active" : ""}`} aria-pressed={pinned}
          title={t("tip.pin")} onClick={async () => setPinned(await window.api.togglePin())}>
          <PinIcon />
        </button>
      </Titlebar>
      <div className="board-quotas">
        {visible.map((account) => (
          <section key={account.provider} className={`board-group${account.stale ? " stale" : ""}`}
            aria-label={account.provider} data-provider-key={agentProviderKey(account.provider) || undefined}>
            {!provider ? (
              <div className="board-agent" title={account.provider}>
                <BrandIcon of={account.provider} size={14} />
                <span>{SHORT_NAMES[account.provider] || account.provider}</span>
              </div>
            ) : null}
            <div className="board-windows">
              {account.windows.map((quota, index) => (
                <QuotaRow key={`${quota.label}:${index}`} account={account} quota={quota} />
              ))}
            </div>
          </section>
        ))}
        {!display.enabled.size ? (
          <div className="board-status">
            {t("board.addQuotas")}
          </div>
        ) : !visible.length ? (
          <div className="board-status" role="status">
            {t(!lastPayload ? "state.loading" : lastPayload.error || errors.length ? "dash.quotaUnavailable" : "board.noWindows")}
          </div>
        ) : null}
      </div>
    </div>
  );
}
