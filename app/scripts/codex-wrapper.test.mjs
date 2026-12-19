// Run real wrapper templates against an inert program in a private profile.
// No real Codex process, credential or package-manager location is used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const win = process.platform === "win32";
const template = join(root, win ? "windows" : "linux", "ai-tools/codex-profile");

function run(command, args, options) {
  const result = spawnSync(command, args, { windowsHide: true, encoding: "utf8", timeout: 25000, ...options });
  if (result.error) throw result.error;
  return result;
}

function gitBash() {
  const candidates = run("where.exe", ["git.exe"]).stdout.trim().split(/\r?\n/);
  const bash = candidates.map(file => resolve(dirname(file), "..", "bin/bash.exe")).find(existsSync);
  assert.ok(bash, "Git Bash is required to check the Windows Bash wrapper");
  return bash;
}

test("Codex 包装器读取指定账号、保留显式覆盖并拒绝损坏的登记表", async () => {
  const dir = await mkdtemp(join(tmpdir(), "envtools-codex-"));
  const home = join(dir, "profile space");
  const config = join(home, ".config", "ai-usage-monitor");
  const registry = join(config, "codex-accounts.json");
  const opts = { cwd: dir, env: { ...process.env, HOME: home, USERPROFILE: home, CDPATH: dir } };
  for (const key of Object.keys(opts.env)) {
    if (/^(CODEX_|BASH_ENV$|ENV$)/i.test(key)) delete opts.env[key];
  }
  try {
    await mkdir(config, { recursive: true });
    await writeFile(registry, JSON.stringify({ accounts: [{ id: "work" }], active: "work" }));
    const resolver = "codex-resolve.cjs";
    await copyFile(join(template, resolver), join(dir, resolver));
    await writeFile(join(dir, "record.cjs"), "console.log(JSON.stringify([process.env.CODEX_HOME,...process.argv.slice(2)]));process.exitCode=37;");
    const fake = join(dir, "test cli");
    await writeFile(fake, '#!/usr/bin/env bash\nexec node record.cjs "$@"\n', { mode: 0o755 });
    const cli = fake + ".cmd";
    await writeFile(cli, "@echo off\r\nnode record.cjs %*\r\nexit /b %ERRORLEVEL%\r\n");
    const script = name => readFile(join(template, name), "utf8");
    const commandLine = ["sample", "two words"];
    const launchers = [];
    await writeFile(join(dir, "codex"), (await script("codex")).replace("__CODEX_REAL_SHIM__", "'" + fake.replaceAll("'", "'\\''") + "'"));
    launchers.push(() => run(win ? gitBash() : "/bin/bash", ["--noprofile", "--norc", "./codex", ...commandLine], opts));
    if (win) {
      await writeFile(join(dir, "codex.cmd"), (await script("codex.cmd")).replace("__CODEX_REAL_SHIM__", cli));
      await writeFile(join(dir, "codex.ps1"), (await script("codex.ps1")).replace("__CODEX_REAL_SHIM__", cli.replaceAll("'", "''")));
      launchers.push(() => run(process.env.ComSpec || "cmd.exe", ["/d", "/v:off", "/c", 'codex.cmd sample "two words"'],
        { ...opts, windowsVerbatimArguments: true }));
      launchers.push(() => run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "./codex.ps1", ...commandLine], opts));
    }
    const check = expected => {
      for (const launch of launchers) {
        const result = launch();
        assert.equal(result.status, 37, result.stderr || result.stdout);
        assert.deepEqual(JSON.parse(result.stdout), [expected, ...commandLine]);
      }
    };
    check(join(config, "codex-accounts", "work"));
    opts.env.CODEX_HOME = join(dir, "explicit profile");
    await writeFile(registry, "{broken");
    check(opts.env.CODEX_HOME);
    delete opts.env.CODEX_HOME;
    for (const launch of launchers) {
      const result = launch();
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /cannot parse/);
      assert.equal(result.stdout.trim(), "");
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
