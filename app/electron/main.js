// Env-Tools 桌面应用主进程：Electron 外壳 + 本地 Rust API 网关编排。
//
// v0.3.0 起整个 Env-Tools 收敛为一个 Electron 应用（React 渲染层，构建产物在
// ../dist）。两个窗口：
//   - 全量窗口 "Env-Tools"（默认）：会话用量分析 + 套餐配额 + Tools 组件管理
//     + 设置页（v0.7.0 起为窗口内侧边栏视图）
//   - 用量看板 "AI Usage Monitor"（小悬浮窗）：紧凑配额，可置顶
// 数据链路（v0.7.0）：渲染层只走 IPC；数据全部由原生后端 env-tools-api
// （Rust + axum，配额/分析/设置全原生）提供，python 引擎已移除。

const { app, BrowserWindow, ipcMain, net, shell, screen, Notification } = require("electron");
const { spawn, execSync, exec } = require("child_process");
const os = require("os");
const path = require("path");
const fs = require("fs");
const { createHash } = require("node:crypto");
const { installTarget, installScope, installConflict } = require("./installTarget.js");
const { openInstalledApps } = require("./installedApps.js");

const REPO_ROOT = path.join(__dirname, "..", "..");
// v0.7.0 起数据引擎全部原生（env-tools-api），python 引擎不再是依赖；
// WSL 启动器以仓库锚点文件路径标记 WSL 内的仓库位置。
const BACKEND_BINARY = path.join(
  REPO_ROOT, "app", "backend-rs", "target", "release", "env-tools-api");
const BACKEND_PORT_DEFAULT = 8747;
// 开发实例用独立后端端口：与已安装应用并存时互不抢后端（killStaleBackend
// 也不会误杀对方）；渲染层经 IPC 动态取端口，对前端透明
const BACKEND_PORT = app.isPackaged ? BACKEND_PORT_DEFAULT : BACKEND_PORT_DEFAULT + 1;
const REFRESH_INTERVAL_MS = 60 * 1000;
// v0.7.30：45→60s——后端四家并发采集后最坏 ~46s（45s 看门狗+组装），
// 余量不足会在代理故障期整体中断 /api/usage，逐家降级失效
const FETCH_TIMEOUT_MS = 60 * 1000;
const SETTINGS_TIMEOUT_MS = 10 * 1000;
const ANALYTICS_TIMEOUT_MS = 180 * 1000;
const WINDOW_TITLE = "AI Usage Monitor";
// 全量窗口标题必须与用量看板不同：WSLg 置顶通过 powershell 按标题匹配窗口，
// 标题相同会把另一个窗口也一起置顶
const DASHBOARD_TITLE = "Env-Tools";
const BOARD_WIDTH = 320;
const BOARD_MIN_HEIGHT = 78; // 38px 标题栏和一行额度
// WSLg 下 Electron 的 alwaysOnTop 不会穿透到 Windows 窗口管理器,
// 需要通过 powershell.exe 调 SetWindowPos 在 Windows 侧置顶
const IS_WSL = Boolean(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP);
const WSL_BACKEND = process.env.AI_USAGE_MONITOR_BACKEND === "wsl";
let WSL_DISTRO = process.env.AI_USAGE_MONITOR_WSL_DISTRO || "";
// WSL 仓库锚点路径（现为 <repo>/app/backend-rs/Cargo.toml）；
// 兼容旧启动器传入的 usage_monitor.py 路径与旧环境变量名。
const WSL_REPO_MARK = process.env.ENV_TOOLS_WSL_REPO_MARK || process.env.AI_USAGE_MONITOR_WSL_SCRIPT || "";
// 开发模式（pnpm dev）：vite dev server 地址由 scripts/dev.mjs 注入，
// 窗口改走热更新；生产/常规启动仍加载 dist/ 静态产物
const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL || "";

if (process.platform === "win32") {
  app.setAppUserModelId("EnvTools");
}

let mainWin = null;
let boardWin = null;
let gadgetWin = null;
let gadgetPositionTimer = null;
let refreshTimer = null;
let usageFetchPromise = null;
// Rust 后端（axum）状态：Electron 只负责拉起与健康探测；后端不可用时
// 请求降级为 ok:false 结构，由渲染层占位卡片呈现，不阻塞界面。
let backendPort = 0;
let backendChild = null;
let backendRestartTimer = null;
// 置顶期间周期性补挂 WS_EX_TOPMOST 的巡检定时器：
// WSLg 的 RAIL 窗口在焦点切换、尺寸变化等场景下可能重建或重排 Z 序，
// 导致之前用 SetWindowPos 设置的置顶样式丢失（表现：切应用后看板被盖住，
// 拖动一下窗口又恢复）。
let pinWatchdog = null;

// --- Rust 后端（env-tools-api） ---------------------------------------------

// WSL_REPO_MARK 形如 <repo>/app/backend-rs/Cargo.toml（或旧版 usage_monitor.py 路径），
// 由它反推 WSL 内的仓库根（后端二进制与安装脚本都按仓库相对路径定位）
function wslRepoRoot() {
  for (const mark of ["/app/backend-rs/Cargo.toml", "/linux/ai-tools/usage-monitor/usage_monitor.py"]) {
    if (WSL_REPO_MARK.includes(mark)) return WSL_REPO_MARK.slice(0, WSL_REPO_MARK.indexOf(mark));
  }
  return "";
}

function wslBackendBinary() {
  const repo = wslRepoRoot();
  return repo ? `${repo}/app/backend-rs/target/release/env-tools-api` : "";
}

function nativeBackendBinary() {
  const suffix = process.platform === "win32" ? ".exe" : "";
  const candidate = `${BACKEND_BINARY}${suffix}`;
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return candidate;
  } catch {
    return "";
  }
}

function backendSpec() {
  if (WSL_BACKEND) {
    if (process.platform !== "win32" || !WSL_DISTRO || !WSL_REPO_MARK) return null;
    const binary = wslBackendBinary();
    if (!binary) return null;
    return {
      command: "wsl.exe",
      args: [
        "-d", WSL_DISTRO, "--exec", binary,
        "--port", String(BACKEND_PORT),
        "--idle-exit-secs", "1800",
      ],
    };
  }
  const binary = nativeBackendBinary();
  if (!binary) return null;
  return {
    command: binary,
    // idle-exit：应用异常退出留下孤儿后端时，30 分钟无请求自动退出自清理
    args: ["--port", String(BACKEND_PORT), "--idle-exit-secs", "1800"],
  };
}

// 根治进程残留第一道防线：启动前把占用本实例后端端口、且确系我们自己的旧
// 后端进程清掉（按 PID 反查进程镜像名，绝不误杀无关进程）。这保证新实例
// 连到的后端一定是本次拉起的新二进制。
function killStaleBackend() {
  if (process.platform !== "win32") return;
  let out = "";
  try {
    out = execSync(`netstat -ano -p tcp | findstr ":${BACKEND_PORT} "`, { encoding: "utf8" });
  } catch {
    return; // 端口无人监听，无需清理
  }
  const pids = new Set();
  for (const line of out.split("\n")) {
    if (!line.includes("LISTENING")) continue;
    const pid = line.trim().split(/\s+/).pop();
    if (pid && /^\d+$/.test(pid) && pid !== "0") pids.add(pid);
  }
  for (const pid of pids) {
    try {
      const info = execSync(`tasklist /FI "PID eq ${pid}" /FO CSV /NH`, { encoding: "utf8" });
      if (info.toLowerCase().includes("env-tools-api")) {
        execSync(`taskkill /PID ${pid} /F`, { stdio: "ignore" });
        console.log(`[backend] killed stale backend (pid ${pid}) on port ${BACKEND_PORT}`);
      }
    } catch {}
  }
}

function startBackend(recovering = false) {
  if (backendChild) return;
  killStaleBackend();
  const spec = backendSpec();
  if (!spec) return;
  try {
    const child = spawn(spec.command, spec.args, {
      // An unread stderr pipe eventually blocks Rust at the next log write.
      stdio: ["ignore", "pipe", app.isPackaged ? "ignore" : "inherit"],
      windowsHide: true,
      env: spec.env,
    });
    backendChild = child;
    let buffer = "";
    const onData = (chunk) => {
      if (backendChild !== child) return;
      buffer += String(chunk);
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        const match = /^LISTENING (\d+)$/.exec(line);
        if (match) {
          backendPort = Number(match[1]);
          console.log(`[backend] env-tools-api listening on 127.0.0.1:${backendPort}`);
          setTimeout(() => restoreDiskGadget(), 0);
          if (recovering) {
            pushUsage().catch(() => {});
            for (const w of liveWindows()) w.webContents.send("analytics-invalidated");
          }
        } else if (line.startsWith("ENVTOOLS_NOTIFICATION ")) {
          try { showDesktopNotification(JSON.parse(line.slice("ENVTOOLS_NOTIFICATION ".length))); } catch {}
        }
      }
    };
    child.stdout.on("data", onData);
    child.once("close", () => {
      if (backendChild !== child) return;
      backendChild = null;
      backendPort = 0;
      backendRestartTimer = setTimeout(() => {
        backendRestartTimer = null;
        startBackend(true);
      }, REFRESH_INTERVAL_MS);
    });
    child.on("error", (err) => {
      console.warn(`[backend] ${err.message}`);
    });
  } catch {
    backendPort = 0;
  }
}

function stopBackend() {
  clearTimeout(backendRestartTimer);
  backendRestartTimer = null;
  const child = backendChild;
  backendChild = null;
  backendPort = 0;
  try { child?.kill(); } catch { /* 已退出 */ }
}

