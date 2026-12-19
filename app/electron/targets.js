// 汇总视图的账号来自本机。任何未声明来源的写操作都不能隐式回落到本机。
function localAction(handler) {
  return (event, target, ...args) => {
    if (target !== "local" && target !== "aggregate") {
      return { ok: false, error: "Account actions require a local target" };
    }
    return handler(event, ...args);
  };
}

// 同一台服务器可有多个端口/账号，不能以 host 为主键。旧版 ID 在载入时重建。
function connections(list) {
  const seen = new Map();
  for (const item of list) {
    const host = String(item?.host || "").trim();
    const user = String(item?.user || "").trim();
    const port = Number(item?.port ?? 22);
    if (!host || /^-|[\s@/\\]/.test(host) || /^-|[\s@]/.test(user)
        || !Number.isInteger(port) || port <= 0 || port > 65535) throw new Error("Invalid SSH connection");
    const id = "ssh:" + Buffer.from(JSON.stringify([host, user, port])).toString("base64url");
    seen.set(id, { id, host, user, port });
  }
  return [...seen.values()];
}

function migrateConnections(list) {
  const valid = [];
  for (const item of list) {
    try { valid.push(...connections([item])); } catch {}
  }
  return connections(valid);
}

module.exports = { localAction, connections, migrateConnections };
