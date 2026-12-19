const listeners = new Map();
const requests = new Map();
const sharedReads = new Set(["overview_quick", "overview_cleanable", "overview_map", "overview_load",
  "reclaimable_details", "scan_system", "process_list"]);
let cursor = 0;
let timer = 0;
let polling = false;
let activeCalls = 0;
let historyVisible = false;

// Progress events accompany a request. Only an external uninstaller or a
// background history snapshot can emit relevant events after it returns.
function schedulePoll(delay = 0) {
  clearTimeout(timer);
  if (polling || !listeners.size) return;
  if (activeCalls || listeners.has("app-uninstall-finished")) {
    timer = window.setTimeout(pollEvents, delay);
  } else if (historyVisible && listeners.has("history-snapshot")) {
    timer = window.setTimeout(pollEvents, delay ? 3000 : 0);
  }
}

export function setHistoryVisible(visible) {
  historyVisible = visible;
  schedulePoll();
}

async function request(command, args) {
  activeCalls++;
  schedulePoll();
  try {
    return await window.api.diskInvoke(command, args);
  } finally {
    activeCalls--;
    schedulePoll(180);
  }
}

function argumentName(key) {
  return key.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
}

function normalizeArgs(args) {
  return Object.fromEntries(Object.entries(args || {}).map(([key, value]) => [argumentName(key), value]));
}

async function pollEvents() {
  if (polling) return;
  polling = true;
  try {
    const result = await window.api.diskEvents(cursor);
    cursor = result?.next ?? cursor;
    for (const event of result?.events || []) {
      for (const callback of listeners.get(event.event) || []) {
        callback(event);
      }
    }
  } catch {
    await new Promise(resolve => setTimeout(resolve, 800));
  } finally {
    polling = false;
    schedulePoll(180);
  }
}

export async function listen(name, callback) {
  let callbacks = listeners.get(name);
  if (!callbacks) {
    callbacks = new Set();
    listeners.set(name, callbacks);
  }
  callbacks.add(callback);
  schedulePoll();
  return () => {
    callbacks.delete(callback);
    if (!callbacks.size) listeners.delete(name);
    schedulePoll(180);
  };
}

export async function invoke(command, args = {}) {
  switch (command) {
    case "check_access":
      return { needs_prompt: false };
    case "open_access_settings":
      return window.api.diskOpenAccessSettings();
    case "open_installed_apps":
      return window.api.diskOpenInstalledApps(args.name);
    case "open_url":
      return window.api.diskOpenUrl(args.url);
    case "reveal_path":
      return window.api.diskReveal(args.path);
    case "gadget_set":
      return window.api.diskGadgetSet(args.enabled, args.mode);
    case "gadget_fit":
      return window.api.diskGadgetFit(args.width, args.height);
    case "gadget_open_main":
      return window.api.diskGadgetOpenMain();
    default: {
      const normalized = normalizeArgs(args);
      if (!sharedReads.has(command)) return request(command, normalized);
      const key = JSON.stringify([command, normalized]);
      if (!requests.has(key)) {
        const pending = request(command, normalized).finally(() => requests.delete(key));
        requests.set(key, pending);
      }
      return requests.get(key);
    }
  }
}

export async function invokeWithPreview(command, eventName, onPreview) {
  const token = crypto.randomUUID();
  const unlisten = await listen(eventName, ({ payload }) => {
    if (payload[0] === token) onPreview(payload[1]);
  });
  try {
    return await invoke(command, { token });
  } finally {
    unlisten();
  }
}

export function getCurrentWindow() {
  return {
    startDragging: async () => window.api.diskGadgetStartDrag?.(),
  };
}
