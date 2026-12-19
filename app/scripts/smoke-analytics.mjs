// Run the actual Linux API in a fresh, offline user profile. Never request
// /usage, reset a quota, touch an installed app or use the current user's data.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

assert.equal(process.platform, "linux", "Requires an isolated Linux home without Windows/WSL discovery");
const binary = resolve(process.argv[2] || "app/backend-rs/target/release/env-tools-api");
const root = await mkdtemp(join(tmpdir(), "env-tools-analytics-"));
const cache = join(root, ".cache/ai-usage-monitor");
const pi = join(root, ".pi/agent/sessions/project/log.jsonl");
const kimi = join(root, ".kimi-code/sessions/mixed/wire.jsonl");
const timestamp = Math.floor(Date.now() / 1000) - 5;
const line = value => JSON.stringify(value) + "\n";
const message = (accountId, input) => line({
  type: "message", timestamp: timestamp * 1000,
  message: { role: "assistant", provider: "openai-codex", model: "example", accountId,
    usage: { input, output: 0 }, content: [{ type: "text", text: "p".repeat(2400) }] },
});
const count = 2100;
const tail = message("second", 30);
const scope = "scope=local";
const weekly = "quota/history/weekly?agent=codex&account_id=archived&range=all&" + scope;
const rolling = id => "analytics/rolling?agent=codex&seconds=3600&account_id=" + id;
const sessions = agent => "analytics?range=all&page=1&agent=" + agent;
const timings = {};
const registry = join(root, ".config/ai-usage-monitor/codex-accounts.json");
const changeAccount = active => writeFile(registry, JSON.stringify({ active, accounts: [{ id: "work" }, { id: "second" }] }));
const week = 7 * 86400;
// Monday in UTC. Use completed periods even when the test runs during a rollover.
const monday = Math.floor((timestamp - 4 * 86400) / week) * week + 4 * 86400;
let beforeArchive;

async function withApi(run) {
  const token = randomUUID();
  const server = spawn(binary, ["--port", "0", "--token", token, "--idle-exit-secs", "30"], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: "/usr/bin:/bin", HOME: root, USERPROFILE: root, TZ: "UTC", TMPDIR: root,
      XDG_CACHE_HOME: join(root, ".cache"), XDG_CONFIG_HOME: join(root, ".config"),
      XDG_DATA_HOME: join(root, ".local/share"), ENVTOOLS_DATA_DIR: join(root, "disk"),
    },
  });
  const done = once(server, "close");
  let logs = "";
  server.stderr.on("data", data => { logs = (logs + data).slice(-1500); });
  const timeout = setTimeout(() => server.kill(), 30000);
  try {
    let partial = "";
    const base = await Promise.race([
      new Promise(resolve => server.stdout.on("data", bytes => {
        partial += bytes;
        const port = partial.match(/^LISTENING (\d+)\r?\n/m)?.[1];
        if (port) resolve("http://127.0.0.1:" + port + "/api/");
      })),
      done.then(() => { throw Error("Backend exited before startup. " + logs); }),
    ]);
    const api = async (path, body) => {
      const response = await fetch(base + path, {
        headers: { "x-env-token": token, "content-type": "application/json" },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15000),
      });
      assert.ok(response.ok, path + " " + response.status);
      const result = await response.json();
      assert.equal(result.ok, true, path + " " + (result.error || result.reason || ""));
      return result;
    };
    assert.equal((await api("health")).service, "env-tools-api");
    await run(api);
  } finally {
    clearTimeout(timeout);
    if (server.exitCode === null && !server.signalCode) server.kill();
    await done;
  }
}

