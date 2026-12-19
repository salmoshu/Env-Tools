# Env-Tools 桌面应用（Windows）启动脚本
#
# 默认使用随包分发的 Rust 后端。通过目标选择器查看 WSL 日志时无需在发行版
# 部署仓库。只有 -UseWsl 才会从指定仓库启动该发行版内已编译的后端。
#
# 用法：
#   .\Start-EnvTools.ps1                      # 原生模式（推荐）
#   .\Start-EnvTools.ps1 -UseWsl              # 配额数据由 WSL 侧引擎读取
#   .\Start-EnvTools.ps1 -UseWsl -Distro Ubuntu-22.04 -WslRepo "~/my/Env-Tools"

param(
    [switch]$UseWsl,
    [string]$Distro = "",
    [string]$WslRepo = "~/Env-Tools"
)

$ErrorActionPreference = "Stop"

$exe = Join-Path $PSScriptRoot "Env-Tools.exe"
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    Write-Error "Env-Tools.exe not found next to this script."
    exit 1
}

$env:ELECTRON_RUN_AS_NODE = $null
if (-not $UseWsl) {
    Write-Host "Starting Env-Tools (native mode: bundled Rust backend)"
    Start-Process -FilePath $exe -WorkingDirectory $PSScriptRoot
    exit 0
}

if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) {
    Write-Error "WSL is not installed. Use native mode (without -UseWsl) or install WSL."
    exit 1
}

# Windows PowerShell 5.1 默认可能使用本地代码页解码原生命令输出。
$oldEncoding = [Console]::OutputEncoding
$oldWslUtf8 = $env:WSL_UTF8
try {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $env:WSL_UTF8 = '1'
    if (-not $Distro) {
        $list = (wsl.exe --list --quiet 2>$null) -replace "`0", "" | ForEach-Object { $_.Trim() } | Where-Object { $_ -and $_ -notmatch '^docker-desktop(?:-data)?$' }
        if (-not $list) {
            Write-Error "No WSL distro found. Choose an installed distribution or use native mode."
            exit 1
        }
        $Distro = $list | Select-Object -First 1
    }

    # 展开 WSL 侧的 ~（wslpath 不会展开带引号的 tilde，需先读取 $HOME）
    if ($WslRepo -eq "~" -or $WslRepo.StartsWith("~/")) {
        $wslHome = (wsl.exe -d $Distro --exec printenv HOME | Out-String).Trim() -replace "`0", ""
        if ($LASTEXITCODE -ne 0 -or !$wslHome.StartsWith('/')) { throw "Cannot read HOME in '$Distro'." }
        $WslRepo = $wslHome + $WslRepo.Substring(1)
    }
    $WslRepo = $WslRepo.TrimEnd('/')

    # Windows 路径只转换一次。参数直接传给可执行文件，保留中文、空格及引号。
    if ($WslRepo -match '^[a-zA-Z]:[\\/]') {
        $WslRepo = (wsl.exe -d $Distro --exec wslpath -a -u $WslRepo | Out-String).Trim() -replace "`0", ""
        if ($LASTEXITCODE -ne 0) { throw "wslpath failed for distribution '$Distro'." }
    }
    if (!$WslRepo.StartsWith('/')) { throw "Use an absolute path for -WslRepo." }
    $script = "$WslRepo/app/backend-rs/Cargo.toml"
    wsl.exe -d $Distro --exec test -f $script
    if ($LASTEXITCODE -ne 0) { throw "Env-Tools repo anchor not found at '$script' in '$Distro'." }
    wsl.exe -d $Distro --exec test -x "$WslRepo/app/backend-rs/target/release/env-tools-api"
    if ($LASTEXITCODE -ne 0) { throw "Build the WSL backend first with cargo build --locked --release in app/backend-rs." }
} finally {
    [Console]::OutputEncoding = $oldEncoding
    $env:WSL_UTF8 = $oldWslUtf8
}

$env:AI_USAGE_MONITOR_BACKEND = "wsl"
$env:AI_USAGE_MONITOR_WSL_DISTRO = $Distro
$env:ENV_TOOLS_WSL_REPO_MARK = $script

Write-Host "Starting Env-Tools (WSL mode: distro=$Distro, script=$script)"
Start-Process -FilePath $exe -WorkingDirectory $PSScriptRoot
