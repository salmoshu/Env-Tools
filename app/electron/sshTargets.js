const path = require("node:path");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { connections, migrateConnections } = require("./targets.js");

function registerTargets({ ipcMain, app, IS_WSL, currentOsLabel, hasBackend, findLinuxAgentBinary, fetchWithTimeout }) {
  // --- SSH 远端目标（v0.5.0） ---------------------------------------------------
  // 连接定义持久化在 userData/connections.json；自举 = scp agent 二进制 +
  // ssh 启动（随机 token），日常经本地端口转发访问远端 agent。Tools 安装/升级
  // 动作仍限 local/WSL 目标（脚本材料在仓库侧）。
  let sshConnections = [];
  const sshSessions = new Map(); // connection.id → { localPort, token, tunnelChild }
  const pendingConnections = new Map();

  function connectionsFile() {
    return path.join(app.getPath("userData"), "connections.json");
  }

  function loadConnections() {
    try {
      const parsed = JSON.parse(fs.readFileSync(connectionsFile(), "utf8"));
      if (Array.isArray(parsed)) sshConnections = migrateConnections(parsed);
    } catch {}
  }

  function disconnect(id) {
    const session = sshSessions.get(id);
    pendingConnections.delete(id);
    sshSessions.delete(id);
    try { session?.tunnelChild.kill(); } catch {}
  }

  function connect(id) {
    const connection = sshConnections.find(item => item.id === id);
    if (!connection) return { ok: false, error: "Unknown SSH connection" };
    if (pendingConnections.has(id)) return pendingConnections.get(id);
    const task = ensureSshAgent(connection, () => pendingConnections.get(id) === task)
      .then(result => result.ok ? { ok: true } : result)
      .catch(error => ({ ok: false, error: error.message }))
      .finally(() => { if (pendingConnections.get(id) === task) pendingConnections.delete(id); });
    pendingConnections.set(id, task);
    return task;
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

  async function ensureSshAgent(connection, isCurrent) {
    const existing = sshSessions.get(connection.id);
    if (existing) {
      try {
        const res = await fetchWithTimeout(`http://127.0.0.1:${existing.localPort}/api/health`, {
          headers: { "x-env-token": existing.token },
          timeoutMs: 3000,
        });
        if (res.ok) return { ok: true, ...existing };
      } catch {}
    }
    if (existing) {
      try { existing.tunnelChild.kill(); } catch {}
      sshSessions.delete(connection.id);
    }
    const binary = sshAgentPath();
    if (!binary) return { ok: false, error: "linux agent binary not found in this package" };
    const remoteDir = "~/.local/share/env-tools";
    const token = require("node:crypto").randomBytes(16).toString("hex");

    const instance = require("node:crypto").randomBytes(8).toString("hex");
    const upload = `${remoteDir}/env-agent-${instance}`;
    // stage 1：建立远端目录并上传 agent（scp 参数数组，不拼 shell）
    const mkdir = await runSsh(connection, `mkdir -p ${remoteDir}`);
    if (mkdir.error || mkdir.code !== 0) return { ok: false, error: mkdir.error || mkdir.stdout || "ssh failed" };
    const scp = await new Promise((resolve) => {
      // scp 没有 -l 选项，用户名并入 host（user@host:path）
      const host = connection.host.includes(":") && !connection.host.startsWith("[") ? `[${connection.host}]` : connection.host;
      const hostSpec = `${connection.user ? connection.user + "@" : ""}${host}`;
      const args = ["-P", String(connection.port || 22)];
      args.push(binary, `${hostSpec}:${upload}`);
      const child = spawn("scp", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      let err = "";
      child.stderr.on("data", (d) => (err += String(d)));
      const timer = setTimeout(() => { try { child.kill(); } catch {} resolve({ error: "scp timed out" }); }, 180000);
      child.on("error", (e) => { clearTimeout(timer); resolve({ error: e.message }); });
      child.on("close", (code) => { clearTimeout(timer); resolve(code === 0 ? { ok: true } : { error: `scp exit ${code}: ${err.trim().slice(-200)}` }); });
    });
    if (scp.error) return { ok: false, error: scp.error };

    // 每条连接独立分配端口；旧进程空闲自动退出，不会干扰同一机器的其他会话。
    const log = `${remoteDir}/agent-${instance}.log`;
    const start = await runSsh(connection,
      `chmod +x ${upload} && mv -f ${upload} ${remoteDir}/env-agent || exit 1; ` +
      `nohup ${remoteDir}/env-agent --port 0 --idle-exit-secs 1800 --token ${token} >${log} 2>&1 </dev/null & ` +
      `i=0; while [ "$i" -lt 10 ]; do grep -m1 '^LISTENING ' ${log} && break; i=$((i+1)); sleep 1; done; ` +
      `mv -f ${log} ${remoteDir}/agent.log`);
    const port = Number(start.stdout?.match(/^LISTENING (\d+)\s*$/m)?.[1]);
    if (!port || port > 65535 || !isCurrent()) return { ok: false, error: start.error || "SSH agent unavailable" };

    const localPort = await new Promise((resolve, reject) => {
      const socket = require("node:net").createServer();
      socket.once("error", reject).listen(0, "127.0.0.1", () => {
        const selected = socket.address().port;
        socket.close(() => resolve(selected));
      });
    });
    const tunnelChild = spawn("ssh", [
      "-p", String(connection.port || 22),
      "-o", "BatchMode=yes",
      "-o", "ExitOnForwardFailure=yes",
      "-N",
      "-L", `127.0.0.1:${localPort}:127.0.0.1:${port}`,
      ...(connection.user ? ["-l", connection.user] : []),
      connection.host,
    ], { stdio: ["ignore", "ignore", "ignore"], windowsHide: true, detached: process.platform !== "win32" });
    let closed = false;
    const close = () => {
      closed = true;
      if (sshSessions.get(connection.id)?.tunnelChild === tunnelChild) sshSessions.delete(connection.id);
    };
    tunnelChild.once("error", close).once("close", close);
    for (let attempt = 0; attempt < 8 && !closed && isCurrent(); attempt++) {
      await new Promise((r) => setTimeout(r, 1200));
      try {
        const res = await fetchWithTimeout(`http://127.0.0.1:${localPort}/api/health`, {
          headers: { "x-env-token": token },
          timeoutMs: 3000,
        });
        if (res.ok && !closed && isCurrent()) {
          sshSessions.set(connection.id, { localPort, token, tunnelChild });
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
    try {
      const next = connections(list);
      fs.mkdirSync(path.dirname(connectionsFile()), { recursive: true });
      fs.writeFileSync(connectionsFile(), JSON.stringify(next, null, 2));
      for (const previous of sshConnections) {
        if (!next.some(item => item.id === previous.id)) disconnect(previous.id);
      }
      sshConnections = next;
      return { ok: true, connections: next };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });
  ipcMain.handle("ssh-connect", (_event, id) => connect(id));
  ipcMain.handle("ssh-disconnect", (_event, id) => {
    disconnect(id);
    return { ok: true };
  });

  ipcMain.handle("list-targets", async () => {
    // v0.7.1：汇总目标置顶且为默认；本机目标带操作系统名（Win11 探测）；
    // WSL 目标改走后端 UNC 直读，无需 linux agent。
    const targets = [
      { id: "aggregate", label: "Local + WSL", kind: "aggregate", ready: hasBackend() },
      { id: "local", label: currentOsLabel(), kind: "local", os: currentOsLabel(), ready: hasBackend() },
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
      const session = sshSessions.get(connection.id);
      targets.push({
        id: connection.id,
        label: `SSH · ${connection.user ? connection.user + "@" : ""}${connection.host}:${connection.port}`,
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
    if (targetId.startsWith("ssh:")) return connect(targetId);
    return { ok: false, error: `unknown target: ${targetId}` };
  });
  // 按目标解析 agent 访问点（本机后端 / SSH 隧道）。WSL 目标不再走 agent，
  // 分析经本机后端的 UNC 扫描、配额按应用运行侧读取（见 get-usage/get-analytics）。
  function resolveTargetAgent(targetId) {
    if (targetId.startsWith("ssh:")) {
      const session = sshSessions.get(targetId);
      if (!session) return null;
      return {
        base: `http://127.0.0.1:${session.localPort}`,
        historyScope: `ssh:${sshConnections.find(c => c.id === targetId).host}`,
        headers: { "x-env-token": session.token },
      };
    }
    return null;
  }

  app.on("before-quit", () => sshConnections.forEach(c => disconnect(c.id)));
  return { loadConnections, resolveTargetAgent };
}

module.exports = { registerTargets };
