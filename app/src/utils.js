// 通用工具：转义、格式化、图表坐标辅助。与 v0.2.0 渲染逻辑保持一致。

export function esc(value) {
  return String(value).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export function fmt(value) {
  return value == null ? "-" : Math.round(value).toLocaleString("en-US");
}

/// token 数量统一为 M/B 单位（保留两位小数）；K 一位小数、<1000 取整。
/// 用于 KPI、图表 tooltip 与会话表，避免裸大数字。
export function fmtTokens(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "-";
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, "")}K`;
  return String(Math.round(n));
}

/// 图表坐标轴/图例用的紧凑单位：M/B 同样保留两位小数（与 fmtTokens 对齐）
export function abbrev(value) {
  if (value >= 1e9) return (value / 1e9).toFixed(2) + "B";
  if (value >= 1e6) return (value / 1e6).toFixed(2) + "M";
  if (value >= 1e3) return (value / 1e3).toFixed(0) + "K";
  return String(Math.round(value));
}

/// 两位小数版（配额 token 估算显示用）
export function abbrev2(value) {
  if (value >= 1e9) return (value / 1e9).toFixed(2) + "B";
  if (value >= 1e6) return (value / 1e6).toFixed(2) + "M";
  if (value >= 1e3) return (value / 1e3).toFixed(1) + "K";
  return String(Math.round(value));
}

export function fmtPct(fraction) {
  return fraction == null ? "-" : (fraction * 100).toFixed(1) + "%";
}

// 外层快捷重置按钮在用量达到 80% 时出现；hint 内的入口不受此门槛限制。
export const QUOTA_RESET_THRESHOLD = 80;

// 指定窗口（按标签片段匹配，如 "5h" / "7d"）的用量百分比；无数据返回 0
export function windowUsagePct(account, labelPart) {
  const w = (account.windows || []).find((item) => String(item.label || "").includes(labelPart));
  return w && w.used_percent != null ? Number(w.used_percent) : 0;
}

// 是否有任一窗口用量接近见底（≥threshold%）
export function nearQuotaLimit(account, threshold = QUOTA_RESET_THRESHOLD) {
  return (account.windows || []).some(
    (item) => item.used_percent != null && Number(item.used_percent) >= threshold,
  );
}

export function fmtTimestamp(seconds, withSeconds = false) {
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return "-";
  const pad = (n) => String(n).padStart(2, "0");
  const base = `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return withSeconds ? `${base}:${pad(date.getSeconds())}` : base;
}

export function fmtReset(seconds) {
  if (seconds == null) return "";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `resets in ${d}d ${h}h`;
  if (h > 0) return `resets in ${h}h ${m}m`;
  return `resets in ${m}m`;
}

