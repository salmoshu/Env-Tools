// Tools 页：独立组件按 Agent、开发工具、系统工具分类管理。
// Windows 上按 Windows / WSL 分区，Linux 直接管理本机。
// WSL Tab 顶部为发行版条：展示系统版本（os-release），点击可切换组件管理
// 目标（与设置页的数据源发行版解耦；无 bash 的发行版不可选）。
// Remote targets 收进 "+" 按钮展开。动作统一跑仓库根的 setup 脚本（WSL 内
// 交互式 bash 以保留 NVM/PATH），输出按行流式滚动；openssh 额外提供状态查看。

import { useEffect, useRef, useState } from "react";
import { useInstallState, setInstallResult, clearInstallLog, busyComponents } from "../installState.js";
import { t, useLang } from "../i18n.js";
import { isNewerVersion, activateOnKeys } from "../utils.js";
import BrandIcon from "../components/BrandIcon.jsx";
import Select from "../components/Select.jsx";
import { showToast } from "../toast.jsx";

const CATEGORIES = ["agents", "development", "system"];

const COMPONENTS = [
  {
    key: "kimi",
    name: "Kimi Code",
    category: "agents",
    payloadKey: "Kimi Code",
    detect: "kimi",
    platforms: ["linux", "windows"],
    descKey: "tools.descKimi",
    actions: [{ key: "kimi", detect: "kimi" }],
  },
  {
    key: "codex",
    name: "Codex",
    category: "agents",
    payloadKey: "OpenAI Codex",
    detect: "codex",
    platforms: ["linux", "windows"],
    descKey: "tools.descCodex",
    actions: [{ key: "codex", detect: "codex" }],
  },
  {
    key: "entire",
    name: "Entire CLI",
    category: "development",
    detect: "entire",
    platforms: ["linux", "windows"],
    descKey: "tools.descEntire",
    actions: [{ key: "entire", detect: "entire" }],
  },
  {
    key: "zcode",
    name: "ZCode",
    category: "agents",
    payloadKey: "ZCode",
    detect: "zcode",
    platforms: ["windows"],
    descKey: "tools.descZcode",
    actions: [{ key: "zcode", detect: "zcode" }],
  },
  {
    key: "nodejs",
    name: "Node.js",
    category: "development",
    detect: "node",
    platforms: ["linux", "windows"],
    descKey: "tools.descNodejs",
    actions: [{ key: "nodejs", detect: "node" }],
  },
  {
    key: "kdesk",
    name: "KDesk",
    category: "system",
    platforms: ["windows"],
    descKey: "tools.descKdesk",
    actions: [{ key: "kdesk", detect: "kdesk" }],
  },
  {
    key: "openssh",
    name: "OpenSSH Server",
    category: "system",
    platforms: ["linux", "windows"],
    descKey: "tools.descOpenssh",
    actions: [
      { key: "openssh", detect: "openssh" },
      { key: "openssh:status", labelKey: "tools.checkStatus", ghost: true },
    ],
  },
];

// 每个组件的版本只读取当前平台/发行版的探测结果。
function ComponentVersion({ component, versions, detected, disabled, onUpgrade }) {
  if (!component.detect) return null;
  const current = detected && detected[component.detect];
  const latest = (versions[component.payloadKey] || {}).latest;
  const newer = current && latest && isNewerVersion(latest, current);
  const clickable = newer && !disabled;
  const fire = () => onUpgrade(component.key, `${t("tools.update")} ${component.name}`);
  return (
    <div className="tool-vers">
      <span
        className={`tool-ver${clickable ? " upgrade" : ""}`}
        role={clickable ? "button" : undefined}
        tabIndex={clickable ? 0 : undefined}
        title={clickable ? t("upgrade.click") : undefined}
        onClick={clickable ? fire : undefined}
        onKeyDown={clickable ? activateOnKeys(fire) : undefined}
      >
        {detected === null ? t("tools.checking") : current ? `v${current}` : t("tools.notInstalled")}
        {newer ? <span className="new"> → {latest}</span> : null}
      </span>
    </div>
  );
}

