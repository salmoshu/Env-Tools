const { execFile } = require("node:child_process");
const path = require("node:path");
const { promisify } = require("node:util");
const runFile = promisify(execFile);

// Windows has no per-name URI for desktop apps. Only opening the page is
// required. If filtering is unavailable, the user can still search manually.
async function openInstalledApps(name, shell, run = runFile) {
  await shell.openExternal("ms-settings:appsfeatures");
  const query = typeof name === "string" ? name.trim() : "";
  if (!query || query.length > 512 || /[\x00-\x1f]/.test(query)) return false;

  try {
    const powershell = path.win32.join(process.env.SystemRoot || "C:\\Windows",
      "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    await run(powershell, [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned",
      "-File", path.join(__dirname, "filter-installed-apps.ps1"),
    ], {
      windowsHide: true,
      timeout: 15000,
      // Registry display names are untrusted data. Keep them out of the command line.
      env: { ...process.env, ENV_TOOLS_INSTALLED_APP: query },
    });
    return true;
  } catch {
    return false;
  }
}

module.exports = { openInstalledApps };