export function fmtSpan(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export function niceMax(value) {
  const exp = Math.pow(10, Math.floor(Math.log10(value)));
  const fraction = value / exp;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  return nice * exp;
}

// 用可见柱及参考线的实际峰值定轴。比通用 niceMax 的进位更细，
// 并保留少量顶端空白，让接近刻度的柱子也能填满图表。
export function groupedBarsScale(series, references = []) {
  const barsPeak = series.reduce((high, item) =>
    item.data.reduce((max, value) => Number.isFinite(value) ? Math.max(max, value) : max, high), 0);
  const peak = references.reduce((high, { value }) => Number.isFinite(value) ? Math.max(high, value) : high, barsPeak);
  if (!peak) return { peak, maxVal: 1 };
  const padded = peak * 1.08;
  const quantum = 10 ** (Math.floor(Math.log10(padded)) - 1);
  return { peak, maxVal: Math.ceil(padded / quantum) * quantum };
}

export function levelClass(pct) {
  if (pct < 50) return "low";
  if (pct < 80) return "mid";
  return "high";
}

// 当前时间在配额窗口内走过的比例（对齐终端版 window_time_fraction）
export function timeFractionOf(w) {
  if (!w.window_seconds || w.window_seconds <= 0 || w.reset_after_seconds == null) return null;
  return Math.min(1, Math.max(0, (w.window_seconds - w.reset_after_seconds) / w.window_seconds));
}

export function isNewerVersion(latest, current) {
  const a = String(latest).split(".").map((n) => parseInt(n, 10) || 0);
  const b = String(current).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
}

export const AGENT_LABELS = {
  all: "All agents",
  kimi: "Kimi Code",
  "kimi-work": "Kimi Work",
  codex: "Codex",
  glm: "GLM",
  deepseek: "DeepSeek",
  omp: "OMP",
  zcode: "ZCode",
  dsh: "DSH",
  pi: "Pi",
};

export const AGENT_COLORS = {
  kimi: "#5b8def",
  "kimi-work": "#7c6cf0",
  codex: "#4cc38a",
  glm: "#e5a545",
  deepseek: "#9b7ede",
  omp: "#2dd4bf",
  zcode: "#2563eb",
  dsh: "#4f46e5",
  pi: "#a855f7",
  other: "#94a3b8",
};

// --- 主题（跨窗口同步，选择持久化在本机 localStorage） -------------------------

const THEME_KEY = "ai-usage-monitor.theme";

export function readThemePreference() {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (["system", "dark", "light"].includes(stored)) return stored;
  } catch {}
  return "system";
}

export function resolvedTheme(preference) {
  if (preference === "light" || preference === "dark") return preference;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function applyTheme(preference) {
  document.documentElement.dataset.theme = resolvedTheme(preference);
}

export function writeThemePreference(preference) {
  try { localStorage.setItem(THEME_KEY, preference); } catch {}
}

export function watchExternalTheme(onChange) {
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  const onMedia = () => {
    if (readThemePreference() === "system") onChange("system");
  };
  const onStorage = (event) => {
    if (event.key && event.key !== THEME_KEY) return;
    onChange(readThemePreference());
  };
  media.addEventListener("change", onMedia);
  window.addEventListener("storage", onStorage);
  return () => {
    media.removeEventListener("change", onMedia);
    window.removeEventListener("storage", onStorage);
  };
}

// --- 设置页"显示"面板的 provider 顺序（拖拽重排，Dashboard/看板共用） ---------

export const DISPLAY_SELECTION_KEY = "ai-usage-monitor.display-providers";
export const DISPLAY_ORDER_KEY = "ai-usage-monitor.display-provider-order";

export function readDisplaySelection() {
  try {
    const stored = JSON.parse(localStorage.getItem(DISPLAY_SELECTION_KEY) || "null");
    if (Array.isArray(stored)) return new Set(stored.filter((p) => typeof p === "string" && p.trim()));
  } catch {}
  return new Set();
}

export function writeDisplaySelection(selection) {
  try { localStorage.setItem(DISPLAY_SELECTION_KEY, JSON.stringify([...selection])); } catch {}
}

export function readDisplayOrder() {
  try {
    const stored = JSON.parse(localStorage.getItem(DISPLAY_ORDER_KEY) || "null");
    if (Array.isArray(stored)) return stored.filter((p) => typeof p === "string");
  } catch {}
  return null;
}

export function writeDisplayOrder(order) {
  try { localStorage.setItem(DISPLAY_ORDER_KEY, JSON.stringify(order)); } catch {}
}

// 存储顺序与当前已知 provider 合并：失效项剔除，新 provider 附后
export function mergeDisplayOrder(known) {
  const stored = readDisplayOrder() || [];
  const valid = stored.filter((p) => known.includes(p));
  return [...valid, ...known.filter((p) => !valid.includes(p))];
}

// 数组按显示面板顺序重排；未列入的项保持原相对顺序附后（sort 稳定）
export function sortByDisplayOrder(items, getProvider, order = readDisplayOrder()) {
  if (!order || !order.length) return items;
  const rank = new Map(order.map((name, i) => [name, i]));
  const fallback = order.length;
  return items.slice().sort((a, b) =>
    (rank.has(getProvider(a)) ? rank.get(getProvider(a)) : fallback)
    - (rank.has(getProvider(b)) ? rank.get(getProvider(b)) : fallback));
}

// div/span 伪按钮的键盘激活（Enter/Space），行为对齐原生 button；
// 仅配合 role="button" + tabIndex 使用，避免屏幕阅读器语义缺失
export function activateOnKeys(handler) {
  return (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      handler(event);
    }
  };
}

