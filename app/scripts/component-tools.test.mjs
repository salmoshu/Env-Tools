import test from "node:test";
import assert from "node:assert/strict";
import { installTarget, installScope } from "../electron/installTarget.js";
import { detectLinux, targetError, distroNames, supportedComponent, wslScriptSpec } from "../electron/componentTools.js";

test("原生 Linux 在同一交互式 shell 探测组件，不调用 WSL", async () => {
  const result = await detectLinux("", async (command, args) => {
    assert.equal(command, "bash");
    assert.equal(args[0], "-ic");
    return { stdout: "banner v1.2.3\nENVTOOLS:node:v22.15.4\nENVTOOLS:npm:10.1.0\nENVTOOLS:kimi:\nENVTOOLS:codex:codex-cli 1.0.4\nENVTOOLS:sshd:yes\nENVTOOLS:done:yes\n" };
  });
  assert.deepEqual(result.components, {
    node: "22.15.4", npm: "10.1.0", kimi: null, codex: "1.0.4", entire: null, openssh: true, kdesk: false, zcode: null,
  });
  assert.equal(installScope(installTarget({ command: "bash" }, "linux")), "linux");
  assert.equal((await detectLinux("Debian", async command => {
    assert.equal(command, "wsl.exe");
    return { error: "timeout" };
  })).ok, false);
});

test("组件管理不能跨平台或跨绑定发行版执行", () => {
  assert.equal(targetError("linux", "linux"), "");
  assert.ok(targetError("linux", "windows"));
  assert.ok(targetError("win32", "linux"));
  assert.ok(targetError("win32", "wsl", ""));
  assert.ok(targetError("win32", "wsl", "A", "B"));
  assert.equal(targetError("win32", "wsl", "A", "A"), "");
  for (const bad of ["zcode", "kdesk", "all", "", "unknown", "a b", {}]) {
    assert.equal(supportedComponent(bad, "linux"), false);
  }
  assert.ok(supportedComponent("zcode", "windows"));
  assert.ok(supportedComponent("openssh", "wsl"));
});

test("wslpath 参数保留空格、引号、非 ASCII 字符，转换失败与未选发行版分别报告", async () => {
  const script = String.raw`E:\工具目录\Mike's Folder\setup.sh`;
  const output = "/mnt/e/工具目录/Mike's Folder/setup.sh";
  const spec = await wslScriptSpec(script, ["nodejs"], "Ubuntu 测试", async (exe, args) => {
    assert.equal(exe, "wsl.exe");
    assert.deepEqual(args, ["-d", "Ubuntu 测试", "--exec", "wslpath", "-a", "-u", script]);
    return { stdout: output + "\r\n" };
  });
  assert.deepEqual(spec.args.slice(-2), [output, "nodejs"]);
  assert.equal(installTarget(spec, "win32").distro, "Ubuntu 测试");
  assert.match((await wslScriptSpec(script, [], "")).error, /distro/);
  for (const bad of [{ error: "timeout" }, { stdout: "not absolute" }, { stdout: "/a\n/b" }]) {
    assert.match((await wslScriptSpec(script, [], "Debian", async () => bad)).error, /wslpath/);
  }
  for (const enc of ["utf16le", "utf8"]) {
    assert.deepEqual(distroNames(Buffer.from("发行版 A\r\nDebian\r\n", enc)), ["发行版 A", "Debian"]);
  }
});