const TAB_KEY = "tools.platform-tab";
// WSL Tab 的组件管理目标发行版（与设置页的数据源发行版解耦：装哪台就探哪台，
// 不连带改分析数据源）。空串 = 未定，回退数据源发行版。
const WSL_TARGET_KEY = "tools.wsl-target";
const CATEGORY_KEY = "tools.category";

// 切页回来不重复探测：组件版本/发行版清单在模块级缓存 60s，
// 避免每次进入组件管理都重新起一批 wsl/cmd 子进程（切页卡顿来源）
const detectCache = new Map();
let distroCache = { value: null, at: 0 };
const DETECT_CACHE_MS = 60 * 1000;

export default function Tools({ lastPayload }) {
  useLang();
  const linux = window.api.platform === "linux";
  const [platformTab, setPlatformTab] = useState(() => {
    if (linux) return "linux";
    try {
      const stored = localStorage.getItem(TAB_KEY);
      if (stored === "windows" || stored === "wsl") return stored;
    } catch {}
    return "windows";
  });
  const [showRemote, setShowRemote] = useState(false);
  const [category, setCategory] = useState(() => {
    try {
      const stored = localStorage.getItem(CATEGORY_KEY);
      if (CATEGORIES.includes(stored)) return stored;
    } catch {}
    return "all";
  });
  // 运行状态与日志来自全局 installState：切页后回来仍在（升级/安装常驻）
  const install = useInstallState();
  const running = install.running;
  const runs = install.runs || {};
  const runCount = Object.keys(runs).length;
  const log = install.log;
  const result = install.result;
  const [logFilter, setLogFilter] = useState("all");
  const clearTerm = clearInstallLog;
  const [statuses, setStatuses] = useState({});
  // 当前 Tab 的组件探测：{kimi,codex,entire,node:版本|null, openssh,kdesk:bool}
  const [detected, setDetected] = useState(null);
  const [detectError, setDetectError] = useState(false);
  // WSL Tab 的发行版清单：[{name, version, current, manageable}]，null=未加载
  const [wslDistros, setWslDistros] = useState(null);
  // 组件管理目标（仅影响 Tools 页动作，持久化在 localStorage）
  const [wslTarget, setWslTarget] = useState(() => {
    if (linux) return "";
    try { return localStorage.getItem(WSL_TARGET_KEY) || ""; } catch { return ""; }
  });
  const [sshList, setSshList] = useState([]);
  const [sshForm, setSshForm] = useState({ host: "", port: "22", user: "" });
  const [sshBusy, setSshBusy] = useState("");
  const [sshNote, setSshNote] = useState("");
  const logRef = useRef(null);
  const detectRequest = useRef(0);
  const statusRequest = useRef(0);

  const data = (lastPayload && lastPayload.data) || {};
  const environment = linux ? "Linux" : data.environment || "windows";
  const versions = data.versions || {};
  const windowsSetupScript = data.windows_setup_script || "";
  const busy = busyComponents(install, platformTab, wslTarget);
  const canManage = platformTab !== "wsl" || Boolean(wslDistros?.some(d => d.manageable && d.name === wslTarget));

  useEffect(() => {
    (async () => {
      try {
        const result = await window.api.sshList();
        if (result && result.connections) setSshList(result.connections);
      } catch {}
    })();
  }, []);

  const selectTab = (tab) => {
    setDetected(null);
    setStatuses({});
    setPlatformTab(tab);
    try { localStorage.setItem(TAB_KEY, tab); } catch {}
  };

  const saveSsh = async (list) => {
    const result = await window.api.sshSave(list);
    if (result?.ok) setSshList(result.connections);
    else setSshNote(result?.error || t("state.unknownError"));
    return result?.ok;
  };

  const connectSsh = async (connection) => {
    const host = `${connection.user ? connection.user + "@" : ""}${connection.host}:${connection.port}`;
    setSshBusy(connection.id);
    setSshNote(t("tools.connectingNote").replace("{host}", host));
    try {
      const result = await window.api.sshConnect(connection.id);
      if (result && result.ok) {
        showToast(t("tools.connectedNote").replace("{host}", host), "ok");
        setSshNote("");
      } else {
        const message = t("tools.failedNote").replace("{err}", (result && result.error) || t("state.unknownError"));
        setSshNote(message);
        showToast(message, "error", 6000);
      }
      await window.api.listTargets();
    } catch (err) {
      const message = t("tools.failedNote").replace("{err}", String(err.message || err));
      setSshNote(message);
      showToast(message, "error", 6000);
    } finally {
      setSshBusy("");
    }
  };

  const refreshSshStatus = async () => {
    const request = ++statusRequest.current;
    setStatuses((prev) => ({ ...prev, openssh: { busy: true } }));
    try {
      const result = await window.api.componentStatus(
        "openssh", platformTab, platformTab === "wsl" ? wslTarget : undefined);
      if (request === statusRequest.current) setStatuses((prev) => ({ ...prev, openssh: { output: result.output || result.error || "" } }));
    } catch (err) {
      if (request === statusRequest.current) setStatuses((prev) => ({ ...prev, openssh: { output: String(err.message || err) } }));
    }
  };

  const detectComponents = () => {
    const request = ++detectRequest.current;
    const cacheKey = `${platformTab}|${wslTarget}`;
    const cached = detectCache.get(cacheKey);
    if (cached && Date.now() - cached.at < DETECT_CACHE_MS) {
      // 有新鲜缓存直接渲染，后台再探一次；没有缓存才显示"检测中"
      setDetected(cached.components);
    } else {
      setDetected(null);
    }
    setDetectError(false);
    window.api.componentDetect(platformTab, platformTab === "wsl" ? wslTarget : undefined)
      .then((result) => {
        if (request !== detectRequest.current) return;
        if (result && result.ok) {
          const components = result.components || {};
          detectCache.set(cacheKey, { components, at: Date.now() });
          setDetected(components);
        } else setDetectError(true);
      })
      .catch(() => { if (request === detectRequest.current) setDetectError(true); });
  };

  useEffect(() => {
    // 切换平台 Tab 或管理目标发行版时刷新 openssh 状态与组件探测。
    // 未确定可管理的目标前不执行探测，避免回退到另一发行版。
    if (!canManage) {
      setDetected(null);
      setDetectError(Boolean(wslDistros && !wslDistros.some(d => d.manageable)));
      setStatuses({});
      return;
    }
    refreshSshStatus();
    detectComponents();
    return () => { detectRequest.current++; statusRequest.current++; };
  }, [platformTab, wslTarget, wslDistros]);

  useEffect(() => {
    // 清单就绪后校验管理目标：已存偏好仍可用则保留；否则取数据源发行版，
    // 再退而取第一个可管理发行版（docker-desktop 等无 bash 的不可选）
    if (!wslDistros || wslDistros.length === 0) return;
    const manageable = wslDistros.filter((d) => d.manageable);
    if (manageable.length === 0) return;
    if (manageable.some((d) => d.name === wslTarget)) return;
    const next = (manageable.find((d) => d.current) || manageable[0]).name;
    setWslTarget(next);
    try { localStorage.setItem(WSL_TARGET_KEY, next); } catch {}
  }, [wslDistros, wslTarget]);

  useEffect(() => {
    // 安装/升级结束后重探测，按钮文案随之从“安装”切到“更新”
    if (install.result && canManage) detectComponents();
  }, [install.result]);

  useEffect(() => {
    // 首次切到 WSL Tab 时拉取发行版清单（逐发行版进 distro 读 os-release，
    // 冷启动要几秒，按需加载且只拉一次；失败置空列表，探测走数据源回退）。
    // 60s 内切页复用缓存，不再逐发行版重启 wsl 子进程
    if (platformTab !== "wsl") return;
    if (wslDistros) return;
    if (distroCache.value && Date.now() - distroCache.at < DETECT_CACHE_MS) {
      setWslDistros(distroCache.value);
      return;
    }
    window.api.wslDistros()
      .then((result) => {
        const distros = result && result.ok ? result.distros || [] : [];
        distroCache = { value: distros, at: Date.now() };
        setWslDistros(distros);
      })
      .catch(() => setWslDistros([]));
  }, [platformTab, wslDistros]);

  const run = async (actionKey, label) => {
    if (!canManage || busy.has(actionKey)) return;
    if (actionKey.endsWith(":status")) {
      await refreshSshStatus();
      return;
    }
    // 不再清空日志：并发安装时其它组件的输出要保留，按 runKey 分流
    try {
      const result = await window.api.runComponent(
        actionKey, platformTab, windowsSetupScript, platformTab === "wsl" ? wslTarget : undefined);
      setInstallResult({ ok: Boolean(result && result.ok), error: result && result.error });
    } catch (err) {
      setInstallResult({ ok: false, error: String(err.message || err) });
    }
  };

  // Tab 值是 wsl，组件平台清单用 linux（v0.3.0 的映射在 v0.7.11 Tab 改造时丢失）
  const visibleComponents = COMPONENTS.filter((component) =>
    component.platforms.includes(platformTab === "windows" ? "windows" : "linux"));

  // 日志按 runKey 分流：过滤下拉列出出现过日志的组件与仍在运行的组件
  const logKeys = [];
  const logLabels = {};
  for (const entry of log) {
    if (entry.key && !logLabels[entry.key]) {
      logLabels[entry.key] = entry.label;
      logKeys.push(entry.key);
    }
  }
  for (const key of Object.keys(runs)) {
    if (!logLabels[key]) {
      logLabels[key] = runs[key].label;
      logKeys.push(key);
    }
  }
  const logEntries = logFilter === "all" ? log : log.filter((entry) => entry.key === logFilter);
  const showPrefix = logFilter === "all" && logKeys.length > 1;
  const cancelKey = logFilter !== "all" && runs[logFilter] ? logFilter : undefined;

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>{t("nav.tools")}</h1>
          <div className="meta">
            {t("tools.meta").replace("{env}", environment)}
          </div>
        </div>
      </header>

      <div className="tools-tabs" role="tablist">
        {linux ? <button type="button" role="tab" aria-selected="true" className="tools-tab active">Linux</button> : <>
        <button
          type="button"
          role="tab"
          aria-selected={platformTab === "windows"}
          className={`tools-tab${platformTab === "windows" ? " active" : ""}`}
          onClick={() => selectTab("windows")}
        >
          Windows
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={platformTab === "wsl"}
          className={`tools-tab${platformTab === "wsl" ? " active" : ""}`}
          onClick={() => selectTab("wsl")}
        >
          WSL
        </button>
        </>}
        <span className="tools-tabs-spacer" />
        <button
          type="button"
          className={`tools-tab tools-add${showRemote ? " active" : ""}`}
          title={t("tools.remote")}
          aria-label={t("tools.remote")}
          aria-expanded={showRemote}
          onClick={() => setShowRemote((v) => !v)}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
      </div>

      {showRemote && (
        <section className="card tools-remote">
          <h2>{t("tools.remote")}</h2>
          <div className="panel-hint">{t("tools.remoteHint")}</div>
          {sshList.map((c) => (
            <div className="login-row" key={c.id}>
              <div className="login-info">
                <div className="login-name">{c.user ? `${c.user}@` : ""}{c.host}</div>
                <div className="login-method">port {c.port}</div>
              </div>
              <button
                type="button"
                className="login-btn"
                disabled={Boolean(sshBusy)}
                onClick={() => connectSsh(c)}
              >
                {sshBusy === c.id ? t("tools.connecting") : t("tools.connect")}
              </button>
              <button
                type="button"
                className="login-btn"
                style={{ background: "transparent", color: "var(--faint)", borderColor: "var(--border)" }}
                onClick={async () => {
                  await saveSsh(sshList.filter((item) => item.id !== c.id));
                }}
              >
                {t("tools.remove")}
              </button>
            </div>
          ))}
          <div className="membership-inputs" style={{ marginTop: 8, flexWrap: "wrap" }}>
            <input
              className="key-input" style={{ flex: "2", minWidth: 140 }} placeholder={t("tools.hostPh")}
              value={sshForm.host}
              onChange={(e) => setSshForm({ ...sshForm, host: e.target.value })}
            />
            <input
              className="key-input" style={{ flex: "0 0 80px" }} placeholder={t("tools.portPh")}
              value={sshForm.port}
              onChange={(e) => setSshForm({ ...sshForm, port: e.target.value })}
            />
            <input
              className="key-input" style={{ flex: "1", minWidth: 110 }} placeholder={t("tools.userPh")}
              value={sshForm.user}
              onChange={(e) => setSshForm({ ...sshForm, user: e.target.value })}
            />
            <button
              type="button"
              className="login-btn"
              disabled={!sshForm.host.trim()}
              onClick={async () => {
                const saved = await saveSsh([...sshList, {
                  host: sshForm.host.trim(),
                  port: Number(sshForm.port) || 22,
                  user: sshForm.user.trim(),
                }]);
                if (saved) setSshForm({ host: "", port: "22", user: "" });
              }}
            >
              {t("tools.add")}
            </button>
          </div>
          {sshNote ? <div className="settings-note" style={{ marginTop: 6 }}>{sshNote}</div> : null}
        </section>
      )}

      {platformTab === "wsl" && (() => {
        // 发行版可能是十几条：用下拉框代替横排 chip，避免占满首屏。
        // 只列可管理的发行版（无 bash 的发行版不进入选项）。
        const manageable = (wslDistros || []).filter((distro) => distro.manageable);
        if (!manageable.length) return null;
        const value = manageable.some((distro) => distro.name === wslTarget)
          ? wslTarget
          : manageable[0].name;
        return (
          <div className="wsl-distros">
            <label className="wsl-distros-field">
              <span className="wsl-distros-label">{t("tools.wslDistros")}</span>
              <Select
                className="wsl-distro-picker"
                value={value}
                ariaLabel={t("tools.wslDistros")}
                onChange={(next) => {
                  setWslTarget(next);
                  try { localStorage.setItem(WSL_TARGET_KEY, next); } catch {}
                  setDetected(null); // 旧目标的探测结果作废，effect 重探
                }}
                options={manageable.map((distro) => [
                  distro.name,
                  distro.version ? `${distro.name} · ${distro.version}` : distro.name,
                ])}
              />
            </label>
            <span className="wsl-distros-hint">{t("tools.wslTargetHint")}</span>
          </div>
        );
      })()}

      <div className="tools-categories" role="group" aria-label={t("tools.categories")}>
        {["all", ...CATEGORIES].map((key) => (
          <button
            type="button" key={key} className={`tools-category${category === key ? " active" : ""}`}
            aria-pressed={category === key}
            onClick={() => {
              setCategory(key);
              try { localStorage.setItem(CATEGORY_KEY, key); } catch {}
            }}
          >
            {t(`tools.category.${key}`)}
            <span className="tools-category-count">{visibleComponents.filter((c) => key === "all" || c.category === key).length}</span>
          </button>
        ))}
      </div>

      {detectError && (
        <div className="tools-detect-error" role="status">
          <span>{t("tools.detectFailed")}</span>
          <button type="button" className="tool-btn ghost" onClick={() => { if (canManage) detectComponents(); else { distroCache = { value: null, at: 0 }; setWslDistros(null); } }}>{t("tools.retryDetect")}</button>
        </div>
      )}

      {CATEGORIES.filter((key) => category === "all" || category === key).map((key) => (
        <section className="tools-group" key={key}>
          <h2 className="tools-group-title">{t(`tools.category.${key}`)}</h2>
          <div className="tools-grid">
            {visibleComponents.filter((component) => component.category === key).map((component) => (
              <div className="tool-card" key={component.key} data-component={component.key}>
                <div className="tool-head">
                  <span className="tool-name">
                    {component.payloadKey ? <BrandIcon of={component.payloadKey} size={20} /> : null}
                    {component.name}
                  </span>
                  <span className="tool-platform">
                    {platformTab === "windows" ? "Windows" : "Linux"}
                  </span>
                </div>
                <div className="tool-desc">{t(component.descKey)}</div>
                <ComponentVersion
                  component={component}
                  versions={versions}
                  detected={detected}
                  disabled={!canManage || busy.has(component.key)}
                  onUpgrade={(key, label) => run(key, label)}
                />
                {component.key === "openssh" && statuses.openssh && statuses.openssh.output ? (
                  <div className="tool-status">{statuses.openssh.output}</div>
                ) : null}
                <div className="tool-actions">
                  {component.actions.map((action) => {
                    if (action.labelKey) {
                      return (
                        <button
                          type="button"
                          key={action.key}
                          className={`tool-btn${action.ghost ? " ghost" : ""}`}
                          disabled={busy.has(action.key)}
                          onClick={() => run(action.key, t(action.labelKey))}
                        >
                          {busy.has(action.key) ? t("tools.running") : t(action.labelKey)}
                        </button>
                      );
                    }
                    const installed = Boolean(detected && detected[action.detect]);
                    const label = `${t(installed ? "tools.update" : "tools.install")} ${component.name}`;
                    return (
                      <button
                        type="button"
                        key={action.key}
                        className={`tool-btn${action.ghost ? " ghost" : ""}`}
                        disabled={!canManage || busy.has(action.key) || detected === null}
                        onClick={() => run(action.key, label)}
                      >
                        {busy.has(action.key) ? t("tools.running") : detected === null ? t("tools.checking") : t(installed ? "tools.update" : "tools.install")}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </section>
      ))}

      {/* 终端风格安装日志面板：多场安装并发时按组件过滤，行内带组件标签 */}
      <section className="card tools-terminal">
        <div className="term-head">
          <span className="term-dot" />
          <span className="term-title">{t("tools.installLog")}</span>
          <span className={`term-status${result && !result.ok ? " err" : ""}${runCount ? " run" : ""}`}>
            {runCount
              ? `● ${runCount > 1 ? `${runCount} · ` : ""}${running.label}`
              : result
                ? result.ok ? "✓ done" : `✗ failed: ${result.error || "unknown error"}`
                : log.length ? "— finished" : "idle"}
          </span>
          <span className="term-spacer" />
          <Select
            className="term-log-filter"
            value={logFilter}
            ariaLabel={t("tools.installLog")}
            onChange={setLogFilter}
            align="right"
            options={[["all", t("tools.logAll")], ...logKeys.map((key) => [key, logLabels[key] || key])]}
          />
          {runCount > 0 && (
            <button
              type="button"
              className="term-btn"
              onClick={async () => {
                try { await window.api.cancelInstall(cancelKey); } catch {}
              }}
            >
              Cancel
            </button>
          )}
          {runCount === 0 && log.length > 0 && (
            <button type="button" className="term-btn" onClick={clearTerm}>
              Clear
            </button>
          )}
        </div>
        <div className="term-body" ref={logRef}>
          {logEntries.length === 0 && runCount === 0 ? (
            <div className="term-line dim">ready — pick an install action above, logs stream here.</div>
          ) : (
            logEntries.map((entry, i) => {
              const line = entry.line;
              const lowered = line.toLowerCase();
              const cls = /error|fail|失败|err\]/.test(lowered) ? " err"
                : /^result\|/.test(line) || /success|done|已是最新|安装完成/.test(lowered) ? " ok" : "";
              return (
                <div className={`term-line${cls}`} key={i}>
                  {showPrefix && entry.label && !/^\s*\[/.test(entry.line) ? `[${entry.label}] ` : ""}{line}
                </div>
              );
            })
          )}
          {runCount > 0 && <div className="term-line dim">▋</div>}
        </div>
      </section>
    </div>
  );
}