async function backendFetch(pathname, timeoutMs = ANALYTICS_TIMEOUT_MS + 15000, body = null) {
  if (!backendPort) throw new Error("backend not running");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`http://127.0.0.1:${backendPort}${pathname}`, {
      signal: controller.signal,
      ...(body === null ? {} : {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`Request timed out after ${timeoutMs / 1000}s`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// 后端不可用时的统一降级：返回 ok:false 结构，由渲染层占位卡片呈现
async function backendJson(pathname, body = null, timeoutMs = SETTINGS_TIMEOUT_MS) {
  try {
    return await backendFetch(pathname, timeoutMs, body);
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function diskInvoke(command, args = {}) {
  const result = await backendFetch("/api/disk/invoke", 60 * 60 * 1000, { command, args });
  if (!result || !result.ok) throw new Error(result?.error || `disk command failed: ${command}`);
  return result.result;
}

function showDesktopNotification(payload) {
  if (!Notification.isSupported()) return;
  const notification = new Notification({ title: String(payload.title || "Env-Tools"), body: String(payload.body || "") });
  notification.on("click", async () => {
    const window = await focusWindow(() => mainWin, createDashboardWindow);
    if (window) window.webContents.send("navigate", "disk");
  });
  notification.show();
}

// 带超时的 fetch：只负责拿到响应（不解析 body），超时/网络错误一律抛错，
// 由调用方决定降级文案；SSH 隧道/agent 探测与更新检查共用
async function fetchWithTimeout(url, { headers = {}, timeoutMs, method = "GET", body = null } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      headers,
      signal: controller.signal,
      method,
      ...(body == null ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
  } finally {
    clearTimeout(timer);
  }
}

// 更新专用：走 Electron net.fetch（Chromium 网络栈），自动遵循系统代理；
// Node undici 的全局 fetch 不认代理，国内直连 GitHub release 常被限速。
async function fetchViaNet(url, { headers = {}, timeoutMs } = {}) {
  const controller = new AbortController();
  const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    return await net.fetch(url, { headers, signal: controller.signal });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// --- 窗口置顶（WSLg 需要在 Windows 侧补挂样式） ------------------------------

function applyWindowsTopmost(topmost, attemptsLeft = 5, title = WINDOW_TITLE) {
  if (!IS_WSL) return;
  const script = path.join(__dirname, "set-topmost.ps1");
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script,
     "-Title", title, "-Topmost", topmost ? "1" : "0"],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.on("close", () => {
    const matched = /matched:\s*(\d+)/.exec(out);
    const applied = /topmost:\s*(\d+)/.exec(out);
    const ok = Boolean(
      matched && Number(matched[1]) > 0 &&
      applied && Number(applied[1]) === (topmost ? 1 : 0),
    );
    // 窗口刚创建时 Windows 侧可能尚未出现;置顶/取消未生效时稍后重试
    if (!ok && attemptsLeft > 0) {
      setTimeout(() => applyWindowsTopmost(topmost, attemptsLeft - 1, title), 800);
    }
  });
}

function liveWindows() {
  return [mainWin, boardWin].filter((w) => w && !w.isDestroyed());
}

function anyPinned() {
  return liveWindows().some((w) => w.isAlwaysOnTop());
}

function startPinWatchdog() {
  if (!IS_WSL || pinWatchdog) return;
  // 置顶样式丢失无法从 Linux 侧感知，只能周期性补挂；
  // set-topmost.ps1 对已置顶的窗口跳过 SetWindowPos，不会抢焦点。
  pinWatchdog = setInterval(() => {
    for (const w of liveWindows()) {
      if (w.isAlwaysOnTop()) applyWindowsTopmost(true, 1, w.getTitle());
    }
  }, 5000);
}

function stopPinWatchdog() {
  if (pinWatchdog) {
    clearInterval(pinWatchdog);
    pinWatchdog = null;
  }
}

// 单实例:再次启动时聚焦已有窗口而不是开新窗口。
// 开发实例（未打包）跳过单实例锁：与已安装应用并存调试，互不劫持窗口
const gotLock = !app.isPackaged || app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const window = mainWin || boardWin;
    if (window) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    }
  });
}

// --- 数据引擎（env-tools-api）与广播 ------------------------------------------

let lastGoodUsage = null;

async function fetchUsage() {
  const result = await backendJson("/api/usage", null, FETCH_TIMEOUT_MS);
  if (result?.ok && result.data) {
    lastGoodUsage = result.data;
    return result;
  }
  if (!lastGoodUsage) return result;
  // 后端暂时不可用时，保留上次实测配额并标明陈旧，下一轮刷新会替换。
  return {
    ...result,
    data: {
      ...lastGoodUsage,
      accounts: (lastGoodUsage.accounts || []).map((account) => ({ ...account, stale: true })),
    },
  };
}

let lastUsageJson = "";

// 广播按内容去重。新窗口订阅成功时先单独补齐快照，避免它等到下次额度变化。
ipcMain.on("usage-ready", (event) => {
  if (!liveWindows().some((win) => win.webContents === event.sender)) return;
  if (lastUsageJson) event.sender.send("usage-update", JSON.parse(lastUsageJson));
  pushUsage().catch(() => {});
});

async function pushUsage() {
  if (liveWindows().length === 0) return null;
  // 定时刷新、手动刷新和升级后刷新可能同时到达；复用同一
  // 个在途请求，避免重复后端进程互相抢网络导致假超时。
  if (usageFetchPromise) return usageFetchPromise;
  usageFetchPromise = (async () => {
    const result = await fetchUsage();
    // 载荷没变就不广播：此前每 60s 无论是否变化都全量推送，
    // 看板/悬浮球整页重渲染，是周期性卡顿的主要来源
    const serialized = JSON.stringify(result);
    if (serialized !== lastUsageJson) {
      lastUsageJson = serialized;
      for (const w of liveWindows()) w.webContents.send("usage-update", result);
    }
    return result;
  })();
  try {
    return await usageFetchPromise;
  } finally {
    usageFetchPromise = null;
  }
}

// --- 窗口创建 -----------------------------------------------------------------

// 全量窗口（默认）：用量分析 + 套餐配额 + Tools 组件管理（React 内部路由切换）
function createDashboardWindow() {
  mainWin = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 760,
    minHeight: 520,
    useContentSize: true,
    frame: false,
    alwaysOnTop: false,
    resizable: true,
    skipTaskbar: false,
    backgroundColor: "#10131a",
    icon: path.join(__dirname, "assets", process.platform === "win32" ? "logo.ico" : "logo.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  if (DEV_SERVER_URL) {
    mainWin.loadURL(`${DEV_SERVER_URL}#dashboard`);
  } else {
    mainWin.loadFile(path.join(__dirname, "..", "dist", "index.html"), { hash: "dashboard" });
  }
  mainWin.setTitle(DASHBOARD_TITLE);
  mainWin.on("closed", () => (mainWin = null));
  // 最大化状态同步给渲染层（标题栏最大化/还原图标切换）；
  // 双击拖拽区触发的原生最大化同样走这两个事件
  mainWin.on("maximize", () => mainWin && mainWin.webContents.send("window-maximized-changed", true));
  mainWin.on("unmaximize", () => mainWin && mainWin.webContents.send("window-maximized-changed", false));
  mainWin.on("blur", () => {
    if (mainWin && mainWin.isAlwaysOnTop()) applyWindowsTopmost(true, 1, DASHBOARD_TITLE);
  });
}

// 用量看板固定宽度，只按当前可见额度行数和展开菜单自动调整高度。
function createBoardWindow() {
  boardWin = new BrowserWindow({
    width: BOARD_WIDTH,
    height: 160,
    minWidth: BOARD_WIDTH,
    maxWidth: BOARD_WIDTH,
    minHeight: BOARD_MIN_HEIGHT,
    useContentSize: true,
    frame: false,
    alwaysOnTop: false,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: false,
    backgroundColor: "#16181d",
    icon: path.join(__dirname, "assets", process.platform === "win32" ? "logo.ico" : "logo.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  if (DEV_SERVER_URL) {
    boardWin.loadURL(`${DEV_SERVER_URL}#board`);
  } else {
    boardWin.loadFile(path.join(__dirname, "..", "dist", "index.html"), { hash: "board" });
  }
  boardWin.setTitle(WINDOW_TITLE);
  // 标题栏拖动区由 Windows 接管，渲染层收不到 pointerdown。只通知看板清除焦点，保留原生拖动。
  if (process.platform === "win32") {
    const win = boardWin;
    const WM_NCLBUTTONDOWN = 0x00a1;
    const HTCAPTION = 2;
    win.hookWindowMessage(WM_NCLBUTTONDOWN, (hitTest) => {
      if (hitTest.readUInt32LE(0) === HTCAPTION) win.webContents.send("board-caption-press");
    });
  }
  boardWin.on("closed", () => (boardWin = null));
  // 窗口失焦(用户切到其它应用)时立即补挂一次置顶;
  // 已置顶时脚本侧直接跳过,不会把窗口抢回前台
  boardWin.on("blur", () => {
    if (boardWin && boardWin.isAlwaysOnTop()) applyWindowsTopmost(true, 1, WINDOW_TITLE);
  });
  // WSLg 不一定遵守最小高度。
  boardWin.on("resize", () => {
    if (!boardWin) return;
    const [width, height] = boardWin.getContentSize();
    const [, minHeight] = boardWin.getMinimumSize();
    if (height < minHeight) boardWin.setContentSize(width, minHeight);
  });
}

const DISK_GADGET_SIZES = { bar: [470, 44], card: [276, 360] };

function diskGadgetBounds(settings, width, height) {
  const primary = screen.getPrimaryDisplay().workArea;
  let right = Number.isFinite(settings.right) ? settings.right : primary.x + primary.width - 18;
  let y = Number.isFinite(settings.y) ? settings.y : primary.y + 18;
  const visible = screen.getAllDisplays().some(display => {
    const area = display.workArea;
    return right - width >= area.x - 20 && y >= area.y - 20 && right <= area.x + area.width + 20 && y <= area.y + area.height - 30;
  });
  if (!visible) {
    right = primary.x + primary.width - 18;
    y = primary.y + 18;
  }
  return { x: Math.round(right - width), y: Math.round(y), width, height };
}

function saveDiskGadgetPosition() {
  if (!gadgetWin || gadgetWin.isDestroyed()) return;
  clearTimeout(gadgetPositionTimer);
  gadgetPositionTimer = setTimeout(() => {
    if (!gadgetWin || gadgetWin.isDestroyed()) return;
    const bounds = gadgetWin.getContentBounds();
    diskInvoke("gadget_position", { right: bounds.x + bounds.width, y: bounds.y }).catch(() => {});
  }, 250);
}

function resizeDiskGadget(width, height) {
  if (!gadgetWin || gadgetWin.isDestroyed()) return;
  const w = Math.ceil(Math.max(40, Math.min(800, width)));
  const h = Math.ceil(Math.max(40, Math.min(800, height)));
  const before = gadgetWin.getContentBounds();
  gadgetWin.setContentBounds({ x: before.x + before.width - w, y: before.y, width: w, height: h });
}

function createDiskGadgetWindow(settings) {
  if (gadgetWin && !gadgetWin.isDestroyed()) return gadgetWin;
  const [width, height] = DISK_GADGET_SIZES[settings.mode] || DISK_GADGET_SIZES.bar;
  gadgetWin = new BrowserWindow({
    ...diskGadgetBounds(settings, width, height),
    useContentSize: true,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    alwaysOnTop: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  gadgetWin.setAlwaysOnTop(true);
  if (process.platform === "darwin") gadgetWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  if (DEV_SERVER_URL) gadgetWin.loadURL(`${DEV_SERVER_URL}#disk-gadget`);
  else gadgetWin.loadFile(path.join(__dirname, "..", "dist", "index.html"), { hash: "disk-gadget" });
  gadgetWin.once("ready-to-show", () => gadgetWin && !gadgetWin.isDestroyed() && gadgetWin.showInactive());
  gadgetWin.on("move", saveDiskGadgetPosition);
  gadgetWin.on("closed", () => {
    clearTimeout(gadgetPositionTimer);
    gadgetWin = null;
  });
  return gadgetWin;
}

async function restoreDiskGadget() {
  try {
    const settings = await diskInvoke("gadget_get");
    if (settings.enabled) createDiskGadgetWindow(settings);
  } catch {}
}

async function setDiskGadget(enabled, mode) {
  const settings = await diskInvoke("gadget_set", { enabled, mode });
  if (!enabled) {
    if (gadgetWin && !gadgetWin.isDestroyed()) gadgetWin.close();
  } else if (gadgetWin && !gadgetWin.isDestroyed()) {
    const [width, height] = DISK_GADGET_SIZES[mode] || DISK_GADGET_SIZES.bar;
    resizeDiskGadget(width, height);
    gadgetWin.showInactive();
  } else {
    createDiskGadgetWindow(settings);
  }
  return settings;
}

async function focusWindow(getter, creator) {
  const existing = getter();
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return existing;
  }
  creator();
  const created = getter();
  if (!created) return null;
  // 首屏数据由渲染层订阅 usage-update 后的 usage-ready 补推。
  await new Promise((resolve) => {
    if (!created.webContents.isLoading()) {
      resolve();
      return;
    }
    created.webContents.once("did-finish-load", resolve);
    // 加载失败（如 dist 未构建）时 did-finish-load 永不触发，
    // 不放行的话 open-* 系列 IPC 会永远悬挂、发起方窗口卡在加载态
    created.webContents.once("did-fail-load", resolve);
  });
  return created;
}

// --- IPC：窗口与数据 -----------------------------------------------------------

function senderWindow(event) {
  const window = BrowserWindow.fromWebContents(event.sender);
  return window && !window.isDestroyed() ? window : null;
}

ipcMain.on("window-minimize", (event) => {
  const window = senderWindow(event);
  if (window) window.minimize();
});
ipcMain.handle("window-maximize-toggle", (event) => {
  const window = senderWindow(event);
  if (!window || window === boardWin) return false;
  if (window.isMaximized()) {
    window.unmaximize();
    return false;
  }
  window.maximize();
  return true;
});
ipcMain.handle("window-is-maximized", (event) => {
  const window = senderWindow(event);
  return window ? window.isMaximized() : false;
});
ipcMain.on("window-close", (event) => {
  const window = senderWindow(event);
  if (window) window.close();
});
ipcMain.on("refresh", async (event) => {
  // 手动刷新同时失效分析/速率缓存：前端随即重拉的 analytics 是新鲜数据
  try {
    if (backendPort) await backendFetch("/api/cache-clear", 5000, {});
  } catch {}
  for (const w of liveWindows()) w.webContents.send("analytics-invalidated");
  await pushUsage().catch(() => {});
  if (!event.sender.isDestroyed()) event.sender.send("refresh-complete");
});
// 从主窗口打开悬浮用量看板。
ipcMain.handle("open-usage-board", async () => {
  await focusWindow(() => boardWin, createBoardWindow);
});
ipcMain.handle("board-open-main", async (event) => {
  const board = senderWindow(event);
  if (!board || board !== boardWin) return false;
  await focusWindow(() => mainWin, createDashboardWindow);
  if (!board.isDestroyed()) board.close();
  return true;
});
ipcMain.handle("open-tools", async () => {
  const window = await focusWindow(() => mainWin, createDashboardWindow);
  if (window) window.webContents.send("navigate", "tools");
});
// --- 连接目标（v0.4.0 Connection 概念） --------------------------------------
// 以“当前所在系统”为主（local agent），其余目标：WSL 发行版（v0.7.1 起由本机
// 后端经 UNC 直读，无需 agent）、SSH 主机（v0.5.0，自举 agent 后走 HTTP）。
const WSL_AGENT_PORT = 19100;

function findLinuxAgentBinary() {
  // 打包版：resources/app/agent/env-agent-linux（package.mjs 嵌入）
  const packed = path.join(__dirname, "..", "agent", "env-agent-linux");
  if (fs.existsSync(packed)) return packed;
  // 开发版：仓库构建产物
  const dev = path.join(REPO_ROOT, "app", "backend-rs", "target", "release", "env-tools-api");
  return fs.existsSync(dev) ? dev : "";
}

function wslCommand(distro, args, { input = null, timeoutMs = 30000, interactive = false } = {}) {
  // interactive：用 bash -ic 加载 .bashrc（NVM 等自装 CLI 的 PATH 只在交互
  // shell 里生效）；默认 -c 用于系统级命令（wslpath/command -v 等）
  return new Promise((resolve) => {
    const child = spawn("wsl.exe", ["-d", distro, "--exec", "bash", interactive ? "-ic" : "-c", ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ error: "wsl command timed out" });
    }, timeoutMs);
    child.stdin.on("error", () => {});
    if (input != null) child.stdin.end(input);
    else child.stdin.end();
    child.stdout.on("data", (d) => (stdout += String(d)));
    child.on("error", (err) => finish({ error: err.message }));
    child.on("close", (code) => finish({ code, stdout: stdout.trim() }));
  });
}

// 本机操作系统的展示名（Win11 探测：build >= 22000）
function currentOsLabel() {
  if (process.platform === "win32") {
    const build = Number((os.release().split(".")[2] || "0"));
    return build >= 22000 ? "Windows 11" : "Windows 10";
  }
  if (process.platform === "darwin") return "macOS";
  return "Linux";
}

// --- SSH 远端目标（v0.5.0） ---------------------------------------------------
// 连接定义持久化在 userData/connections.json；自举 = scp agent 二进制 +
// ssh 启动（随机 token），日常经本地端口转发访问远端 agent。Tools 安装/升级
// 动作仍限 local/WSL 目标（脚本材料在仓库侧）。
let sshConnections = [];
let sshSeq = 1;
const sshSessions = new Map(); // host → { localPort, token, tunnelChild }

function connectionsFile() {
  return path.join(app.getPath("userData"), "connections.json");
}

function loadConnections() {
  try {
    const parsed = JSON.parse(fs.readFileSync(connectionsFile(), "utf8"));
    if (Array.isArray(parsed)) sshConnections = parsed.filter((c) => c && c.host);
  } catch {}
}

function saveConnections() {
  try {
    fs.mkdirSync(path.dirname(connectionsFile()), { recursive: true });
    fs.writeFileSync(connectionsFile(), JSON.stringify(sshConnections, null, 2));
  } catch {}
}

function sshArgs(connection, remoteCommand) {
  const args = [
    "-p", String(connection.port || 22),
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=10",
  ];
  if (connection.user) args.push("-l", connection.user);
  args.push(connection.host);
  if (remoteCommand) args.push(remoteCommand);
  return args;
}

function runSsh(connection, remoteCommand, timeoutMs = 45000) {
  return new Promise((resolve) => {
    const child = spawn("ssh", sshArgs(connection, remoteCommand), {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ error: "ssh command timed out" });
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += String(d)));
    child.stderr.on("data", (d) => (stdout += String(d)));
    child.on("error", (err) => finish({ error: err.message }));
    child.on("close", (code) => finish({ code, stdout: stdout.trim() }));
  });
}

function sshAgentPath() {
  const packed = path.join(__dirname, "..", "agent", "env-agent-linux");
  if (fs.existsSync(packed)) return packed;
  return findLinuxAgentBinary();
}

async function ensureSshAgent(connection) {
  const existing = sshSessions.get(connection.host);
  if (existing) {
    try {
      const res = await fetchWithTimeout(`http://127.0.0.1:${existing.localPort}/api/health`, {
        headers: { "x-env-token": existing.token },
        timeoutMs: 3000,
      });
      if (res.ok) return { ok: true, ...existing };
    } catch {}
  }
  const binary = sshAgentPath();
  if (!binary) return { ok: false, error: "linux agent binary not found in this package" };
  const remoteDir = "~/.local/share/env-tools";
  const token = require("node:crypto").randomBytes(16).toString("hex");

  // stage 1：建立远端目录并上传 agent（scp 参数数组，不拼 shell）
  const mkdir = await runSsh(connection, `mkdir -p ${remoteDir}`);
  if (mkdir.error) return { ok: false, error: `ssh failed: ${mkdir.error}` };
  const scp = await new Promise((resolve) => {
    // scp 没有 -l 选项，用户名并入 host（user@host:path）
    const hostSpec = `${connection.user ? connection.user + "@" : ""}${connection.host}`;
    const args = ["-P", String(connection.port || 22)];
    args.push(binary, `${hostSpec}:${remoteDir}/env-agent`);
    const child = spawn("scp", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let err = "";
    child.stderr.on("data", (d) => (err += String(d)));
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve({ error: "scp timed out" }); }, 180000);
    child.on("error", (e) => { clearTimeout(timer); resolve({ error: e.message }); });
    child.on("close", (code) => { clearTimeout(timer); resolve(code === 0 ? { ok: true } : { error: `scp exit ${code}: ${err.trim().slice(-200)}` }); });
  });
  if (scp.error) return { ok: false, error: scp.error };

  // stage 2：随机 token 启动（SSH 场景非 loopback-only，必须鉴权）
  const start = await runSsh(
    connection,
    `chmod +x ${remoteDir}/env-agent && pkill -f 'env-agent --port ${WSL_AGENT_PORT}' 2>/dev/null; ` +
    `nohup ${remoteDir}/env-agent --port ${WSL_AGENT_PORT} --token ${token} >${remoteDir}/agent.log 2>&1 & disown; sleep 1; echo started`,
  );
  if (start.error) return { ok: false, error: `agent start failed: ${start.error}` };

  // stage 3：本地端口转发隧道
  let localPort = 19150 + (sshSeq++ % 40);
  const tunnelChild = spawn("ssh", [
    "-p", String(connection.port || 22),
    "-o", "BatchMode=yes",
    "-o", "ExitOnForwardFailure=yes",
    "-N",
    "-L", `${localPort}:127.0.0.1:${WSL_AGENT_PORT}`,
    ...(connection.user ? ["-l", connection.user] : []),
    connection.host,
  ], { stdio: ["ignore", "ignore", "ignore"], windowsHide: true, detached: process.platform !== "win32" });
  for (let attempt = 0; attempt < 8; attempt++) {
    await new Promise((r) => setTimeout(r, 1200));
    try {
      const res = await fetchWithTimeout(`http://127.0.0.1:${localPort}/api/health`, {
        headers: { "x-env-token": token },
        timeoutMs: 3000,
      });
      if (res.ok) {
        sshSessions.set(connection.host, { localPort, token, tunnelChild });
        return { ok: true, localPort, token };
      }
    } catch {}
  }
  try { tunnelChild.kill(); } catch {}
  return { ok: false, error: "tunnel or remote agent did not become healthy (check ssh access & ~/.local/share/env-tools/agent.log)" };
}