// --- 全局悬浮提示框（图表 hover 共用） -----------------------------------------

let tooltipEl = null;

export function ensureTooltip() {
  if (tooltipEl) return tooltipEl;
  tooltipEl = document.createElement("div");
  tooltipEl.id = "tooltip";
  document.body.appendChild(tooltipEl);
  return tooltipEl;
}

export function showTooltip(x, y, html) {
  const el = ensureTooltip();
  el.innerHTML = html;
  el.style.display = "block";
  const rect = el.getBoundingClientRect();
  let left = x + 14;
  let top = y + 14;
  if (left + rect.width > window.innerWidth - 8) left = x - rect.width - 12;
  if (top + rect.height > window.innerHeight - 8) top = y - rect.height - 12;
  el.style.left = `${Math.max(4, left)}px`;
  el.style.top = `${Math.max(4, top)}px`;
}

export function hideTooltip() {
  if (tooltipEl) tooltipEl.style.display = "none";
}

export function tipTitle(text) {
  return `<b>${esc(text)}</b>`;
}

export function tipRow(name, value, color = "") {
  const swatch = color ? `<span class="swatch" style="background:${color}"></span>` : "";
  return `<div class="tt-row">${swatch}${esc(name)}<span class="tt-val">${esc(value)}</span></div>`;
}

// 图表容器统一 hover 处理：目标元素带 data-tip 时显示悬浮框
export function bindChartTooltip(ref) {
  const container = ref.current;
  if (!container) return () => {};
  const onMove = (event) => {
    const target = event.target;
    const tip = target instanceof Element ? target.dataset.tip : null;
    if (tip) showTooltip(event.clientX, event.clientY, tip);
    else hideTooltip();
  };
  container.addEventListener("mousemove", onMove);
  container.addEventListener("mouseleave", hideTooltip);
  return () => {
    container.removeEventListener("mousemove", onMove);
    container.removeEventListener("mouseleave", hideTooltip);
  };
}

// 柱状图统一 click 处理：左键点中 data-tip 元素弹出提醒；点空白处、
// 滚轮（缩放/滚动视图）或指针划出图表都会关闭提醒
export function bindChartClickTooltip(ref) {
  const container = ref.current;
  if (!container) return () => {};
  const onClick = (event) => {
    if (event.button !== 0) return;
    const target = event.target instanceof Element ? event.target.closest("[data-tip]") : null;
    if (target && container.contains(target)) {
      showTooltip(event.clientX, event.clientY, target.dataset.tip);
      // 阻止 document 级关闭监听把刚弹出的提醒立刻关掉
      event.stopPropagation();
    } else {
      hideTooltip();
    }
  };
  const onDocClick = () => hideTooltip();
  const onWheel = () => hideTooltip();
  container.addEventListener("click", onClick);
  container.addEventListener("wheel", onWheel, { passive: true });
  container.addEventListener("mouseleave", hideTooltip);
  document.addEventListener("click", onDocClick);
  document.addEventListener("wheel", onWheel, { passive: true });
  return () => {
    container.removeEventListener("click", onClick);
    container.removeEventListener("wheel", onWheel);
    container.removeEventListener("mouseleave", hideTooltip);
    document.removeEventListener("click", onDocClick);
    document.removeEventListener("wheel", onWheel);
  };
}
