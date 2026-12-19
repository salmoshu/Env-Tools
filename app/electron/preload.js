const { contextBridge, ipcRenderer } = require("electron");

// 订阅类 API 统一返回取消函数：渲染层 effect cleanup 直接调用即可
// （ipcRenderer.on 本身返回 EventEmitter，不是 off，曾导致切换页面时
// “off is not a function” 把 React 树打崩白屏）。
function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld("api", {
  platform: process.platform,
  // 数据与刷新
  onUsageUpdate: (callback) => {
    const off = subscribe("usage-update", callback);
    ipcRenderer.send("usage-ready");
    return off;
  },
  getUsage: (target) => ipcRenderer.invoke("get-usage", target),
  quotaReset: (target, provider, resetType, accountId) => ipcRenderer.invoke("quota-reset", target, provider, resetType, accountId),
  updateCheck: () => ipcRenderer.invoke("update-check"),
  updateInstall: () => ipcRenderer.invoke("update-install"),
  onUpdateProgress: (callback) => subscribe("update-progress", (payload) => callback(payload)),
  onNavigate: (callback) => subscribe("navigate", callback),
  onAnalyticsInvalidated: (callback) => subscribe("analytics-invalidated", () => callback()),
  onOpenSettings: (callback) => subscribe("open-settings", () => callback()),
  onInstallProgress: (callback) => subscribe("install-progress", (payload) => callback(payload)),
  refresh: () => ipcRenderer.send("refresh"),
  onRefreshComplete: (callback) => subscribe("refresh-complete", callback),
  getAnalytics: (days, agent, target, options) => ipcRenderer.invoke("get-analytics", days, agent, target, options),
  getLiveRate: (agent, target, expanded) => ipcRenderer.invoke("get-live-rate", agent, target, expanded),
  getDiskDrives: () => ipcRenderer.invoke("get-disk-drives"),
  diskInvoke: (command, args) => ipcRenderer.invoke("disk-invoke", command, args),
  diskEvents: (after) => ipcRenderer.invoke("disk-events", after),
  diskReveal: (path) => ipcRenderer.invoke("disk-reveal", path),
  diskOpenUrl: (url) => ipcRenderer.invoke("disk-open-url", url),
  diskOpenAccessSettings: () => ipcRenderer.invoke("disk-open-access-settings"),
  diskOpenInstalledApps: (name) => ipcRenderer.invoke("disk-open-installed-apps", name),
  diskGadgetSet: (enabled, mode) => ipcRenderer.invoke("disk-gadget-set", enabled, mode),
  diskGadgetFit: (width, height) => ipcRenderer.invoke("disk-gadget-fit", width, height),
  diskGadgetOpenMain: () => ipcRenderer.invoke("disk-gadget-open-main"),
  openZcode: (target) => ipcRenderer.invoke("open-zcode", target),
  saveKimiWebCredential: (target, body) => ipcRenderer.invoke("save-kimi-web-credential", target, body),
  openExternal: (url) => ipcRenderer.invoke("open-external", url),
  diskScan: (path, top, depth) => ipcRenderer.invoke("disk-scan", path, top, depth),
  getAnalyticsRolling: (agent, seconds, target, opts) => ipcRenderer.invoke("get-analytics-rolling", agent, seconds, target, opts),
  getQuotaHistoryAccounts: (target) => ipcRenderer.invoke("get-quota-history-accounts", target),
  getQuotaWeekly: (target, provider, account, weekStart, period) => ipcRenderer.invoke("get-quota-weekly", target, provider, account, weekStart, period),
  getBackendStatus: () => ipcRenderer.invoke("get-backend-status"),
  listTargets: () => ipcRenderer.invoke("list-targets"),
  connectTarget: (targetId) => ipcRenderer.invoke("connect-target", targetId),
  sshList: () => ipcRenderer.invoke("ssh-list"),
  sshSave: (list) => ipcRenderer.invoke("ssh-save", list),
  sshConnect: (id) => ipcRenderer.invoke("ssh-connect", id),
  sshDisconnect: (id) => ipcRenderer.invoke("ssh-disconnect", id),
  // 窗口
  minimize: () => ipcRenderer.send("window-minimize"),
  windowMaximizeToggle: () => ipcRenderer.invoke("window-maximize-toggle"),
  isMaximized: () => ipcRenderer.invoke("window-is-maximized"),
  onMaximizedChanged: (callback) => subscribe("window-maximized-changed", (payload) => callback(payload)),
  close: () => ipcRenderer.send("window-close"),
  togglePin: () => ipcRenderer.invoke("toggle-pin"),
  getPinState: () => ipcRenderer.invoke("get-pin-state"),
  onBoardCaptionPress: (callback) => subscribe("board-caption-press", callback),
  fitHeight: (height) => ipcRenderer.send("fit-height", height),
  openUsageBoard: () => ipcRenderer.invoke("open-usage-board"),
  openMainFromBoard: () => ipcRenderer.invoke("board-open-main"),
  openTools: () => ipcRenderer.invoke("open-tools"),
  // 设置
  getSettings: () => ipcRenderer.invoke("get-settings"),
  setSettings: (values) => ipcRenderer.invoke("set-settings", values),
  getApiKeyStatus: () => ipcRenderer.invoke("api-key-status"),
  saveApiKeys: (target, values) => ipcRenderer.invoke("save-api-keys", target, values),
  accountSyncTargets: () => ipcRenderer.invoke("account-sync-targets"),
  getAgentAccounts: (provider) => ipcRenderer.invoke("get-agent-accounts", provider),
  updateAgentAccounts: (target, provider, values) => ipcRenderer.invoke("update-agent-accounts", target, provider, values),
  onAgentAccountsUpdate: (callback) => subscribe("agent-accounts-update", callback),
  getCodexAccounts: () => ipcRenderer.invoke("get-codex-accounts"),
  updateCodexAccounts: (target, values) => ipcRenderer.invoke("update-codex-accounts", target, values),
  onCodexAccountsUpdate: (callback) => subscribe("codex-accounts-update", callback),
  loginAgent: (target, agent, environment, accountId) => ipcRenderer.invoke("login-agent", target, agent, environment, accountId),
  onLoginAgentUpdate: (callback) => subscribe("login-agent-update", callback),
  // 安装 / 升级（看板版本徽章升级与 Tools 组件共用运行器）
  upgrade: (target, targets, environment, windowsSetupScript) => ipcRenderer.invoke("upgrade-agents", target, targets, environment, windowsSetupScript),
  runComponent: (component, environment, windowsSetupScript, distro) =>
    ipcRenderer.invoke("run-component", component, environment, windowsSetupScript, distro),
  cancelInstall: (key) => ipcRenderer.invoke("install-cancel", key),
  componentDetect: (environment, distro) => ipcRenderer.invoke("component-detect", environment, distro),
  componentStatus: (component, environment, distro) =>
    ipcRenderer.invoke("component-status", component, environment, distro),
  wslDistros: () => ipcRenderer.invoke("wsl-distros"),
});