ipcMain.handle("ssh-list", () => ({ ok: true, connections: sshConnections }));
ipcMain.handle("ssh-save", (_event, list) => {
  if (!Array.isArray(list)) return { ok: false, error: "invalid list" };
  sshConnections = list
    .filter((c) => c && typeof c.host === "string" && c.host.trim())
    .map((c, index) => ({
      id: `ssh:${c.host}`,
      host: c.host.trim(),
      port: Number(c.port) || 22,
      user: (c.user || "").trim(),
    }));
  saveConnections();
  return { ok: true, connections: sshConnections };
});
ipcMain.handle("ssh-connect", async (_event, host) => {
  const connection = sshConnections.find((c) => c.host === host);
  if (!connection) return { ok: false, error: `unknown ssh host: ${host}` };
  return ensureSshAgent(connection);
});
ipcMain.handle("ssh-disconnect", (_event, host) => {
  const session = sshSessions.get(host);
  if (session) {
    try { session.tunnelChild.kill(); } catch {}
    sshSessions.delete(host);
  }
  return { ok: true };
});

ipcMain.handle("list-targets", async () => {
  // v0.7.1：汇总目标置顶且为默认；本机目标带操作系统名（Win11 探测）；
  // WSL 目标改走后端 UNC 直读，无需 linux agent。
  const targets = [
    { id: "aggregate", label: "All sources (merged)", kind: "aggregate", ready: Boolean(backendPort) },
    { id: "local", label: currentOsLabel(), kind: "local", os: currentOsLabel(), ready: Boolean(backendPort) },
  ];
  if (process.platform === "win32" || IS_WSL) {
    try {
      const raw = await new Promise((resolve) => {
        const child = spawn("wsl.exe", ["--list", "--quiet"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
        let out = "";
        child.stdout.on("data", (d) => (out += String(d)));
        child.on("error", () => resolve(""));
        child.on("close", () => resolve(out));
        setTimeout(() => resolve(out), 8000);
      });
      const distros = raw
        .replace(/\0/g, "")
        .split("\n")
        .map((line) => line.trim())
        // Docker's internal WSL distros aren't agent data sources.
        .filter((name) => name && !/^docker-desktop(?:-data)?$/i.test(name));
      for (const distro of distros) {
        targets.push({
          id: `wsl:${distro}`,
          label: `WSL · ${distro}`,
          kind: "wsl",
          distro,
          ready: true,
        });
      }
    } catch {}
  }
  for (const connection of sshConnections) {
    const session = sshSessions.get(connection.host);
    targets.push({
      id: `ssh:${connection.host}`,
      label: `SSH · ${connection.user ? connection.user + "@" : ""}${connection.host}`,
      kind: "ssh",
      host: connection.host,
      ready: Boolean(session),
    });
  }
  return { ok: true, targets };
});
ipcMain.handle("connect-target", async (_event, targetId) => {
  if (targetId === "local" || targetId === "aggregate") return { ok: true };
  // WSL 目标 v0.7.1 起走后端 UNC 直读，无需 agent 自举
  if (targetId.startsWith("wsl:")) return { ok: true };
  if (targetId.startsWith("ssh:")) {
    const host = targetId.slice(4);
    const result = await ensureSshAgent(sshConnections.find((c) => c.host === host) || { host });
    if (result.ok) return { ok: true, localPort: result.localPort, token: result.token };
    return result;
  }
  return { ok: false, error: `unknown target: ${targetId}` };
});
// 按目标解析 agent 访问点（本机后端 / SSH 隧道）。WSL 目标不再走 agent，
// 分析经本机后端的 UNC 扫描、配额按应用运行侧读取（见 get-usage/get-analytics）。
async function resolveTargetAgent(targetId) {
  if (!targetId || targetId === "local" || targetId === "aggregate") {
    if (!backendPort) return null;
    return { base: `http://127.0.0.1:${backendPort}`, headers: {} };
  }
  if (targetId.startsWith("ssh:")) {
    const session = sshSessions.get(targetId.slice(4));
    if (!session) return null;
    return {
      base: `http://127.0.0.1:${session.localPort}`,
      headers: { "x-env-token": session.token },
    };
  }
  return null;
}

ipcMain.handle("get-usage", async (_event, targetId) => {
  // v0.7.1：配额一律用应用运行侧的本机后端读取（不跨 WSL 取配额）；
  // 仅 SSH 目标继续路由到远端 agent。
  if (targetId && targetId.startsWith("ssh:")) {
    const agent = await resolveTargetAgent(targetId);
    if (agent) {
      try {
        const res = await fetchWithTimeout(`${agent.base}/api/usage`, {
          headers: agent.headers,
          timeoutMs: 55000,
        });
        if (res.ok) return await res.json();
      } catch {}
    }
    return { error: `target ${targetId} agent is unreachable — connect it in Tools first` };
  }
  return await fetchUsage();
});

// 套餐配额重置：GLM 用 5h/7d 重置卡，Codex 消耗速率限制重置额度。
// 同步刷新语义：后端重置成功时已失效配额缓存，这里先等任何在途的配额
// 拉取收尾（它可能还拿着重置前的旧数据），再 await 一次全新广播——IPC
// 返回时所有窗口的卡片已是重置后的数值，前端结果提示即所见即所得
ipcMain.handle("quota-reset", async (_event, provider, resetType, accountId) => {
  const path = provider === "glm"
    ? "/api/quota/reset/glm"
    : provider === "codex"
      ? "/api/quota/reset/codex"
      : null;
  if (!path) return { ok: false, error: `unknown provider: ${provider}` };
  const body = provider === "glm"
    ? { reset_type: resetType, account_id: accountId || "default" }
    : { account_id: accountId || "default" };
  const result = await backendJson(path, body, FETCH_TIMEOUT_MS);
  if (result && result.ok) {
    if (usageFetchPromise) {
      try { await usageFetchPromise; } catch {}
    }
    try { await pushUsage(); } catch {}
  }
  return result;
});

// Jharu 磁盘命令桥：渲染层保持 invoke/listen 语义，Electron 只承担原生窗口操作。
ipcMain.handle("disk-invoke", async (_event, command, args) => diskInvoke(command, args || {}));
ipcMain.handle("disk-events", async (_event, after) => backendFetch(`/api/disk/events?after=${encodeURIComponent(after || 0)}`, 15000));
ipcMain.handle("disk-reveal", async (_event, target) => {
  const value = String(target || "");
  if (!value || !fs.existsSync(value)) throw new Error(`path does not exist: ${value}`);
  shell.showItemInFolder(value);
});
ipcMain.handle("disk-open-url", async (_event, raw) => {
  const url = new URL(String(raw || ""));
  if (!["https:", "http:"].includes(url.protocol)) throw new Error("only HTTP(S) URLs can be opened");
  await shell.openExternal(url.toString());
});
ipcMain.handle("disk-open-access-settings", async () => {
  if (process.platform === "darwin") {
    await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles");
  }
});
ipcMain.handle("disk-open-installed-apps", async (_event, name) => {
  if (process.platform === "win32") return openInstalledApps(name, shell);
  return false;
});
ipcMain.handle("disk-gadget-set", async (_event, enabled, mode) => setDiskGadget(Boolean(enabled), mode === "card" ? "card" : "bar"));
ipcMain.handle("disk-gadget-fit", async (event, width, height) => {
  if (senderWindow(event) !== gadgetWin) return;
  resizeDiskGadget(Number(width), Number(height));
});
ipcMain.handle("disk-gadget-open-main", async () => {
  const window = await focusWindow(() => mainWin, createDashboardWindow);
  if (window) window.webContents.send("navigate", "disk");
});

// 额度估算：provider 近 N 秒 token 总量（本地/汇总目标；远端目标不支持）
ipcMain.handle("get-disk-drives", async () => {
  try { return await backendFetch("/api/disk/drives"); }
  catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle("open-zcode", () => require("./zcodeLauncher").openZcode());
// Kimi 网页授权：refresh_token 交后端验证并落盘（Windows 侧凭证优先于 WSL 回退）
ipcMain.handle("save-kimi-web-credential", async (_e, body) =>
  backendFetch("/api/kimi/web-credential", 30000, body || {}).catch((err) => ({
    ok: false,
    error: err.message,
  })));
// 外链只放行 kimi.com 域，避免把任意 URL 交给系统浏览器
ipcMain.handle("open-external", async (_e, url) => {
  const target = String(url || "");
  if (!/^https:\/\/([a-z0-9-]+\.)*kimi\.com(\/|$)/i.test(target)) {
    return { ok: false, error: "blocked external url" };
  }
  await shell.openExternal(target);
  return { ok: true };
});
ipcMain.handle("disk-scan", async (_e, path, top, depth) => {
  const q = `?path=${encodeURIComponent(path)}&top=${encodeURIComponent(top || 30)}&depth=${encodeURIComponent(depth || 2)}`;
  try { return await backendFetch(`/api/disk/scan${q}`); }
  catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle("get-analytics-rolling", async (_event, agent, seconds, targetId, opts) => {
  const aggregate = targetId === "aggregate";
  const target = targetId || "local";
  const extra = opts || {};
  let query = `?agent=${encodeURIComponent(agent || "kimi")}&seconds=${encodeURIComponent(seconds ?? 3600)}` +
    `${aggregate ? "&aggregate=1" : ""}&scope=${encodeURIComponent(target)}`;
  if (extra.at) query += `&at=${encodeURIComponent(extra.at)}`;
  if (extra.window) query += `&window=${encodeURIComponent(extra.window)}`;
  if (extra.account) query += `&account_id=${encodeURIComponent(extra.account)}`;
  if (extra.history) query += "&history=1";
  if (Number.isFinite(extra.pct)) query += `&pct=${encodeURIComponent(extra.pct)}`;
  if (Number.isFinite(extra.share)) query += `&share=${encodeURIComponent(extra.share)}`;
  if (extra.plan) query += `&plan=${encodeURIComponent(extra.plan)}`;
  if (target.startsWith("wsl:")) query += `&wsl_distro=${encodeURIComponent(target.slice(4))}`;
  const remoteRolling = async (host) => {
    const session = sshSessions.get(host);
    if (!session) throw new Error(`SSH target ${host} is not connected`);
    const res = await fetchWithTimeout(`http://127.0.0.1:${session.localPort}/api/analytics/rolling${query}`, {
      headers: { "x-env-token": session.token },
      timeoutMs: ANALYTICS_TIMEOUT_MS,
    });
    if (!res.ok) throw new Error(`Rolling engine returned ${res.status}`);
    const result = await res.json();
    if (!result || !result.ok) throw new Error((result && result.error) || "Rolling engine unavailable");
    return result;
  };
  const recordAssessment = async (result, host = null) => {
    if (!result || !result.ok || !Number.isFinite(extra.pct) || !extra.window) return result;
    const complete = result.coverageComplete !== false && !(result.failedSources > 0);
    const payload = {
      provider: agent,
      account: extra.account || "default",
      window: Number(extra.window),
      scope: target,
      cohort: result.coverageKey || "",
      plan: extra.plan || "",
      at: Number(extra.at || result.at),
      elapsed: Number(seconds),
      pct: Number(extra.pct),
      share: extra.share,
      tokens: Number(result.tokens || 0),
      complete,
    };
    try {
      const assessment = host
        ? await (await fetchWithTimeout(`http://127.0.0.1:${sshSessions.get(host).localPort}/api/quota/history/record`, {
          method: "POST", headers: { "x-env-token": sshSessions.get(host).token, "Content-Type": "application/json" },
          body: JSON.stringify(payload), timeoutMs: SETTINGS_TIMEOUT_MS,
        })).json()
        : await backendFetch("/api/quota/history/record", SETTINGS_TIMEOUT_MS, payload);
      return assessment && assessment.ok !== false && Array.isArray(assessment.history)
        ? { ...result, ...assessment, coverageComplete: complete }
        : { ...result, coverageComplete: complete };
    } catch {
      return { ...result, coverageComplete: complete };
    }
  };
  try {
    if (target.startsWith("ssh:")) {
      const host = target.slice(4);
      const result = await remoteRolling(host);
      const assessed = await recordAssessment({ ...result, sourceCount: 1, failedSources: 0 }, host);
      return { ...assessed, sourceCount: 1, failedSources: 0 };
    }
    const local = await backendFetch(`/api/analytics/rolling${query}`);
    if (!local || !local.ok) return local;
    if (!aggregate || sshSessions.size === 0) return recordAssessment(local);
    const hosts = [...sshSessions.keys()].sort();
    const remote = await Promise.all(hosts.map(async (host) => {
      try { return await remoteRolling(host); } catch { return null; }
    }));
    const available = remote.filter(Boolean);
    const failedSources = Number(local.failedSources || 0) + remote.length - available.length;
    const combined = {
      ...local,
      history: null,
      estimate: null,
      usable: false,
      externalActivity: false,
      coverageKey: createHash("sha256").update(JSON.stringify([local.coverageKey || "", hosts])).digest("hex"),
      tokens: Number(local.tokens || 0) + available.reduce((sum, result) => sum + Number(result.tokens || 0), 0),
      sourceCount: Number(local.sourceCount || 1) + available.length,
      failedSources,
      coverageComplete: local.coverageComplete !== false && available.every(result => result.coverageComplete !== false),
    };
    return recordAssessment(combined);
  } catch (err) {
    return { ok: false, error: `Rolling engine unavailable: ${err.message}` };
  }
});

function analyticsParams(options, keys = ["range", "from", "to"]) {
  const params = new URLSearchParams();
  for (const key of keys) {
    if (options?.[key] != null) params.set(key, options[key]);
  }
  return params;
}

ipcMain.handle("get-quota-weekly", async (_event, targetId, provider, accountId, weekStart, period) => {
  const target = targetId || "local";
  const query = new URLSearchParams({ agent: provider, account_id: accountId, scope: target, week_start: weekStart, ...Object.fromEntries(analyticsParams(period)) });
  const endpoint = `/api/quota/history/weekly?${query}`;
  try {
    if (target.startsWith("ssh:")) {
      const remote = await resolveTargetAgent(target);
      if (!remote) return { ok: false };
      const response = await fetchWithTimeout(`${remote.base}${endpoint}`, {
        headers: remote.headers, timeoutMs: SETTINGS_TIMEOUT_MS,
      });
      if (!response.ok) return { ok: false, unsupported: response.status === 404 };
      return await response.json();
    }
    return await backendFetch(endpoint, SETTINGS_TIMEOUT_MS);
  } catch {
    return { ok: false };
  }
});

ipcMain.handle("get-live-rate", async (_event, agent, targetId, expanded) => {
  const target = targetId || "local";
  let query = `?agent=${encodeURIComponent(agent || "all")}&active=${expanded ? "1" : "0"}`;
  if (target === "aggregate") query += "&aggregate=1";
  if (target.startsWith("wsl:")) query += `&wsl_distro=${encodeURIComponent(target.slice(4))}`;
  try {
    if (target.startsWith("ssh:")) {
      const remote = await resolveTargetAgent(target);
      if (!remote) return { ok: false };
      const response = await fetchWithTimeout(`${remote.base}/api/analytics/rate${query}`, {
        headers: remote.headers, timeoutMs: 30000,
      });
      if (!response.ok) return { ok: false, unsupported: response.status === 404 };
      return await response.json();
    }
    return await backendFetch(`/api/analytics/rate${query}`, 30000);
  } catch {
    return { ok: false };
  }
});

ipcMain.handle("get-analytics", async (_event, days, agent, targetId, options) => {
  const aggregate = targetId === "aggregate";
  const params = analyticsParams(options, ["range", "from", "to", "page", "sort", "order", "group", "speed"]);
  params.set("days", days || 30);
  params.set("agent", agent || "all");
  if (aggregate) params.set("aggregate", "1");
  const query = `?${params}`;
  if (aggregate) {
    // 汇总目标：本机后端一次扫描本机 + WSL 家目录（会话跨源合并）
    try {
      return await backendFetch(`/api/analytics${query}`);
    } catch (err) {
      return { ok: false, error: `Analytics engine unavailable: ${err.message}` };
    }
  }
  // SSH 目标：经本地端口转发访问远端 agent（请求带自举时的随机 token）
  if (targetId && targetId.startsWith("ssh:")) {
    const host = targetId.slice(4);
    const session = sshSessions.get(host);
    if (!session) return { ok: false, error: `SSH target ${host} is not connected — connect it in Tools first` };
    try {
      const res = await fetchWithTimeout(`http://127.0.0.1:${session.localPort}/api/analytics${query}`, {
        headers: { "x-env-token": session.token },
        timeoutMs: ANALYTICS_TIMEOUT_MS,
      });
      if (res.ok) return await res.json();
    } catch {}
    return { ok: false, error: `SSH agent for ${host} is unreachable (tunnel may have dropped)` };
  }
  // WSL 目标（v0.7.1）：本机后端经 UNC 直读该发行版家目录，无 agent 依赖
  if (targetId && targetId.startsWith("wsl:")) {
    const distro = targetId.slice(4);
    try {
      return await backendFetch(`/api/analytics${query}&wsl_distro=${encodeURIComponent(distro)}`);
    } catch (err) {
      return { ok: false, error: `Analytics engine unavailable: ${err.message}` };
    }
  }
  try {
    return await backendFetch(`/api/analytics${query}`);
  } catch (err) {
    return { ok: false, error: `Analytics engine unavailable: ${err.message}` };
  }
});
ipcMain.handle("get-backend-status", async () => {
  const info = { running: Boolean(backendPort), port: backendPort, engine: "env-tools-api (not running)" };
  if (backendPort) {
    try {
      const status = await backendFetch("/api/backend-status", 20000);
      return { ...info, running: true, engine: status.engine || "env-tools-api", detail: status };
    } catch (err) {
      return { ...info, engine: `env-tools-api unreachable: ${err.message}` };
    }
  }
  return info;
});
ipcMain.handle("api-key-status", () => backendJson("/api/api-keys"));

const AGENT_ACCOUNT_PROVIDERS = new Set(["kimi", "codex", "glm", "deepseek"]);
function agentAccountsPath(provider) {
  return AGENT_ACCOUNT_PROVIDERS.has(provider)
    ? `/api/accounts?provider=${encodeURIComponent(provider)}`
    : "";
}
function broadcastAgentAccounts(provider, payload) {
  const eventPayload = { ...payload, provider };
  for (const window of liveWindows()) window.webContents.send("agent-accounts-update", eventPayload);
}
function broadcastLoginAgent(payload) {
  for (const window of liveWindows()) window.webContents.send("login-agent-update", payload);
}
const ACCOUNT_REGISTRY_FILES = {
  kimi: "kimi-accounts.json",
  codex: "codex-accounts.json",
  glm: "glm-accounts.json",
  deepseek: "deepseek-accounts.json",
};
function syncWindowsHostActiveAccount(provider, id) {
  const filename = ACCOUNT_REGISTRY_FILES[provider];
  if (!filename) return { ok: false, scope: "Windows host", error: `unknown provider: ${provider}` };
  const dir = path.join(os.homedir(), ".config", "ai-usage-monitor");
  const file = path.join(dir, filename);
  let config = {};
  try {
    if (fs.existsSync(file)) config = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return { ok: false, scope: "Windows host", error: `cannot read account registry: ${error.message}` };
  }
  const accounts = Array.isArray(config.accounts) ? config.accounts : [];
  const exists = id === "default"
    ? config.default_removed !== true
    : accounts.some((account) => account && account.id === id);
  if (!exists) return { ok: false, scope: "Windows host", error: `account ${id} is not registered on Windows host` };
  try {
    fs.mkdirSync(dir, { recursive: true });
    config.active = id;
    fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    return { ok: true, scope: "Windows host" };
  } catch (error) {
    return { ok: false, scope: "Windows host", error: `cannot write account registry: ${error.message}` };
  }
}
// codex 凭证随账号切换同步到 Windows 宿主（WSL 后端模式的对称路径）：
// 注册表 active 只改"选了谁"，default/命名账号的 auth.json 两侧独立，
// 不同步则宿主侧仍是旧登录。经 wsl.exe cat 读取，避免枚举 WSL 用户目录。
function syncCodexCredentialsFromWsl(id) {
  const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,64}$/;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    return Promise.resolve({ ok: false, scope: "Windows host credentials", error: `invalid account id: ${id}` });
  }
  if (!WSL_DISTRO) {
    return Promise.resolve({ ok: false, scope: "Windows host credentials", error: "no WSL distro configured" });
  }
  const rel = id === "default"
    ? ".codex/auth.json"
    : `.config/ai-usage-monitor/codex-accounts/${id}/auth.json`;
  return new Promise((resolve) => {
    exec(`wsl.exe -d ${WSL_DISTRO} --exec bash -c "cat \"$HOME/${rel}\""`,
      { timeout: 15000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout || stdout.length < 2) {
          resolve({ ok: false, scope: "Windows host credentials", error: `cannot read WSL ${rel}` });
          return;
        }
        // 除对应 profile 外，也物化到宿主 ~/.codex/auth.json（Zed 的
        // codex-acp 直连内置 codex，只读默认 CODEX_HOME）；物化前首次
        // 备份本机 default 登录到 codex-accounts/_default-original/
        const targets = id === "default" ? [rel] : [rel, ".codex/auth.json"];
        try {
          const dotCodex = path.join(os.homedir(), ".codex", "auth.json");
          const backup = path.join(os.homedir(), ".config", "ai-usage-monitor",
            "codex-accounts", "_default-original", "auth.json");
          if (id !== "default" && fs.existsSync(dotCodex) && !fs.existsSync(backup)) {
            fs.mkdirSync(path.dirname(backup), { recursive: true });
            fs.writeFileSync(backup, fs.readFileSync(dotCodex, "utf8"), "utf8");
          }
          for (const target of targets) {
            const dst = path.join(os.homedir(), target);
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.writeFileSync(dst, stdout, "utf8");
          }
          resolve({ ok: true, scope: "Windows host credentials" });
        } catch (error) {
          resolve({ ok: false, scope: "Windows host credentials", error: String(error.message || error) });
        }
      });
  });
}

async function refreshAgentAccounts(provider) {
  const result = await backendJson(agentAccountsPath(provider));
  if (result && result.ok) broadcastAgentAccounts(provider, result);
  return result;
}

ipcMain.handle("get-agent-accounts", (_event, provider) => {
  const pathname = agentAccountsPath(provider);
  return pathname ? backendJson(pathname) : { ok: false, error: `unknown provider: ${provider}` };
});
ipcMain.handle("update-agent-accounts", async (_event, provider, values) => {
  const pathname = agentAccountsPath(provider);
  if (!pathname) return { ok: false, error: `unknown provider: ${provider}` };
  const result = await backendJson(pathname, values || {},
    values?.action === "set-active" ? FETCH_TIMEOUT_MS : SETTINGS_TIMEOUT_MS);
  if (result && result.ok) {
    if (WSL_BACKEND && (values || {}).action === "set-active" && result.account_sync) {
      const host = await syncWindowsHostActiveAccount(provider, values.id || "default");
      const sync = result.account_sync;
      const extraScopes = [host];
      if (host.ok && provider === "codex") {
        extraScopes.push(await syncCodexCredentialsFromWsl(values.id || "default"));
      }
      sync.requested = Number(sync.requested || 0) + extraScopes.length;
      for (const scope of extraScopes) {
        if (scope.ok) sync.succeeded = [...(sync.succeeded || []), scope.scope];
        else sync.failed = [...(sync.failed || []), { scope: scope.scope, error: scope.error }];
      }
      result.account_sync = sync;
    }
    broadcastAgentAccounts(provider, result);
    if ((values || {}).action !== "set-active") await pushUsage();
  }
  return result;
});
ipcMain.handle("get-codex-accounts", () => backendJson("/api/codex-accounts"));
ipcMain.handle("update-codex-accounts", async (_event, values) => {
  const result = await backendJson("/api/codex-accounts", values || {});
  if (result && result.ok) {
    for (const window of liveWindows()) window.webContents.send("codex-accounts-update", result);
    if ((values || {}).action !== "set-active") await pushUsage();
  }
  return result;
});
// 设置页：读取/保存后端设置（数据源环境等）；保存成功后立即刷新看板
ipcMain.handle("get-settings", () => backendJson("/api/settings"));
ipcMain.handle("set-settings", async (_event, values) => {
  const result = await backendJson("/api/settings", values || {});
  if (result && result.ok) {
    const settings = result.settings || {};
    if (WSL_BACKEND && settings.environment === "wsl" && typeof settings.wsl_distro === "string") {
      WSL_DISTRO = settings.wsl_distro;
    }
    await pushUsage();
  }
  return result;
});
ipcMain.handle("save-api-keys", async (_event, values) => {
  const scopedProvider = values && values.provider;
  const scoped = scopedProvider !== undefined || (values && values.api_key !== undefined);
  let result;
  if (scoped) {
    if (!["deepseek", "glm"].includes(scopedProvider)) {
      return { ok: false, error: `unknown API key provider: ${scopedProvider}` };
    }
    const apiKey = typeof values.api_key === "string" ? values.api_key.trim() : "";
    if (!apiKey) return { ok: false, error: "Enter an API key" };
    const accountId = typeof values.account_id === "string" && values.account_id
      ? values.account_id
      : "default";
    result = await backendJson("/api/api-keys", {
      provider: scopedProvider,
      account_id: accountId,
      api_key: apiKey,
    });
  } else {
    const keys = {};
    for (const provider of ["deepseek", "glm"]) {
      const value = values && values[provider];
      if (typeof value === "string" && value.trim()) keys[provider] = value.trim();
    }
    if (Object.keys(keys).length === 0) {
      return { ok: false, error: "Enter at least one API key" };
    }
    result = await backendJson("/api/api-keys", keys);
  }
  if (result && result.ok) {
    if (scoped) await refreshAgentAccounts(scopedProvider);
    await pushUsage();
  }
  return result;
});

const LOGIN_AGENTS = {
  kimi: "kimi",
  codex: "codex",
};
const PROFILE_HOME_ENV = {
  kimi: "KIMI_CODE_HOME",
  codex: "CODEX_HOME",
};

function loginSpec(agent, environment, profileHome = "") {
  const commandName = LOGIN_AGENTS[agent];
  const homeEnv = PROFILE_HOME_ENV[agent];
  if (!commandName) return null;
  if (WSL_BACKEND && environment === "windows") {
    // WSL 后端只能提供 WSL profile 路径；Windows 环境沿用当前进程的默认
    // profile，避免把 POSIX 路径误传给 PowerShell。
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-Command", `${commandName} login`],
    };
  }
  if (WSL_BACKEND) {
    if (!WSL_DISTRO) return null;
    const args = ["-d", WSL_DISTRO, "--exec", "bash", "-ic"];
    if (homeEnv && profileHome) {
      args.push(`mkdir -p "$1"; export ${homeEnv}="$1"; shift; exec "$@"`, "env-tools-login", profileHome, commandName, "login");
    } else {
      args.push('exec "$@"', "env-tools-login", commandName, "login");
    }
    return { command: "wsl.exe", args };
  }
  // npm 全局安装的 codex/kimi 在 Windows 上是 .cmd 垫片，直接 spawn 可执行名会 ENOENT
  const env = homeEnv && profileHome
    ? { ...process.env, [homeEnv]: profileHome }
    : undefined;
  if (process.platform === "win32") {
    return { command: "cmd.exe", args: ["/c", commandName, "login"], env };
  }
  return { command: commandName, args: ["login"], env };
}

ipcMain.handle("login-agent", async (_event, agent, environment, accountId) => {
  const selectedEnvironment = environment || (WSL_BACKEND ? "wsl" : "windows");
  let profileHome = "";
  if (PROFILE_HOME_ENV[agent] && accountId) {
    const pathname = agentAccountsPath(agent);
    const accountResult = await backendJson(pathname);
    const account = accountResult && accountResult.ok
      && (accountResult.accounts || []).find((item) => item.id === accountId);
    if (!account) return { ok: false, error: `${agent} account not found: ${accountId}` };
    profileHome = typeof account.home === "string" ? account.home : "";
    if (!WSL_BACKEND && profileHome) {
      try {
        fs.mkdirSync(profileHome, { recursive: true });
      } catch (err) {
        return { ok: false, error: `Cannot create ${agent} profile directory: ${err.message}` };
      }
    }
  }
  const spec = loginSpec(agent, selectedEnvironment, profileHome);
  if (!spec) return { ok: false, error: "unsupported login agent or missing WSL distro" };
  return new Promise((resolve) => {
    try {
      const child = spawn(spec.command, spec.args, {
        stdio: "ignore",
        detached: true,
        windowsHide: true,
        ...(spec.env ? { env: spec.env } : {}),
      });
      child.once("error", (err) => resolve({ ok: false, error: err.message }));
      child.once("close", (code) => {
        const ok = code === 0;
        broadcastLoginAgent({ agent, account_id: accountId || "default", ok, error: ok ? "" : `login process exited with code ${code}` });
        if (ok) pushUsage().catch(() => {});
      });
      child.once("spawn", () => {
        child.unref();
        resolve({ ok: true, agent, account_id: accountId || "default" });
      });
    } catch (err) {
      resolve({ ok: false, error: err.message });
    }
  });
});
// 悬浮(置顶)开关：标题栏 pin 按钮切换，作用于发起调用的窗口
ipcMain.handle("toggle-pin", (event) => {
  const window = senderWindow(event);
  if (!window) return false;
  const next = !window.isAlwaysOnTop();
  window.setAlwaysOnTop(next);
  applyWindowsTopmost(next, 5, window.getTitle());
  if (next) startPinWatchdog(); else if (!anyPinned()) stopPinWatchdog();
  return next;
});
ipcMain.handle("get-pin-state", (event) => {
  const window = senderWindow(event);
  return window ? window.isAlwaysOnTop() : false;
});
// 渲染层报告 CSS 像素，窗口使用 DIP。宽度固定，高度始终跟随内容和展开菜单。
ipcMain.on("fit-height", (event, height) => {
  if (!boardWin || boardWin.isDestroyed() || event.sender !== boardWin.webContents || !Number.isFinite(height)) return;
  const zoom = event.sender.getZoomFactor();
  const minHeight = Math.max(BOARD_MIN_HEIGHT, Math.ceil(BOARD_MIN_HEIGHT * zoom));
  const [, oldMinHeight] = boardWin.getMinimumSize();
  if (oldMinHeight !== minHeight) boardWin.setMinimumSize(BOARD_WIDTH, minHeight);
  // 分数缩放时原生尺寸可能有一两个像素的取整误差。
  const next = Math.max(minHeight, Math.min(800, Math.ceil(height * zoom)));
  const [width, current] = boardWin.getContentSize();
  if (width !== BOARD_WIDTH || Math.abs(current - next) > 2) boardWin.setContentSize(BOARD_WIDTH, next);
});

// --- 安装/升级脚本运行器（看板版本徽章升级 + Tools 组件安装共用） ---------------
// 直接调组件安装脚本(不经 setup.ps1 入口,避免 UAC 自提权弹窗与交互)
const UPGRADE_FLAGS = {
  "Kimi Code": "--kimi",
  "OpenAI Codex": "--codex",
};
// 看板升级目标（provider 名）→ Tools 组件 key，供组件管理页显示同一场升级
const UPGRADE_COMPONENTS = {
  "Kimi Code": "kimi",
  "OpenAI Codex": "codex",
};
const COMPONENT_FLAGS = {
  kimi: "--kimi",
  codex: "--codex",
  entire: "--entire",
};
// 下载速度不可控（code.kimi.com 可能被限速到几十 KB/s），且官方安装器在
// tar 包不完整时会回退下载 152MB 裸二进制，慢速链路全程可达 40 分钟以上，
// 给足 60min；完全停滞由 setup 脚本自检提前中止，不会真等满超时
const INSTALL_TIMEOUT_MS = 60 * 60 * 1000;
// 当前在跑的安装子进程：runKey → { child, cancelled }。
// 不同平台/发行版可并发安装；同一目标的同一组件（包括看板升级）互斥。
const installRuns = new Map();

// POSIX 下子进程独立进程组（detached），整组 SIGTERM 才能清理到
// 安装脚本内部的 curl 等孙子进程；Windows/WSL 路径保持杀直接子进程
function killInstallTree(child) {
  if (process.platform === "win32") {
    try { child.kill(); } catch { /* 已退出 */ }
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try { child.kill(); } catch { /* 已退出 */ }
  }
}

function repoScriptPath(relative) {
  // WSL 后端下 Electron 运行在 Windows 侧，仓库路径由后端脚本路径推导；
  // 本地运行直接拼 REPO_ROOT。relative 形如 "/scripts/setup.sh"。
  const repo = wslRepoRoot();
  if (repo) return `${repo}${relative}`;
  return path.join(REPO_ROOT, relative.replace(/^\//, ""));
}

// 数据源切到 Windows 环境时，安装目标也是 Windows 侧；脚本路径由后端以
// UNC 形式给出（main.js 运行在 Windows 本地）。后端给的是 ai-tools 组件脚本
// 路径，通用组件要改走仓库入口 setup 脚本：v0.7.24+ 入口在 <root>\scripts\，
// 更早的仓库布局在 <root>\ 根——按存在性选择，兼容 WSL 侧新旧两代仓库。
function windowsSetupScriptFor(kind, windowsSetupScript) {
  if (typeof windowsSetupScript !== "string" || !windowsSetupScript) return "";
  const m = windowsSetupScript.match(/^(.*)\\windows\\ai-tools\\setup_ai_tools\.ps1$/i);
  if (kind === "ai-tools" || !m) return windowsSetupScript;
  const modern = `${m[1]}\\scripts\\setup.ps1`;
  if (fs.existsSync(modern)) return modern;
  const legacy = `${m[1]}\\setup.ps1`;
  return fs.existsSync(legacy) ? legacy : modern;
}

// PowerShell 安装子进程统一封装：输出按 UTF-8 编码，中文系统的错误文案
// 不再因 GBK 字节被界面按 UTF-8 解码而变成乱码。尾随参数并入 & 调用行：
// 组件名（nodejs 等）作为位置参数原样传递；-- 开头的开关转为 PowerShell
// 开关形式（--kimi → -kimi），否则脚本无可绑定位置参数会报
// PositionalParameterNotFound。
function psInstallArgs(script, rest) {
  const quoted = `'${String(script).replace(/'/g, "''")}'`;
  const tail = rest
    .map((arg) => (arg.startsWith("--") ? "-" + arg.slice(2) : arg))
    .join(" ");
  return ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
    `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; & ${quoted}${tail ? " " + tail : ""}`];
}

function aiToolsSpec(flags, environment, windowsSetupScript) {
  if (environment === "windows" && WSL_BACKEND) {
    const script = windowsSetupScriptFor("ai-tools", windowsSetupScript);
    if (!script) return null;
    return {
      command: "powershell.exe",
      args: psInstallArgs(script, flags),
      script,
    };
  }
  if (WSL_BACKEND) {
    if (!WSL_DISTRO || !WSL_REPO_MARK) return null;
    // wsl.exe --exec 默认不读 .bashrc，会绕过 NVM 并调到系统 npm/node，
    // 交互式 bash 会加载用户的 NVM/PATH；位置参数传脚本和参数，不拼 shell 字符串。
    return {
      command: "wsl.exe",
      args: [
        "-d", WSL_DISTRO, "--exec", "bash", "-ic",
        'exec bash "$1" "${@:2}"', "env-tools-install",
        repoScriptPath("/linux/ai-tools/setup_ai_tools.sh"), ...flags,
      ],
    };
  }
  if (process.platform === "win32") {
    const script = path.join(REPO_ROOT, "windows", "ai-tools", "setup_ai_tools.ps1");
    return {
      command: "powershell.exe",
      args: psInstallArgs(script, flags),
      script,
    };
  }
  const script = path.join(REPO_ROOT, "linux", "ai-tools", "setup_ai_tools.sh");
  return {
    command: "bash",
    args: [script, ...flags],
    script,
  };
}

// 本地 Windows 模式下的 WSL 侧执行：数据源在本机，但安装目标是 WSL 发行版。
// 仓库脚本在 Windows 文件系统上，先取配置的数据源发行版，再经 wslpath 把
// 脚本路径转成发行版内路径，用交互式 bash 跑（保留 NVM/PATH，与 WSL 模式
// 同一条链路）。返回 null 表示无可用发行版（未安装/未配置）。
// 解析 WSL 目标发行版：WSL 模式用启动器传入的发行版，本地模式读设置的
// 数据源发行版。返回空串表示无可用发行版。
async function resolveWslDistro() {
  if (WSL_BACKEND) return WSL_DISTRO || "";
  if (!backendPort) return "";
  try {
    const settings = await backendFetch("/api/settings", 10000);
    return (settings && settings.wsl_distro) || "";
  } catch { return ""; }
}

async function localWslScriptSpec(scriptWinPath, scriptArgs, distro) {
  // distro：Tools 页显式指定的管理目标发行版；缺省回落数据源发行版
  const target = (typeof distro === "string" && distro.trim()) ? distro.trim() : await resolveWslDistro();
  if (!target) return null;
  const escaped = scriptWinPath.replace(/'/g, "'\''");
  const conv = await wslCommand(target, ["wslpath -a -u '" + escaped + "'"], { timeoutMs: 15000 });
  const wslPath = String((conv && conv.stdout) || "").trim().split("\n")[0].replace("\0", "");
  if (!wslPath || wslPath.includes(" ")) return null;
  return {
    command: "wsl.exe",
    args: ["-d", target, "--exec", "bash", "-ic", 'exec bash "$1" "${@:2}"', "env-tools-install", wslPath, ...scriptArgs],
  };
}

// kdesk 厂商负载（数百 MB 安装包/快照/壁纸缓存）不随应用分发（package.mjs
// 显式排除 windows/kdesk）。此前按钮直连 setup 入口：负载缺失时提权子进程死在
// 组件脚本解析预检，而父进程提权拉起后即 exit 0——界面显示成功但实际什么都没
// 发生。这里先探测再放行：负载在（仓库内运行/自定义打包）走正常入口；负载缺失
// 但本机注册过装机登录任务 KdeskAutoDeploy（任务动作指向仓库侧
// setup_elevated.ps1，/RL HIGHEST 免 UAC）就改触计划任务，等效完整部署；
// 两者皆无给可读报错并附仓库侧操作指引。
function kdeskScheduledTaskExists() {
  if (process.platform !== "win32") return false;
  try {
    execSync("schtasks /query /tn KdeskAutoDeploy",
      { stdio: "ignore", windowsHide: true, timeout: 15000 });
    return true;
  } catch { return false; }
}

function kdeskSpec(environment, windowsSetupScript) {
  let script = "";
  if (environment === "windows" && WSL_BACKEND) {
    script = windowsSetupScriptFor("kdesk", windowsSetupScript);
  } else if (process.platform === "win32") {
    script = path.join(REPO_ROOT, "scripts", "setup.ps1");
  }
  // 入口脚本两种布局：<root>\scripts\setup.ps1（v0.7.24+）或 <root>\setup.ps1（旧）
  const root = /\\scripts\\setup\.ps1$/i.test(script || "")
    ? path.dirname(path.dirname(script))
    : path.dirname(script || "");
  const payload = path.join(root, "windows", "kdesk", "setup_elevated.ps1");
  if (script && fs.existsSync(script) && fs.existsSync(payload)) {
    return { command: "powershell.exe", args: psInstallArgs(script, ["kdesk"]), script };
  }
  if (kdeskScheduledTaskExists()) {
    return {
      command: "schtasks",
      args: ["/run", "/tn", "KdeskAutoDeploy"],
      script: "",
      note: "kdesk vendor payload not bundled with this app package — triggered the repo-side logon task KdeskAutoDeploy instead (deployment continues in the background)",
    };
  }
  return {
    command: "powershell.exe",
    args: psInstallArgs(script, ["kdesk"]),
    script,
    payload,
    note: "kdesk vendor payload not bundled with this app package",
  };
}

function componentSpec(component, environment, windowsSetupScript) {
  // kdesk 负载不随应用分发（package.mjs 显式排除 windows/kdesk），单独走
  // kdeskSpec：负载探测 + KdeskAutoDeploy 计划任务回退，见其注释
  if (component === "kdesk") return kdeskSpec(environment, windowsSetupScript);
  // 通用组件：repo 根 setup 脚本 + 组件名位置参数（setup.sh nodejs / setup.ps1 nodejs）
  if (environment === "windows" && WSL_BACKEND) {
    const script = windowsSetupScriptFor(component, windowsSetupScript);
    if (!script) return null;
    return {
      command: "powershell.exe",
      args: psInstallArgs(script, [component]),
      script,
    };
  }
  if (WSL_BACKEND) {
    if (!WSL_DISTRO || !WSL_REPO_MARK) return null;
    return {
      command: "wsl.exe",
      args: [
        "-d", WSL_DISTRO, "--exec", "bash", "-ic",
        'exec bash "$1" "${@:2}"', "env-tools-install",
        repoScriptPath("/scripts/setup.sh"), component,
      ],
    };
  }
  if (process.platform === "win32") {
    const script = path.join(REPO_ROOT, "scripts", "setup.ps1");
    return {
      command: "powershell.exe",
      args: psInstallArgs(script, [component]),
      script,
    };
  }
  const script = path.join(REPO_ROOT, "scripts", "setup.sh");
  return { command: "bash", args: [script, component], script };
}

function installSpec(kind, targets, environment, windowsSetupScript) {
  if (kind === "upgrade") {
    // 看板版本徽章升级：targets 是 provider 名（"Kimi Code" 等）
    const flags = (Array.isArray(targets) ? targets : [])
      .map((p) => UPGRADE_FLAGS[p])
      .filter(Boolean);
    if (flags.length === 0) return null;
    return aiToolsSpec(flags, environment, windowsSetupScript);
  }
  if (kind === "ai-tools") {
    const flags = (Array.isArray(targets) ? targets : [targets])
      .map((t) => COMPONENT_FLAGS[t])
      .filter(Boolean);
    if (flags.length === 0) return null;
    return aiToolsSpec(flags, environment, windowsSetupScript);
  }
  return componentSpec(String(targets), environment, windowsSetupScript);
}

function sendInstall(payload) {
  for (const w of liveWindows()) w.webContents.send("install-progress", payload);
}

// runs 统一入口：spawn 安装脚本，按行推送输出，可取消，超时兜底。
// start/end 事件广播给所有窗口：升级由看板发起时，组件管理页也能同步
// 显示"进行中"；日志行始终带 runKey，并发时前端按组件分流。
function startInstall(baseKey, spec, meta = {}) {
  const target = installTarget(spec, process.platform, process.env.WSL_DISTRO_NAME || "");
  const runKey = `${installScope(target)}:${baseKey}`;
  const components = meta.components || [];
  const targetLabel = target.environment === "wsl" && target.distro ? `WSL · ${target.distro}`
    : target.environment === "windows" ? "Windows" : "Linux";
  const label = `${targetLabel} · ${meta.label || baseKey}`;
  return new Promise((resolve) => {
    if (installRuns.has(runKey) || installConflict(installRuns, target, components)) {
      resolve({ ok: false, error: `${label} is already running` });
      return;
    }
    // 负载缺失（如 kdesk 数百 MB 厂商包不随应用分发）给明确提示，
    // 而不是让 PowerShell 报一串乱码的 "文件不存在" 后挂进交互模式
    if (spec.script && !fs.existsSync(spec.script)) {
      resolve({
        ok: false,
        error: `component payload not bundled with this app package: ${spec.script}`,
      });
      return;
    }
    // kdesk 专属：入口脚本随包分发但厂商负载被排除，提前拦下给出可读指引
    if (spec.payload && !fs.existsSync(spec.payload)) {
      resolve({
        ok: false,
        error: `kdesk vendor payload not bundled with this app package: ${spec.payload}` +
          ` — deploy from the Env-Tools repo instead (scripts\\setup.ps1 kdesk)`,
      });
      return;
    }
    if (spec.note) sendInstall({ key: runKey, line: spec.note });
    sendInstall({
      key: runKey,
      start: {
        ...target,
        label,
        kind: meta.kind || "",
        components,
        targets: meta.targets || [],
      },
    });
    const child = spawn(spec.command, spec.args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    const run = { child, cancelled: false, ...target, components };
    installRuns.set(runKey, run);
    let output = "";
    let lineBuf = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      installRuns.delete(runKey);
      sendInstall({ key: runKey, end: { ok: Boolean(result.ok), error: result.error || null } });
      resolve(result);
    };
    const timer = setTimeout(() => {
      killInstallTree(child);
      finish({ ok: false, error: `install timed out after ${INSTALL_TIMEOUT_MS / 60000}min` });
    }, INSTALL_TIMEOUT_MS);
    // 安装脚本输出按行实时推给浮层（脚本在非 TTY 下逐行流式输出，
    // 含下载进度心跳），同时累积尾部供失败时诊断
    const feedLines = (chunk) => {
      output += chunk;
      lineBuf += chunk;
      let idx;
      while ((idx = lineBuf.indexOf("\n")) >= 0) {
        const line = lineBuf.slice(0, idx).replace(/\r$/, "");
        lineBuf = lineBuf.slice(idx + 1);
        if (line.trim()) sendInstall({ key: runKey, line });
      }
    };
    child.stdout.on("data", (d) => feedLines(String(d)));
    child.stderr.on("data", (d) => feedLines(String(d)));
    child.on("error", (err) => finish({ ok: false, error: err.message }));
    child.on("close", async (code) => {
      if (settled) return;
      if (lineBuf.trim()) sendInstall({ key: runKey, line: lineBuf.trim() });
      if (code !== 0) {
        finish({
          ok: false,
          error: run.cancelled ? "cancelled" : `exit ${code}: ${output.trim().slice(-300)}`,
        });
        return;
      }
      // 等到数据引擎重新探测 CLI 版本并推送到渲染层后再报成功，
      // 避免浮层显示完成时旧版本徽章仍留在页面上。
      await pushUsage();
      finish({ ok: true });
    });
  });
}

// 升级联动：列出 WSL 发行版（--list --quiet 的输出在 Windows 上带 UTF-16
// 的 NUL 填充，去掉即可；无 WSL/未装发行版返回空数组）
function listWslDistroNames() {
  return new Promise((resolve) => {
    if (process.platform !== "win32") return resolve([]);
    const child = spawn("wsl.exe", ["--list", "--quiet"],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let out = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(out.replace(/\0/g, "").split("\n").map((line) => line.trim()).filter(Boolean));
    };
    const timer = setTimeout(finish, 8000);
    child.stdout.on("data", (d) => (out += String(d)));
    child.on("error", finish);
    child.on("close", finish);
  });
}

// 该发行版里是否装了对应 CLI（交互式 bash 才能看到 NVM/~/.local/bin 的 PATH）
function wslAgentInstalled(distro, component) {
  return wslCommand(distro, [`command -v ${component} >/dev/null 2>&1 && echo yes || true`],
    { timeoutMs: 20000, interactive: true })
    .then((r) => /yes/.test(String((r && r.stdout) || "")))
    .catch(() => false);
}

ipcMain.handle("upgrade-agents", async (_event, providers, environment, windowsSetupScript) => {
  const targets = Array.isArray(providers) ? providers : [];
  const spec = installSpec("upgrade", providers, environment, windowsSetupScript);
  if (!spec) return { ok: false, error: "no upgradable target" };
  const components = targets.map((p) => UPGRADE_COMPONENTS[p]).filter(Boolean);
  const jobs = [startInstall(`upgrade:${targets.join(",")}`, spec, {
    label: targets.join(", "),
    kind: "upgrade",
    targets,
    components,
  })];
  // Windows 本地模式：同一 agent 若也装在 WSL 发行版里，一并更新——
  // 只更新 Windows 侧会让两边的版本长期漂移（用户仍会收到旧提示）。
  if (process.platform === "win32" && !WSL_BACKEND && environment === "windows") {
    for (const distro of await listWslDistroNames()) {
      const installed = await Promise.all(components.map((c) => wslAgentInstalled(distro, c)));
      const wanted = components.filter((_, index) => installed[index]);
      if (!wanted.length) continue;
      const distroSpec = await localWslScriptSpec(
        path.join(REPO_ROOT, "linux", "ai-tools", "setup_ai_tools.sh"),
        wanted.map((c) => COMPONENT_FLAGS[c]),
        distro,
      );
      if (!distroSpec) continue;
      const distroTargets = targets.filter((t) => wanted.includes(UPGRADE_COMPONENTS[t]));
      jobs.push(startInstall(`upgrade:${distroTargets.join(",")}`, distroSpec, {
        label: distroTargets.join(", "),
        kind: "upgrade",
        targets: distroTargets,
        components: wanted,
      }));
    }
  }
  const results = await Promise.all(jobs);
  const failed = results.filter((result) => !result || !result.ok);
  if (!failed.length) return { ok: true };
  return { ok: false, error: failed.map((result) => (result && result.error) || "upgrade failed").join("; ") };
});
ipcMain.handle("run-component", async (_event, component, environment, windowsSetupScript, distro) => {
  // 独立 CLI 组件共用安装引擎；每次只传对应组件的开关，与看板升级同一条链路。
  const kind = component === "kimi" || component === "codex" || component === "entire" ? "ai-tools" : String(component);
  let spec;
  if (environment === "wsl" && !WSL_BACKEND && process.platform === "win32") {
    // 本地 Windows 模式的 WSL Tab：目标 = 显式指定的管理目标，缺省为设置的数据源发行版
    const scriptArgs = [component];
    spec = await localWslScriptSpec(path.join(REPO_ROOT, "scripts", "setup.sh"), scriptArgs, distro);
    if (!spec) return { ok: false, error: "no WSL distro configured — set the data-source distro in Settings" };
  } else {
    spec = installSpec(kind, component, environment, windowsSetupScript);
  }
  if (!spec) return { ok: false, error: "no installable target for this component" };
  return startInstall(`component:${component}`, spec, {
    label: component,
    kind: "component",
    components: [component],
  });
});
// 组件探测（Tools 页）：kimi/codex/entire/node 返回已装版本（null=未装），
// openssh/kdesk 返回是否部署。Windows 侧经 cmd.exe（npm .cmd 垫片）+
// where/schtasks；WSL 侧在目标发行版（显式 distro 参数优先，缺省为数据源
// 发行版）内交互式 bash 探测（NVM/PATH 生效）。kdesk 仅 Windows：以
// setup_elevated 注册的 KdeskAutoDeploy 计划任务为准。
ipcMain.handle("component-detect", async (_event, environment, distro) => {
  const semver = (text) => {
    const m = String(text || "").match(/[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?/);
    return m ? m[0] : null;
  };
  if (environment !== "wsl") {
    if (process.platform !== "win32") return { ok: false, error: "not supported" };
    const winProbe = (command) => new Promise((resolve) => {
      exec(`cmd.exe /C ${command} --version 2>nul`, { timeout: 15000, windowsHide: true },
        (err, stdout) => resolve(semver(stdout)));
    });
    const winHas = (command) => new Promise((resolve) => {
      exec(command, { timeout: 15000, windowsHide: true },
        (err, stdout) => resolve(!err && String(stdout || "").trim().length > 0));
    });
    // ZCode 桌面版不在 PATH：从卸载注册表读已装版本（HKCU 优先，回退 HKLM）
    const winZcodeVersion = () => new Promise((resolve) => {
      exec(
        'powershell.exe -NoProfile -Command "' +
        "$v=$null;foreach($root in 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'," +
        "'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'," +
        "'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'){" +
        "if($v){break};foreach($k in Get-ChildItem $root -ErrorAction SilentlyContinue){" +
        "$p=Get-ItemProperty $k.PSPath -ErrorAction SilentlyContinue;" +
        "if($p.DisplayName -match '^ZCode\\s+\\d' -and $p.DisplayVersion){$v=$p.DisplayVersion.Trim();break}}}Write-Output $v\"",
        { timeout: 20000, windowsHide: true },
        (err, stdout) => resolve(err ? null : semver(stdout)));
    });
    const [kimi, codex, entire, node, openssh, kdesk, zcode] = await Promise.all([
      winProbe("kimi"), winProbe("codex"), winProbe("entire"), winProbe("node"),
      winHas("where sshd"),
      winHas("schtasks /query /tn KdeskAutoDeploy"),
      winZcodeVersion(),
    ]);
    return { ok: true, components: { kimi, codex, entire, node, openssh, kdesk, zcode } };
  }
  const target = (typeof distro === "string" && distro.trim())
    ? distro.trim()
    : await resolveWslDistro();
  if (!target) return { ok: false, error: "no WSL distro configured" };
  const probe = (command) => wslCommand(target,
    [command + " --version 2>/dev/null || true"], { timeoutMs: 20000, interactive: true })
    .then((r) => (r && !r.error ? semver(String(r.stdout || "") + String(r.stderr || "")) : null));
  const hasSshd = wslCommand(target, ["command -v sshd >/dev/null 2>&1 && echo yes || true"], { timeoutMs: 15000 })
    .then((r) => /yes/.test(String((r && r.stdout) || "")));
  const [kimi, codex, entire, node, openssh] = await Promise.all([
    probe("kimi"), probe("codex"), probe("entire"), probe("node"), hasSshd,
  ]);
  return { ok: true, components: { kimi, codex, entire, node, openssh, kdesk: false, zcode: null } };
});

// WSL 发行版清单（Tools 页 WSL Tab）：名称 + 系统版本（/etc/os-release 的
// PRETTY_NAME，次选 VERSION_ID）+ 当前数据源目标标记 + manageable（有 bash、
// 可作为组件管理目标；docker-desktop 等最小发行版不可）。docker-desktop 等
// 最小发行版没有 bash，wslCommand 不可用，版本探测改用 --exec cat 直连不经
// shell；单个发行版探测失败只丢版本号不丢名字（超时/冷启动兜底 12s）。
function wslOsRelease(distro) {
  return new Promise((resolve) => {
    const child = spawn("wsl.exe", ["-d", distro, "--exec", "cat", "/etc/os-release"],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let out = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(out);
    };
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish(); }, 12000);
    child.stdout.on("data", (d) => (out += String(d)));
    child.on("error", finish);
    child.on("close", finish);
  });
}

// 发行版可管理性探测：bash 存在才能跑组件探测/安装脚本（setup.sh 链路）
function wslHasBash(distro) {
  return new Promise((resolve) => {
    const child = spawn("wsl.exe", ["-d", distro, "--exec", "bash", "-c", "echo ok"],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let out = "";
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish(false); }, 12000);
    child.stdout.on("data", (d) => (out += String(d)));
    child.on("error", () => finish(false));
    child.on("close", () => finish(/ok/.test(out)));
  });
}

ipcMain.handle("wsl-distros", async () => {
  if (process.platform !== "win32") return { ok: false, error: "not supported" };
  const raw = await new Promise((resolve) => {
    const child = spawn("wsl.exe", ["--list", "--quiet"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let out = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.on("error", () => resolve(""));
    child.on("close", () => resolve(out));
    setTimeout(() => resolve(out), 8000);
  });
  const names = raw
    .replace(/\0/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const current = await resolveWslDistro();
  const distros = await Promise.all(names.map(async (name) => {
    const [text, hasBash] = await Promise.all([wslOsRelease(name), wslHasBash(name)]);
    const release = String(text).replace(/\0/g, "");
    const version = (release.match(/^PRETTY_NAME="([^"]+)"/m) || [])[1]
      || (release.match(/^VERSION_ID="?([^"\n]+)"?/m) || [])[1]
      || "";
    return {
      name,
      version: version.trim(),
      current: Boolean(current) && name === current,
      manageable: hasBash,
    };
  }));
  return { ok: true, distros };
});

ipcMain.handle("install-cancel", (_event, key) => {
  // 指定 runKey 只取消该组件；未指定则取消全部在跑的安装
  if (key) {
    const run = installRuns.get(key);
    if (!run) return false;
    run.cancelled = true;
    killInstallTree(run.child);
    return true;
  }
  let cancelled = 0;
  for (const run of installRuns.values()) {
    run.cancelled = true;
    killInstallTree(run.child);
    cancelled += 1;
  }
  return cancelled > 0;
});
ipcMain.handle("component-status", async (_event, component, environment, distro) => {
  // 目前只有 openssh 有 status 子命令；其余组件的“状态”由安装结果体现
  if (component !== "openssh") return { ok: false, error: "no status command" };
  const timeoutMs = 30 * 1000;
  // 本地 Windows 模式的 WSL Tab：tools.sh 在目标发行版（显式 distro 优先）内执行
  let wslLocalSpec = null;
  if (environment === "wsl" && !WSL_BACKEND && process.platform === "win32") {
    wslLocalSpec = await localWslScriptSpec(path.join(REPO_ROOT, "scripts", "tools.sh"), ["openssh", "--status"], distro);
    if (!wslLocalSpec) return { ok: false, error: "no WSL distro configured" };
  }
  return new Promise((resolve) => {
    let spec;
    if (wslLocalSpec) {
      spec = wslLocalSpec;
    } else if (environment === "windows" && WSL_BACKEND) {
      spec = { command: "powershell.exe", args: ["-NoProfile", "-Command",
        "Get-Service sshd | Select-Object -Property Status,StartType | Format-List"] };
    } else if (WSL_BACKEND) {
      if (!WSL_DISTRO) {
        resolve({ ok: false, error: "missing WSL distro" });
        return;
      }
      spec = { command: "wsl.exe", args: ["-d", WSL_DISTRO, "--exec", "bash", "-ic",
        'exec bash "$1" "${@:2}"', "env-tools-status",
        repoScriptPath("/scripts/tools.sh"), "openssh", "--status"] };
    } else {
      spec = { command: "bash", args: [path.join(REPO_ROOT, "scripts", "tools.sh"), "openssh", "--status"] };
    }
    const child = spawn(spec.command, spec.args, {
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    let out = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (out += String(d)));
    child.on("error", (err) => resolve({ ok: false, error: err.message }));
    child.on("close", (code) => resolve({ ok: code === 0 || out.trim().length > 0, output: out.trim() }));
    setTimeout(() => {
      try { child.kill(); } catch {}
      resolve({ ok: false, error: "timed out", output: out.trim() });
    }, timeoutMs);
  });
});

// --- 自研轻量升级器（v0.6.0） -------------------------------------------------
// 检查：读取 Release 的 latest.json（版本号 + 资产名 + sha256），与当前版本比较。
// 安装（NSIS setup 资产）：下载 → 校验 → detached 拉起 /S 静默安装 → 主进程退出，
// 安装器自行等待/结束旧进程并在完成后拉起新版本。
// 安装（zip / tar.gz 便携包资产）：下载 → 校验 → detached 拉起后端
// `env-tools-api apply-update`（解压 → 等旧进程退出 → 旧目录改名 .old → 新目录
// 就位 → 拉新 exe → 失败回滚，全部在后端内完成）→ 主进程退出。
const UPDATE_FEED = process.env.AI_USAGE_UPDATE_FEED
  || "https://github.com/salmoshu/Env-Tools/releases/latest/download/latest.json";
let lastUpdateInfo = null;

// v0.7.0 起仓库公开，release 资产匿名可下载：不再需要任何 GitHub token。
// githubHeaders 保留 UA 与 Accept，便于将来扩展私有源。
function githubHeaders(extra = {}) {
  return {
    "User-Agent": "env-tools-app",
    ...extra,
  };
}

function compareVersions(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
}

function pickUpdateAsset(meta) {
  const platform = process.platform === "win32" ? "win32" : "linux";
  return (meta.files || {})[platform] || null;
}

ipcMain.handle("update-check", async () => {
  const current = app.getVersion();
  try {
    let meta;
    try {
      const res = await fetchViaNet(UPDATE_FEED, {
        headers: githubHeaders(),
        timeoutMs: 20000,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      meta = await res.json();
    } catch (feedErr) {
      // 兜底：latest 短链延迟时，走公开 GitHub API 定位 latest.json
      const api = await fetchViaNet("https://api.github.com/repos/salmoshu/Env-Tools/releases/latest", {
        headers: githubHeaders({ Accept: "application/vnd.github+json" }),
        timeoutMs: 20000,
      });
      if (!api.ok) {
        throw new Error(
          `feed HTTP ${String(feedErr.message || feedErr).slice(0, 40)}; api HTTP ${api.status}`,
        );
      }
      const release = await api.json();
      const metaAsset = (release.assets || []).find((a) => a.name === "latest.json");
      if (!metaAsset) throw new Error("latest release has no latest.json");
      const res2 = await fetchViaNet(metaAsset.browser_download_url, {
        headers: githubHeaders(),
        timeoutMs: 30000,
      });
      if (!res2.ok) throw new Error(`latest.json download HTTP ${res2.status}`);
      meta = JSON.parse(await res2.text());
      // 记录平台资产的直链，下载时匿名走 browser_download_url
      for (const key of Object.keys(meta.files || {})) {
        const match = (release.assets || []).find((a) => a.name === meta.files[key].name);
        if (match) meta.files[key].url = match.browser_download_url;
      }
    }
    const available = compareVersions(meta.version, current) > 0;
    lastUpdateInfo = available ? meta : null;
    const asset = available ? pickUpdateAsset(meta) : null;
    return {
      ok: true,
      current,
      latest: meta.version,
      available,
      asset: asset ? asset.name : null,
    };
  } catch (err) {
    return { ok: false, error: err.message, current };
  }
});

function sendUpdateProgress(payload) {
  for (const w of liveWindows()) w.webContents.send("update-progress", payload);
}

async function downloadUpdateAsset(asset, destFile) {
  // 公开仓库：优先用 update-check 拿到的直链，否则按 tag 拼接 download URL
  const url = asset.url
    || `https://github.com/salmoshu/Env-Tools/releases/download/v${lastUpdateInfo.version}/${encodeURIComponent(asset.name)}`;
  sendUpdateProgress({ phase: "download", percent: 0 });
  const res = await fetchViaNet(url, {
    headers: githubHeaders({ Accept: "application/octet-stream" }),
  });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const total = Number(res.headers.get("content-length")) || 0;
  let received = 0;
  const chunks = [];
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
    received += value.length;
    if (total) {
      sendUpdateProgress({ phase: "download", percent: Math.round((received / total) * 100) });
    }
  }
  const buffer = Buffer.concat(chunks);
  if (asset.sha256) {
    const crypto = require("node:crypto");
    const digest = crypto.createHash("sha256").update(buffer).digest("hex");
    if (digest !== asset.sha256.toLowerCase()) {
      throw new Error(`sha256 mismatch (expected ${asset.sha256.slice(0, 12)}…, got ${digest.slice(0, 12)}…)`);
    }
  }
  fs.writeFileSync(destFile, buffer);
}

ipcMain.handle("update-install", async () => {
  if (!app.isPackaged) {
    return { ok: false, error: "auto-update works only in packaged builds (dev: rebuild manually)" };
  }
  if (!lastUpdateInfo) return { ok: false, error: "no pending update — run check first" };
  const asset = pickUpdateAsset(lastUpdateInfo);
  if (!asset) return { ok: false, error: "no asset for this platform in the release" };
  const currentDir = path.dirname(app.getPath("exe"));
  const exeName = process.platform === "win32" ? "Env-Tools.exe" : "Env-Tools";
  const work = path.join(app.getPath("temp"), `env-tools-update-${Date.now()}`);
  fs.mkdirSync(work, { recursive: true });
  try {
    // v0.7.0 起 Windows 官方分发为 NSIS setup：下载 → 校验 → 静默安装 → 退出
    if (asset.installer || asset.name.endsWith(".exe")) {
      const installer = path.join(work, asset.name);
      await downloadUpdateAsset(asset, installer);
      sendUpdateProgress({ phase: "install", percent: 100 });
      spawn(installer, ["/S"], {
        detached: true, stdio: "ignore", windowsHide: true,
      }).unref();
      sendUpdateProgress({ phase: "restart", percent: 100 });
      setTimeout(() => app.quit(), 1500);
      return { ok: true };
    }
    // zip / tar.gz 便携包：解压与目录交换整体委托给后端 apply-update 子命令
    //（校验布局 → 等旧进程退出/超时强杀 → cur 改名 .old → 新目录就位 → detached
    // 拉起新 exe → 5s 验证失败回滚），主进程拉起后端后即可退出。
    const archive = path.join(work, asset.name);
    await downloadUpdateAsset(asset, archive);
    const backendExe = path.join(
      currentDir, "resources", "app", "backend-rs", "target", "release",
      process.platform === "win32" ? "env-tools-api.exe" : "env-tools-api",
    );
    if (!fs.existsSync(backendExe)) {
      return { ok: false, error: `backend binary missing, cannot apply update: ${backendExe}` };
    }
    spawn(backendExe, [
      "apply-update", "--archive", archive, "--cur", currentDir, "--exe", exeName,
    ], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    sendUpdateProgress({ phase: "install", percent: 100 });
    sendUpdateProgress({ phase: "restart", percent: 100 });
    setTimeout(() => app.quit(), 1500);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

if (gotLock) {
  app.whenReady().then(async () => {
    loadConnections();
    startBackend();
    // v0.3.0 起默认打开全量窗口；用量看板与 Tools 都在其中打开
    createDashboardWindow();
    pushUsage();
    refreshTimer = setInterval(pushUsage, REFRESH_INTERVAL_MS);
  });
}

app.on("before-quit", () => stopBackend());
// 窗口关闭即退出进程,终端里 Ctrl+E 可重新拉起
app.on("window-all-closed", () => app.quit());
