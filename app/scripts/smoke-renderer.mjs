// Load the actual Vite output in an isolated browser with a synthetic preload.
// The fixture never contacts a running app, real agent, account, drive or SSH host.
import { existsSync } from "node:fs";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { join, resolve, dirname, basename } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const dist = resolve(process.argv[2] || fileURLToPath(new URL("../dist", import.meta.url)));
const browser = [
  process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome",
  "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find(file => file && existsSync(file));
assert.ok(browser, "Set CHROME_PATH to a Chromium executable");

function fixture(linux) {
  const events = [], calls = [], errors = [];
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const count = name => calls.filter(c => c === name).length;
  const check = (test, msg) => { if (!test) throw Error(msg); };
  const find = (selector, i = 0) => document.querySelectorAll(selector)[i];
  const wait = async (query, msg) => {
    for (let t = 0; t < 200 && !query(); ++t) await delay(50);
    check(query(), msg);
  };
  addEventListener("error", e => errors.push(e.error?.stack || e.message));
  addEventListener("unhandledrejection", e => errors.push(e.reason?.stack || String(e.reason)));
  const preview = async (event, token, rows, final = rows) => {
    events.push({ event, payload: [token, rows] });
    await delay(1800);
    return final;
  };
  const resets = [];
  localStorage.setItem("ai-usage-monitor.display-providers", JSON.stringify(["OpenAI Codex", "GLM"]));
  const sample = label => ({ data: {
    versions: { "OpenAI Codex": { current: "1.0.0", latest: "2.0.0" } },
    accounts: [
      { provider: "OpenAI Codex", account_id: "default", account_label: label,
        windows: [{ label: "5h", used_percent: 95 }], rate_limit_reset_credits: { available_count: 1 } },
      { provider: "GLM", account_id: "default", account_label: label,
        windows: [{ label: "5h", used_percent: 95 }], reset_cards: { five_hour: [{}], week: [] } },
    ],
  }});
  const api = {
    platform: linux ? "linux" : "win32",
    isMaximized: async () => false,
    listTargets: async () => ({ targets: [
      { id: "aggregate", label: "Local", includesWsl: !linux, kind: "aggregate" },
      { id: "local", label: "Local", device: "test-machine · " + (linux ? "Linux" : "Windows"), kind: "local" },
      { id: "ssh:a", label: "SSH · a@lab:22", kind: "ssh" },
      { id: "ssh:b", label: "SSH · b@lab:2222", kind: "ssh" },
    ] }),
    onUsageUpdate: publish => { publish(sample("Test account")); return () => {}; },
    getAgentAccounts: async () => ({ ok: true, active: "default", accounts: [{ id: "default", label: "Test account" }] }),
    quotaReset: async (...args) => { resets.push(args); return { ok: true, data: { code: "reset" } }; },
    getUsage: async target => {
      await delay(target === "ssh:a" ? 800 : 5);
      return sample(target === "ssh:a" ? "Old account" : "New account");
    },
    getSettings: async () => ({ ok: true }),
    componentDetect: async env => { calls.push(env); return { ok: true, components: { node: "22.16.0", npm: "10.9.1" } }; },
    diskEvents: async i => {
      calls.push("events");
      return { events: events.slice(i), next: events.length };
    },
    diskInvoke: async (cmd, { token }) => {
      calls.push(cmd);
      if (cmd === "overview_quick") return { drives: [], saved_total: 0, recent: [], saved_weeks: [], prefs: {} };
      if (cmd === "overview_load") return { cpu: 17, memory_used: 25, memory_total: 100 };
      if (cmd === "overview_cleanable" || cmd === "app_leftovers") return [];
      if (cmd === "system_space_scan" && linux) return { platform: "other", is_admin: false, items: [] };
      if (cmd === "list_apps") {
        const app = { name: "Demo", path: "C:\\Demo", uninstall_command: "demo.exe", size_bytes: 0, data_bytes: 0 };
        return preview("app-list-preview", token, [app], [{ ...app, size_bytes: 2048 }]);
      }
      if (cmd === "startup_scan") {
        const entry = { id: "demo", name: "Demo", kind: "run", kind_label: "Run", scope: "user",
          location: "Demo", command: "demo.exe", enabled: true, can_toggle: true, safety: "caution",
          target_exists: true, impact: { level: "low", text: "Low" }, reasons: [] };
        return preview("startup-scan-preview", token, { supported: true, entries: [entry], notes: [] });
      }
      throw Error("Unexpected disk API call " + cmd);
    },
  };
  window.api = new Proxy(api, {
    get(obj, key) {
      if (key in obj) return obj[key];
      if (key.startsWith("on")) return () => () => {};
      return async () => ({ ok: false, error: "offline fixture" });
    },
  });
  addEventListener("load", async () => {
    const result = {};
    try {
      await wait(() => find(".main-tab", 2), "Missing top navigation");
      await delay(60050);
      result.dashboardRequests = calls.length;
      check(!document.querySelector(".disk-shell") && !calls.length, "Disk loaded before opening its page");
      check(!performance.getEntriesByType("resource").some(x => x.name.includes("/DiskPage")), "Eager disk bundle");
      const reset = provider => find('.qcard[data-provider-key="' + provider + '"] .reset-action-btn:not(:disabled)');
      await wait(() => reset("codex") && reset("glm"), "Missing local reset actions");
      reset("codex").click();
      await wait(() => find(".dialog.reset .dialog-context"), "Reset dialog missing");
      const context = find(".dialog.reset .dialog-context").textContent;
      check(context.includes("test-machine") && context.includes("Test account") && context.includes("default"),
        "Reset confirmation omitted device or account");
      find(".dialog.reset .dialog-btns button", 1).click();
      await wait(() => resets.length === 1, "Local action not dispatched");
      check(resets[0][0] === "aggregate" && resets[0][1] === "codex" && resets[0][3] === "default", "Incorrect local identity");
      const chooseTarget = async label => {
        const trigger = find(".analytics-content .head-controls .days-field .kselect-trigger");
        trigger.click();
        const option = () => [...document.querySelectorAll(".head-controls .kselect-item")].find(o => o.textContent.includes(label));
        await wait(option, "Missing target " + label);
        option().click();
        await wait(() => trigger.textContent.includes(label), "Target did not change");
      };
      await chooseTarget("a@lab");
      await delay(100);
      await chooseTarget("b@lab");
      await delay(1100);
      check(find(".qcard .qname")?.textContent.includes("New account"), "Late response overwrote the new target");
      check(!reset("codex") && !reset("glm") && !find(".qcard .agent-account-control"), "Remote account controls enabled");
      find(".qcard .reset-chances-text").click();
      await wait(() => find(".reset-expiry-actions button"), "Missing remote reset detail");
      check(!find(".reset-expiry-actions button:not(:disabled)") && resets.length === 1, "Remote action enabled in detail");
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      result.accounts = true;
      find(".main-tab", 1).click();
      await wait(() => find(".tool-card[data-component=nodejs] .tool-btn:not(:disabled)"), "Component actions unavailable");
      result.tools = linux ? "linux" : "windows";
      check(count(result.tools) === 1 && document.querySelectorAll(".tools-tab[role=tab]").length === (linux ? 1 : 2), "Wrong component platform");
      check(Boolean(find(".tool-card[data-component=zcode]")) === !linux, "Wrong platform-specific component");
      find(".main-tab", 2).click();
      await wait(() => count("overview_load"), "Overview did not mount");
      await delay(4200);
      result.samples = count("overview_load");
      check(result.samples === 3 && count("overview_cleanable") === 1 && count("overview_quick") === 1, "Wrong sampling or duplicate scan");
      check(!count("gadget_snapshot"), "Expensive gadget snapshot in overview");
      find(".main-tab").click();
      await delay(4300);
      check(count("overview_load") === result.samples, "Sampling continued on dashboard");
      find(".main-tab", 2).click();
      await wait(() => find(".disk-shell .disk-nav-item", 3), "Missing apps navigation");
      find(".disk-shell .disk-nav-item", 3).click();
      if (linux) {
        await wait(() => count("system_space_scan") && find(".disk-shell .empty-state"), "Missing Linux system storage");
        check(!find(".disk-workspace-tabs") && !count("list_apps") && !count("startup_scan"), "Unsupported Linux actions");
        check(document.querySelectorAll(".disk-shell .disk-nav-item").length === 5, "Unsupported Linux Trash list");
        check(!/macOS|sleep image|睡眠镜像/.test(find(".disk-shell").innerText), "Wrong Linux guidance");
        find(".disk-shell .disk-nav-item", 4).click();
        await wait(() => find('[data-view="health"]'), "Linux drive information unavailable");
        check(!find('[data-view="speed"], [data-view="sandboxes"]'), "Unsupported Linux tools");
        result.linuxStorage = true;
      } else {
        await wait(() => find(".app-row-main"), "App preview unavailable");
        check(!find(".app-row-main").disabled && !find(".app-size").textContent.includes("KB"), "App preview not interactive");
        find(".app-row-main").click();
        await wait(() => find(".uninstall-layout .panel .btn"), "App details unavailable");
        check(find(".uninstall-layout .panel .btn").disabled, "Uninstall before validation");
        await wait(() => !find(".uninstall-layout .panel .btn").disabled, "Uninstall did not unlock after validation");
        find(".disk-workspace-tabs button", 1).click();
        await wait(() => find(".su-row input"), "Startup preview unavailable");
        check(!find(".su-row input").disabled, "Startup preview locked");
        find(".su-row input").click();
        await delay(2100);
        check(find(".su-row input").checked, "Selection lost after task inventory");
        result.previews = true;
      }
      find(".main-tab").click();
      await delay(500);
      const before = calls.length;
      await delay(6000);
      result.hiddenRequests = calls.length - before;
      check(!result.hiddenRequests, "Hidden panels still polling");
    } catch (err) { errors.push(err.message); }
    document.body.dataset.smoke = btoa(unescape(encodeURIComponent(JSON.stringify({ result, errors, calls: calls.slice(0, 30) }))));
  });
}

const html = (await readFile(join(dist, "index.html"), "utf8"))
  .replace('<script type="module"', '<script src="/fixture.js"></script><script type="module"');
const mime = { css: "text/css", js: "text/javascript", woff2: "font/woff2" };
const server = createServer(async (req, res) => {
  try {
    if (req.url === "/") return res.writeHead(200, { "content-type": "text/html" }).end(html);
    if (req.url === "/fixture.js") return res.writeHead(200, { "content-type": mime.js }).end("("+fixture.toString()+")(" + (process.argv[3] === "linux") + ")");
    if (!/^\/assets\/[\w.-]+\.(css|js|woff2)$/.test(req.url)) throw Error("unavailable");
    const body = await readFile(join(dist, req.url));
    res.writeHead(200, { "content-type": mime[req.url.split(".").pop()] }).end(body);
  } catch { res.writeHead(404).end(); }
});
const profile = await mkdtemp(join(tmpdir(), "env-tools-fixture-"));
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const child = spawn(browser, ["--headless=new", "--disable-gpu", "--disable-background-networking",
    "--disable-extensions", "--disable-sync", "--no-first-run", "--disable-component-update",
    "--user-data-dir=" + profile, process.argv[3] === "linux"
      ? "--user-agent=Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0"
      : "--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0",
    "--virtual-time-budget=120000", "--dump-dom", "http://127.0.0.1:" + server.address().port + "/"],
    { windowsHide: true, timeout: 60000 });
  let dom = "", logs = "";
  child.stdout.on("data", b => { dom += b; });
  child.stderr.on("data", b => { logs = (logs + b).slice(-1000); });
  const [code] = await once(child, "close");
  const report = dom.match(/data-smoke="([^"]+)"/)?.[1];
  assert.ok(code === 0 && report, "Browser did not complete the test. " + logs + dom.slice(-400));
  const data = JSON.parse(Buffer.from(report, "base64"));
  console.log(data);
  assert.deepEqual(data.errors, []);
  assert.equal(data.result.accounts, true);
  assert.equal(process.argv[3] === "linux" ? data.result.linuxStorage : data.result.previews, true);
} finally {
  server.close();
  if (resolve(dirname(profile)) === resolve(tmpdir()) && basename(profile).startsWith("env-tools-fixture-")) {
    await rm(profile, { recursive: true, maxRetries: 4, retryDelay: 250 });
  }
}
