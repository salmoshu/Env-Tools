# Node.js 环境部署 (Windows)
# - Node.js >= 18 且 npm >= 8 可用时跳过
# - 优先使用 winget 安装 OpenJS.NodeJS.LTS
# - 无 winget 时回退为便携版：下载官方 LTS zip 解压到 <project>\runtime 并写入用户 PATH
# 需要管理员权限运行（由 scripts/setup.ps1 统一提权）。

$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $dir 'runtime-check.ps1')

$envtoolsVersionFile = Join-Path $dir '..\..\VERSION'
if (Test-Path $envtoolsVersionFile) {
    $envtoolsVersion = Get-Content $envtoolsVersionFile -TotalCount 1 -ErrorAction SilentlyContinue
    if ($envtoolsVersion) { Write-Host "Env-Tools v$($envtoolsVersion.Trim())" }
}

$logDir = Join-Path $dir 'log'
$runtimeDir = Join-Path $dir 'runtime'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$log = Join-Path $logDir 'setup.log'

function Log($msg) {
    $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $msg"
    $line | Out-File $log -Append -Encoding utf8
    Write-Host $line
}

# 让 winget 新装的 node 在当前会话中立即可用
function Update-SessionPath {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = "$machine;$user"
}

function Get-NodeVersion {
    Update-SessionPath
    return Get-NodeRuntime
}

Log '=== nodejs setup start ==='

$version = Get-NodeVersion
if ($version) {
    Log "node 已安装 ($version)，跳过部署"
    Log '=== nodejs setup done ==='
    exit 0
}

# --- 方案一：winget ---------------------------------------------------------
$winget = Get-Command winget -ErrorAction SilentlyContinue
if ($winget) {
    Log '使用 winget 安装 OpenJS.NodeJS.LTS ...'
    & winget install --id OpenJS.NodeJS.LTS -e --silent --accept-source-agreements --accept-package-agreements
    Log "winget exit=$LASTEXITCODE"
    $version = Get-NodeVersion
    if ($version) {
        Log "node 安装完成 ($version)"
        Log '=== nodejs setup done ==='
        exit 0
    }
    Log 'winget 安装后仍缺少可用的 Node.js >= 18 或 npm >= 8，回退到便携版部署'
} else {
    Log '未找到 winget，使用便携版部署'
}

# --- 方案二：官方 LTS 便携版 -------------------------------------------------
try {
    Log '查询 nodejs.org 最新 LTS 版本 ...'
    $index = Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json' -UseBasicParsing
    $lts = $index | Where-Object { $_.lts } | Select-Object -First 1
    if (-not $lts) { throw 'index.json 中没有 LTS 版本' }
    $ver = $lts.version
    if ($ver -notmatch '^v\d+\.\d+\.\d+$') { throw '无效的 LTS 版本号' }
    $zipName = "node-$ver-win-x64.zip"
    $stage = Join-Path $dir ('.node-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $stage | Out-Null
    $zipPath = Join-Path $stage $zipName
    $url = "https://nodejs.org/dist/$ver/$zipName"

    Log "下载 $url"
    Invoke-WebRequest -Uri $url -OutFile $zipPath -UseBasicParsing

    $hashList = (Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/$ver/SHASUMS256.txt").Content
    if ($hashList -is [byte[]]) { $hashList = [Text.Encoding]::UTF8.GetString($hashList) }
    $pattern = '(?m)^([a-fA-F0-9]{64})[ \t]+' + [regex]::Escape($zipName) + '\r?$'
    if ($hashList -notmatch $pattern -or (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash -ne $Matches[1]) {
        throw 'Node.js 下载包摘要不匹配'
    }
    Expand-Archive -LiteralPath $zipPath -DestinationPath $stage
    $candidate = Join-Path $stage "node-$ver-win-x64"
    $runtime = Get-NodeRuntime (Join-Path $candidate 'node.exe') (Join-Path $candidate 'npm.cmd')
    if (!$runtime -or !$runtime.StartsWith("node $ver,")) { throw '便携包试运行失败' }
    $previous = Join-Path $stage 'previous'
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if (Test-Path -LiteralPath $runtimeDir) {
        $existing = Get-Item -LiteralPath $runtimeDir
        if (!$existing.PSIsContainer -or $existing.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "不替换链接或非目录 $runtimeDir"
        }
        Move-Item -LiteralPath $runtimeDir -Destination $previous
    }
    $moved = $false
    $pathChanged = $false
    try {
        Move-Item -LiteralPath $candidate -Destination $runtimeDir
        $moved = $true
        $remaining = @($userPath -split ';' | Where-Object { $_ -and $_ -ne $runtimeDir })
        [Environment]::SetEnvironmentVariable('Path', ((@($runtimeDir) + $remaining) -join ';'), 'User')
        $pathChanged = $true
        $version = Get-NodeVersion
        if (!$version) { throw '新终端仍无法使用 Node.js 和 npm，请检查系统 Path 中是否有旧版本遮挡' }
    } catch {
        if ($pathChanged) { [Environment]::SetEnvironmentVariable('Path', $userPath, 'User') }
        if ($moved) { Move-Item -LiteralPath $runtimeDir -Destination $candidate }
        if (Test-Path -LiteralPath $previous) { Move-Item -LiteralPath $previous -Destination $runtimeDir }
        throw
    }
    Remove-Item -LiteralPath $zipPath -Force
    # Keep the previous runtime, including any global npm packages, until the
    # user has verified the replacement.
    if (Test-Path -LiteralPath $previous) { Log "旧运行时保留在 $previous" }
    else { Remove-Item -LiteralPath $stage }
    Log "便携版部署完成 ($version)，位置 $runtimeDir"
    Log '=== nodejs setup done ==='
    exit 0
} catch {
    Log "ERROR: 便携版部署失败 - $($_.Exception.Message)"
    Log '=== nodejs setup aborted ==='
    exit 1
}
