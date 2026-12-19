const { execFile } = require("node:child_process");

function semver(text) {
  return String(text || "").match(/[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?/)?.[0] || null;
}

function run(command, args, timeout = 20000) {
  return new Promise(resolve => {
    execFile(command, args, { timeout, windowsHide: true, encoding: "utf8" }, (error, stdout) => {
      resolve(error ? { error: error.message } : { stdout });
    }).stdin?.end();
  });
}

function targetError(platform, environment, distro, fixedDistro) {
  if (platform === "linux" && environment === "linux") return "";
  if (platform === "win32" && environment === "windows") return "";
  if (platform === "win32" && environment === "wsl") {
    if (!distro) return "no WSL distro configured";
    if (fixedDistro && fixedDistro !== distro) return "WSL launcher is bound to " + fixedDistro;
    return "";
  }
  return "unsupported component environment";
}

function supportedComponent(component, environment) {
  return ["kimi", "codex", "entire", "nodejs", "openssh"].includes(component)
    || (environment === "windows" && ["kdesk", "zcode"].includes(component));
}

// One shell per target loads NVM/PATH once. Mark output to ignore startup banners.
// No path, component name or distro from the renderer becomes shell code.
const probe = `
for tool in kimi codex entire node npm; do
  value=$("$tool" --version 2>&1) || value=''
  printf '\\nENVTOOLS:%s:%s\\n' "$tool" "$value"
done
if command -v sshd >/dev/null || [ -x /usr/sbin/sshd ] || [ -x /sbin/sshd ]; then
  printf '\\nENVTOOLS:sshd:yes\\n'
fi
printf '\\nENVTOOLS:done:yes\\n'
`;

async function detectLinux(distro, execute = run) {
  const result = distro
    ? await execute("wsl.exe", ["-d", distro, "--exec", "bash", "-ic", probe])
    : await execute("bash", ["-ic", probe]);
  if (result.error) return { ok: false, error: result.error };
  const fields = {};
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = line.match(/^ENVTOOLS:(kimi|codex|entire|node|npm|sshd|done):(.*)$/);
    if (match) fields[match[1]] = match[2];
  }
  if (fields.done !== "yes") return { ok: false, error: "component probe did not finish" };
  const components = { openssh: fields.sshd === "yes", kdesk: false, zcode: null };
  for (const tool of ["kimi", "codex", "entire", "node", "npm"]) components[tool] = semver(fields[tool]);
  return { ok: true, components };
}

async function wslScriptSpec(script, args, distro, execute = run) {
  if (!distro) return { error: "no WSL distro configured" };
  const conversion = await execute("wsl.exe", ["-d", distro, "--exec", "wslpath", "-a", "-u", script], 15000);
  const linuxPath = String(conversion.stdout || "").replace(/[\r\n]+$/, "");
  if (conversion.error || !linuxPath.startsWith("/") || /[\0\r\n]/.test(linuxPath)) {
    return { error: `wslpath failed in ${distro} for ${script}${conversion.error ? " · " + conversion.error : ""}` };
  }
  return {
    command: "wsl.exe",
    args: ["-d", distro, "--exec", "bash", "-ic", 'exec bash "$1" "${@:2}"', "env-tools-install", linuxPath, ...args],
  };
}

function distroNames(bytes) {
  const raw = bytes.toString(bytes.includes(0) ? "utf16le" : "utf8");
  return raw.replace(/^\uFEFF/, "").split("\n").map(line => line.trim()).filter(Boolean);
}

module.exports = { semver, targetError, supportedComponent, detectLinux, wslScriptSpec, distroNames };
