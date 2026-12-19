# ZCode 桌面版安装/更新 (Windows)
# 用法: setup_zcode.ps1              # 安装或更新到官方最新版
#
# 说明：
#   ZCode 是智谱的桌面应用（Electron/NSIS 安装包），无 CLI 安装器。
#   最新版从官网 https://zcode.z.ai/cn 首页的下载链接解析（无独立
#   latest 端点），按 semver 取最大；已装版本读卸载注册表
#   （HKCU/HKLM Uninstall 下 DisplayName = "ZCode x.y.z"）。
#   静默安装走 NSIS /S；ZCode 正在运行时安装器可能静默失败，脚本
#   下载、检查安装包后请求正常退出；窗口未关闭时保留会话并报告失败。
#   代理：官网与 CDN 国内直连可达，脚本内 web 请求一律直连。

[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path

$envtoolsVersionFile = Join-Path $dir '..\..\VERSION'
if (Test-Path $envtoolsVersionFile) {
    $envtoolsVersion = Get-Content $envtoolsVersionFile -TotalCount 1 -ErrorAction SilentlyContinue
    if ($envtoolsVersion) { Write-Host "Env-Tools v$($envtoolsVersion.Trim())" }
}

$logDir = Join-Path $dir 'log'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$log = Join-Path $logDir 'setup.log'

function Log($msg) {
    $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $msg"
    $line | Out-File $log -Append -Encoding utf8
    Write-Host $line
}

[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
[System.Net.WebRequest]::DefaultWebProxy = $null

# --- 已装版本：卸载注册表（HKCU 优先，回退 HKLM 64/32）-------------------------
function Get-InstalledZcode {
    foreach ($root in @(
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
    )) {
        if (-not (Test-Path $root)) { continue }
        foreach ($key in Get-ChildItem $root -ErrorAction SilentlyContinue) {
            $props = Get-ItemProperty $key.PSPath -ErrorAction SilentlyContinue
            if ($props.DisplayName -match '^ZCode\s+\d') {
                if ($props.DisplayVersion) { return $props.DisplayVersion.Trim() }
            }
        }
    }
    return $null
}

# --- 最新版本：官网首页解析 windows-x64 下载链接，按 semver 取最大 ---------------
function Get-LatestZcode {
    try {
        $html = (Invoke-WebRequest -Uri 'https://zcode.z.ai/cn' -UseBasicParsing -MaximumRedirection 5).Content
        if ($html -is [byte[]]) { $html = [System.Text.Encoding]::UTF8.GetString($html) }
        $best = $null
        foreach ($m in [regex]::Matches($html, 'ZCode-(\d+\.\d+\.\d+)-win-x64\.exe')) {
            $v = $m.Groups[1].Value
            if (-not $best -or ([version]$v -gt [version]$best)) { $best = $v }
        }
        return $best
    } catch {
        return $null
    }
}

function Invoke-ZcodeUpdate([string]$Version, [string]$Installer) {
    $url = "https://cdn-zcode.z.ai/zcode/electron/releases/$Version/windows-x64/ZCode-$Version-win-x64.exe"
    Log "下载安装包: $url"
    $ProgressPreference = 'SilentlyContinue'
    Invoke-WebRequest -Uri $url -OutFile $Installer -UseBasicParsing -ErrorAction Stop
    # A proxy may return an HTML error page with status 200.
    $file = [IO.File]::OpenRead($Installer)
    try {
        if ($file.ReadByte() -ne 0x4d -or $file.ReadByte() -ne 0x5a) { throw '下载内容不是 Windows 可执行文件' }
    } finally { $file.Dispose() }

    $running = @(Get-Process -Name 'ZCode' -ErrorAction SilentlyContinue)
    if ($running.Count) {
        Log '安装包已下载，正在请求 ZCode 正常退出 ...'
        foreach ($process in $running) {
            if ($process.MainWindowHandle) { [void]$process.CloseMainWindow() }
        }
        for ($i=0; $i -lt 10 -and (Get-Process -Name 'ZCode' -ErrorAction SilentlyContinue); $i++) {
            Start-Sleep -Seconds 1
        }
        if (Get-Process -Name 'ZCode' -ErrorAction SilentlyContinue) { throw '请保存工作并退出 ZCode，随后重试更新' }
    }

    $process = Start-Process -FilePath $Installer -ArgumentList '/S' -Wait -PassThru -ErrorAction Stop
    if ($process.ExitCode -ne 0) { throw "安装器退出码 $($process.ExitCode)" }
    # An old uninstall entry can survive for most of an asynchronous update.
    for ($i = 0; $i -lt 60; $i++) {
        $after = Get-InstalledZcode
        if ($after -and $after -match '^\d+\.\d+\.\d+(?:\.\d+)?$' -and [version]$after -ge [version]$Version) {
            return $after
        }
        Start-Sleep -Seconds 3
    }
    throw "安装后未检测到目标版本 $Version，注册表版本为 '$after'"
}

Log '=== zcode setup start ==='
$before = Get-InstalledZcode
$beforeText = if ($before) { $before } else { '未安装' }
Log "当前版本: $beforeText"

Log '查询最新版本 (zcode.z.ai) ...'
$latest = Get-LatestZcode
if (-not $latest) {
    Log 'ERROR: 无法从官网解析最新版本（离线或页面结构变化）'
    exit 1
}
if ($before -and ([version]$before -ge [version]$latest)) {
    Log "已是最新 ($before)，跳过安装"
    Log '=== zcode setup done ==='
    exit 0
}
Log "准备安装/更新: $beforeText -> $latest"

$installer = Join-Path $env:TEMP ("ZCode-$latest-" + [guid]::NewGuid().ToString('N') + '.exe')
try {
    $after = Invoke-ZcodeUpdate $latest $installer
    Log "完成: $beforeText -> $after"
    Log '=== zcode setup done ==='
} catch {
    Log "ERROR: 更新失败 - $($_.Exception.Message)"
    exit 1
} finally {
    if (Test-Path -LiteralPath $installer) {
        Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue
    }
}