try {
  for (const dir of [dirname(kimi), dirname(pi), dirname(registry), cache]) await mkdir(dir, { recursive: true });
  await changeAccount("work");
  await writeFile(kimi, [["kimi-for-coding", 100], ["zai/glm-5.3-flash", 200], ["deepseek/deepseek-v4-flash", 50]]
    .map(([model, inputOther]) => line({ type: "usage.record", usageScope: "turn", time: timestamp, model, usage: { inputOther } })).join(""));
  await writeFile(pi, line({ type: "session", version: 3, id: "pi-native", cwd: "/tmp/PiProject" })
    + message("work", 10).repeat(count) + message(undefined, 20) + tail.slice(0, 40));
  const bytes = (await stat(pi)).size;
  assert.ok(bytes > 4 * 1024 * 1024);
  await withApi(async api => {
    const begin = performance.now();
    const mixed = (await api(sessions("kimi"))).analytics;
    timings.firstReportMs = Math.round(performance.now() - begin);
    assert.equal(mixed.session_total, 350);
    assert.equal(mixed.sessions[0].models.length, 3);
    const report = (await api(sessions("pi"))).analytics;
    assert.equal(report.sessions[0].session_id, "pi-native");
    assert.equal(report.sessions[0].project, "PiProject");
    assert.equal(report.session_total, count * 10 + 20);
    const live = await api("analytics/rate?agent=pi&active=1");
    assert.equal(live.rate.latest_sessions[0].cli, "pi");
    const work = await api(rolling("work"));
    assert.equal(work.tokens, count * 10);
    assert.equal(work.unassignedTokens, 20);
    assert.equal(work.coverageComplete, false);
    assert.equal((await api(rolling("second"))).tokens, 0);
    for (let i = 7; i > 0; --i) {
      for (const [window, total] of [[18000, 240000], [week, 1500000]]) {
        for (const pct of [0, 10, 20]) {
          const elapsed = pct * 60;
          const row = { provider: "codex", scope: "local", account: "archived", plan: "example",
            at: monday - week * i + 43200 + elapsed, window, elapsed, pct, tokens: total * pct / 100, complete: true };
          assert.equal((await api("quota/history/record", row)).recorded, true);
          assert.equal((await api("quota/history/record", row)).recorded, false);
        }
      }
    }
    const weeks = (await api(weekly)).weeks;
    const fullWeeks = weeks.filter(w => w.plan === "example");
    assert.equal(fullWeeks.length, 7);
    for (const w of fullWeeks) {
      assert.equal(w.five_hour.total, 240000);
      assert.equal(w.seven_day.total, 1500000);
    }
    beforeArchive = fullWeeks;
    const start = performance.now();
    assert.deepEqual((await api(weekly)).weeks, weeks);
    timings.repeatedWeekMs = Math.round(performance.now() - start);
  });
  const file = join(cache, "quota-history.jsonl");
  assert.equal((await readFile(file, "utf8")).trim().split("\n").length, 42);
  await rename(file, join(cache, "quota-history.archive.jsonl"));
  await changeAccount("second");
  await appendFile(pi, tail.slice(40));
  await withApi(async api => {
    const page = (await api(sessions("pi"))).analytics;
    assert.equal(page.session_total, count * 10 + 50, "Restart must complete only the pending record");
    assert.equal((await api(rolling("work"))).tokens, count * 10);
    assert.equal((await api(rolling("second"))).tokens, 30);
    assert.equal((await api(rolling("default"))).tokens, 0);
    const history = await api("quota/history/accounts?" + scope);
    assert.deepEqual(history.accounts, [{ key: "codex", account_id: "archived" }]);
    assert.deepEqual((await api(weekly)).weeks.filter(w => w.plan === "example"), beforeArchive);
    assert.deepEqual((await api("quota/history/accounts?scope=aggregate")).accounts, []);
    console.log({ bytes, mixedKimi: 350, piTokens: page.session_total, archivedWeeks: 7, ...timings });
  });
} finally {
  if (dirname(root) === resolve(tmpdir()) && basename(root).startsWith("env-tools-analytics-")) {
    await rm(root, { recursive: true, force: true });
  }
}
