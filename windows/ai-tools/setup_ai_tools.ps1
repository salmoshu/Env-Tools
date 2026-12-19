# AI CLI 工具安装/更新 (Windows)
# 用法:
#   setup_ai_tools.ps1                  # 安装/更新全部工具
#   setup_ai_tools.ps1 --codex          # 仅 codex
#   setup_ai_tools.ps1 --kimi --codex   # 指定多个
#   setup_ai_tools.ps1 --entire         # 仅 entire
#   setup_ai_tools.ps1 --all            # 全部工具
#   setup_ai_tools.ps1 -Verbose         # 展开完整安装日志（默认折叠视图）
# 依赖 nodejs（npm），缺失时自动调用 ..\nodejs\setup_nodejs.ps1 安装。
#
# 输出约定（与 linux/ai-tools/setup_ai_tools.sh 行为对齐）：
#   交互终端下按安装对象（codex / kimi / entire）分条陈述，每个对象的
#   过程消息折叠为最新 3 行、原位刷新；-Verbose 或输出被重定向时退化为全量流式。
#   全部结束后打印一份安装简报（每个对象：安装/更新/已是最新/失败 + 版本变化）。
#
# 安装方式说明：
#   codex 走 npm 全局安装（装到 npm prefix -g，通常为 %AppData%\npm）。
#   Codex 安装或已是最新且校验成功后，在 %USERPROFILE%\.local\bin 安装受管多账号
#   wrapper（codex.cmd / codex.ps1 / Git Bash codex）与 codex-resolve.cjs；每次调用
#   重新读取 active 并注入 CODEX_HOME，显式 CODEX_HOME 始终优先，不读取凭证文件。
#   kimi 走官方原生安装器（irm https://code.kimi.com/kimi-code/install.ps1 | iex），
#   二进制装到 %USERPROFILE%\.kimi-code\bin（可用 KIMI_INSTALL_DIR 覆盖），与 npm 无关。
#   entire 走官方原生安装器（irm https://entire.com/install.ps1 | iex，Go 二进制，
#   同时装 entire.exe 与 git-remote-entire.exe），默认装到 %USERPROFILE%\.local\bin
#   并加入用户 PATH（检测到 Scoop 时改用 Scoop 安装），与 npm 无关。
#   npm 工具与 kimi/entire 原生安装作为多个 Job 并行执行；Job 只输出协议行
#   （LOG|<对象>|<文本> 与 RESULT|<对象>|<状态>|<前版本>|<后版本>），
#   由主线程按对象归集渲染。
#   若检测到 npm 全局残留的旧 kimi 副本，安装成功后自动卸载，避免双份并存互相遮蔽。
#   每个工具处理完后校验 PATH 实际解析的命令是否来自预期目录，被其他安装源
#   （如 IDE 自带 node 工作区）遮蔽时打 WARN——"装好了但 --version 仍是旧版"根因通常在此。

[CmdletBinding()]
param(
    [switch]$All,
    [switch]$Codex,
    [switch]$Kimi,
    [switch]$Entire
)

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

# 让新装的 node/npm 在当前会话中立即可用
function Update-SessionPath {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = "$machine;$user"
}

# PowerShell 5.1 默认不协商 TLS 1.2，访问 code.kimi.com 需要先启用（同官方 install.ps1）
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
# 系统代理（Clash/v2ray 等本地代理）对 code.kimi.com 会 TLS EOF，脚本内 web 请求一律直连
# （约定：kimi 接口默认不走代理）
[System.Net.WebRequest]::DefaultWebProxy = $null

. (Join-Path $dir '..\nodejs\runtime-check.ps1')
function Test-Npm {
    Update-SessionPath
    return [bool](Get-NodeRuntime -Npm (Get-NpmExe))
}

# 解析真实的 npm 可执行文件：优先取与 node.exe 同目录的 npm（绕过 PATH 中可能被其他
# 工具遮蔽/篡改的 npm 别名、函数或 .cmd shim——这类遮蔽会让 `npm prefix -g` 返回
# "Unknown command"、让 `npm install` 报 "Unknown command: pm"）。找不到时回退到 Get-Command。
function Get-NpmExe {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($nodeCmd -and $nodeCmd.Source) {
        $nodeDir = Split-Path $nodeCmd.Source
        foreach ($cand in @('npm.cmd', 'npm.ps1', 'npm')) {
            $p = Join-Path $nodeDir $cand
            if (Test-Path $p) { return $p }
        }
    }
    $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
    if ($npmCmd -and $npmCmd.Source) { return $npmCmd.Source }
    return $null
}

# prefix 是否像一个合法路径（避免出现 "Unknown command" 之类的噪声字符串被当成路径）
function Test-ValidPrefix($prefix) {
    if (-not $prefix) { return $false }
    $p = $prefix.Trim()
    if ($p -match 'unknown command') { return $false }
    return (Test-Path -IsValid $p)
}

function Get-ToolVersion($cmd) {
    try {
        return (& $cmd --version 2>$null | Select-Object -First 1)
    } catch {
        return $null
    }
}

# 安装/更新后校验 PATH 实际解析的命令是否来自预期目录。
# 被其他安装源（官方原生安装、IDE 自带 node 工作区等）遮蔽时打 WARN：
# npm 明明装好了新版，`tool --version` 却仍是旧版，根因通常就是 PATH 顺序。
function Test-CommandShadow($cmd, $expectedDir) {
    if (-not $expectedDir) { return }
    $resolved = (Get-Command $cmd -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if (-not $resolved) { return }
    $r = [IO.Path]::GetFullPath($resolved).TrimEnd('\')
    $e = [IO.Path]::GetFullPath($expectedDir).TrimEnd('\')
    if (-not $r.StartsWith($e, [StringComparison]::OrdinalIgnoreCase)) {
        Log "WARN: $cmd 实际解析到 $resolved，并非预期目录 $expectedDir；存在其他安装源遮蔽，请检查 PATH 顺序"
    }
}

# 卸载 npm 全局残留的 kimi 副本（kimi 以官方原生安装为唯一有效来源）。
# 残留判定直接看 prefix\node_modules 下的包目录，不调 npm ls（npm CLI 每次调用都是一次 node 冷启动）
function Remove-NpmKimi($npmExe, $cache, $prefix) {
    if (-not (Test-ValidPrefix $prefix)) { return }
    $pkg = '@moonshot-ai/kimi-code'
    if (-not (Test-Path (Join-Path $prefix 'node_modules\@moonshot-ai\kimi-code'))) { return }
    Log "检测到 npm 全局残留的 $pkg，卸载以避免与官方原生安装并存 ..."
    & $npmExe uninstall -g $pkg --loglevel=error --cache $cache
    if ($LASTEXITCODE -ne 0) {
        Log "WARN: npm 版 kimi 卸载失败 (exit=$LASTEXITCODE)，可手动执行: npm uninstall -g $pkg"
    } else {
        Log 'npm 版 kimi 已卸载'
    }
}

# kimi 官方安装器的安装位置与二进制路径（与 install.ps1 的默认保持一致）
$kimiInstallDir = if ($env:KIMI_INSTALL_DIR) { $env:KIMI_INSTALL_DIR } else { Join-Path $env:USERPROFILE '.kimi-code' }
$kimiBin = Join-Path $kimiInstallDir 'bin\kimi.exe'

# entire 官方安装器的默认安装位置（install.ps1 默认装到 %USERPROFILE%\.local\bin；
# 检测到 Scoop 时改走 Scoop，此时二进制不在此处，靠 PATH 回退探测）
$entireBin = Join-Path $env:USERPROFILE '.local\bin\entire.exe'
$codexBin = Join-Path $env:USERPROFILE '.local\bin'

# 安装 Codex 多账号入口。真实 shim 始终来自 npm prefix，不经过 PATH 查找。
function Install-CodexProfile($prefix, $installDir) {
    if (-not $prefix) { throw 'npm prefix 为空，无法定位真实 Codex shim' }
    if (-not $installDir) { throw 'Codex wrapper 安装目录为空' }

    $templateDir = Join-Path $dir 'codex-profile'
    $realCmd = Join-Path $prefix 'codex.cmd'
    $realBash = Join-Path $prefix 'codex'
    $wrapperCmd = Join-Path $installDir 'codex.cmd'
    $wrapperPs1 = Join-Path $installDir 'codex.ps1'
    $wrapperBash = Join-Path $installDir 'codex'

    foreach ($real in @($realCmd, $realBash)) {
        if (-not (Test-Path -LiteralPath $real -PathType Leaf)) {
            throw "真实 Codex shim 不存在: $real"
        }
    }
    $realFull = @($realCmd, $realBash) | ForEach-Object { [IO.Path]::GetFullPath($_) }
    $wrapperFull = @($wrapperCmd, $wrapperPs1, $wrapperBash) | ForEach-Object { [IO.Path]::GetFullPath($_) }
    foreach ($real in $realFull) {
        foreach ($wrapper in $wrapperFull) {
            if ($real -ieq $wrapper) {
                throw "真实 Codex shim 不能指向 wrapper: $real"
            }
        }
    }
    foreach ($name in @('codex.cmd', 'codex.ps1', 'codex', 'codex-resolve.cjs')) {
        if (-not (Test-Path -LiteralPath (Join-Path $templateDir $name) -PathType Leaf)) {
            throw "Codex wrapper 模板缺失: $(Join-Path $templateDir $name)"
        }
    }

    New-Item -ItemType Directory -Path $installDir -Force | Out-Null
    $utf8NoBom = New-Object 'System.Text.UTF8Encoding' -ArgumentList $false
    $utf8Bom = New-Object 'System.Text.UTF8Encoding' -ArgumentList $true
    $cmdEncoding = [Text.Encoding]::Default

    $cmdText = [IO.File]::ReadAllText((Join-Path $templateDir 'codex.cmd'))
    $cmdReal = $realCmd.Replace('^', '^^').Replace('%', '%%')
    [IO.File]::WriteAllText($wrapperCmd, $cmdText.Replace('__CODEX_REAL_SHIM__', $cmdReal), $cmdEncoding)

    $psText = [IO.File]::ReadAllText((Join-Path $templateDir 'codex.ps1'))
    $psReal = $realCmd.Replace("'", "''")
    [IO.File]::WriteAllText($wrapperPs1, $psText.Replace('__CODEX_REAL_SHIM__', $psReal), $utf8Bom)

    # bash wrapper 必须 LF：CRLF 会让 shebang 变成 bash\r，Git Bash 下无法执行
    $bashText = [IO.File]::ReadAllText((Join-Path $templateDir 'codex')) -replace "`r`n", "`n"
    $bashReal = "'" + $realBash.Replace("'", "'\''") + "'"
    [IO.File]::WriteAllText($wrapperBash, $bashText.Replace('__CODEX_REAL_SHIM__', $bashReal), $utf8NoBom)
    Copy-Item -LiteralPath (Join-Path $templateDir 'codex-resolve.cjs') -Destination (Join-Path $installDir 'codex-resolve.cjs') -Force

    # 将目录移到用户 PATH 前端，保留其它用户 PATH 项；不触碰 Machine PATH。
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $installFull = [IO.Path]::GetFullPath($installDir).TrimEnd('\')
    $remaining = @()
    foreach ($entry in @($userPath -split ';')) {
        if ([string]::IsNullOrEmpty($entry)) { continue }
        $same = $false
        try {
            $same = [IO.Path]::GetFullPath($entry).TrimEnd('\') -ieq $installFull
        } catch { }
        if (-not $same) { $remaining += $entry }
    }
    $newUserPath = (@($installDir) + $remaining) -join ';'
    if ($newUserPath -ne $userPath) {
        [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
    }
    Update-SessionPath
}

# --- npm 工具线程：版本查询 + 合并安装（Job 内无法访问主线程函数， helpers 内置）------
# Job 只输出协议行：LOG|<对象>|<文本> 与 RESULT|<对象>|<OK|FAIL>|<前版本>|<后版本>
$npmWorker = {
    param([string]$namesJoined, [string]$npmCache, [string]$npmPrefix, [string]$npmExe)
    $ErrorActionPreference = 'Continue'
    [string[]]$names = $namesJoined -split ','
    $pkgOf = @{ codex = '@openai/codex' }
    # 默认源失败时回退的国内 npm 镜像
    $npmMirror = 'https://registry.npmmirror.com'

    # 从 --version 输出中提取 x.y.z（各 CLI 输出格式不一，如 "codex-cli 0.25.0"）
    function Get-Semver($text) {
        if ($text -match '(\d+\.\d+\.\d+)') { return $Matches[1] }
        return $null
    }

    # 当前版本只看 npm prefix 下的 shim（<cmd>.cmd --version）：直达 npm 安装目录，
    # 免疫 PATH 遮蔽（IDE 自带 node 工作区等），shim 不存在即视为未安装。
    # 不调 npm ls -g —— npm CLI 每次调用都是一次 node 冷启动，串行多次调用很慢
    function Get-LocalVersion($cmd, $prefix) {
        if (-not $prefix) { return $null }
        $shim = Join-Path $prefix "$cmd.cmd"
        if (-not (Test-Path $shim)) { return $null }
        return & $shim --version 2>$null | Select-Object -First 1
    }

    # 合并安装（多个 npm 包一次 install，npm 全局目录不能并发写）；
    # npm 原始输出广播给每个待装对象。输出直接进 Job 输出流，退出码读 $LASTEXITCODE
    function Invoke-NpmInstall($cache, $extraArgs, $pkgs, $broadcastNames) {
        & $npmExe install -g --loglevel=error --cache $cache @extraArgs @pkgs 2>&1 | ForEach-Object {
            $s = "$_" -replace '\x1b\[[0-9;]*m', '' -replace "`r", ''
            if ($s.Trim()) {
                foreach ($n in $broadcastNames) { "LOG|$n|npm: $s" }
            }
        }
    }

    $install = @()
    $installNames = @()
    $beforeMap = @{}
    $latestMap = @{}
    foreach ($name in $names) {
        $pkg = $pkgOf[$name]
        $before = Get-LocalVersion $name $npmPrefix
        $beforeText = if ($before) { $before } else { '未安装' }
        $beforeMap[$name] = $beforeText
        $localVer = Get-Semver $before
        "LOG|$name|查询最新版本 ($pkg) ..."
        $latest = ((& $npmExe view $pkg version --loglevel=error --cache $npmCache 2>$null | Select-Object -Last 1) -replace '\s', '')
        if (-not $latest) {
            # 默认源查询失败，回退国内镜像
            $latest = ((& $npmExe view $pkg version --loglevel=error --cache $npmCache --registry $npmMirror 2>$null | Select-Object -Last 1) -replace '\s', '')
            if ($latest) { "LOG|$name|默认源查询失败，已改用国内镜像 ($npmMirror)" }
        }
        $latestMap[$name] = $latest
        if ($localVer -and $latest -and ($localVer -eq $latest)) {
            "LOG|$name|已是最新 ($localVer)，跳过安装"
            "RESULT|$name|OK|$beforeText|$beforeText"
        } else {
            $localVerText = if ($localVer) { $localVer } else { '未安装' }
            if ($latest) { "LOG|$name|当前 $localVerText，最新 $latest，准备安装/更新" }
            else { "LOG|$name|无法查询最新版本（离线?），按需要安装处理" }
            $install += "$pkg@latest"
            $installNames += $name
        }
    }
    if ($install.Count -eq 0) { return }

    # 默认源失败时回退国内镜像重试一次
    foreach ($name in $installNames) { "LOG|$name|安装/更新中: npm install -g $($install -join ' ')" }
    Invoke-NpmInstall $npmCache @() $install $installNames
    $rc = $LASTEXITCODE
    if ($rc -ne 0) {
        foreach ($name in $installNames) { "LOG|$name|默认源安装失败 (npm exit=$rc)，改用国内镜像重试: $npmMirror" }
        Invoke-NpmInstall $npmCache @('--registry', $npmMirror) $install $installNames
        $rc = $LASTEXITCODE
    }
    if ($rc -ne 0) {
        foreach ($name in $installNames) {
            "LOG|$name|ERROR: 安装失败 (npm exit=$rc)"
            "RESULT|$name|FAIL|$($beforeMap[$name])|"
        }
        return
    }
    foreach ($name in $installNames) {
        $after = Get-LocalVersion $name $npmPrefix
        $afterText = if ($after) { $after } else { '未知' }
        $afterVer = Get-Semver $after
        if (-not $afterVer) {
            "LOG|$name|ERROR: npm 返回成功，但升级后在 npm prefix 中找不到 $name"
            "RESULT|$name|FAIL|$($beforeMap[$name])|"
        } elseif ($latestMap[$name] -and ($afterVer -ne $latestMap[$name])) {
            "LOG|$name|ERROR: npm 返回成功，但版本校验失败 ($afterVer != $($latestMap[$name]))"
            "RESULT|$name|FAIL|$($beforeMap[$name])|$afterText"
        } else {
            "LOG|$name|完成: $($beforeMap[$name]) -> $afterText"
            "RESULT|$name|OK|$($beforeMap[$name])|$afterText"
        }
    }
}

# --- kimi 线程：官方原生安装器 -------------------------------------------------------
$kimiWorker = {
    param([string]$kimiBin)
    $ErrorActionPreference = 'Continue'
    # Job 是全新 PowerShell 进程，需同样启用 TLS 1.2 并绕开系统代理（本地代理会 TLS EOF）
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    [System.Net.WebRequest]::DefaultWebProxy = $null

    function Get-Semver($text) {
        if ($text -match '(\d+\.\d+\.\d+)') { return $Matches[1] }
        return $null
    }

    # kimi 版本以原生二进制为准（PATH 上的 kimi 可能被其他来源遮蔽）
    function Get-KimiVersion {
        if (Test-Path $kimiBin) {
            $v = & $kimiBin --version 2>$null | Select-Object -First 1
            if ($v) { return $v }
        }
        if (Get-Command kimi -ErrorAction SilentlyContinue) {
            return & kimi --version 2>$null | Select-Object -First 1
        }
        return $null
    }

    # kimi 官方 CDN 上的最新版本；查询失败返回空，按"需要安装"兜底
    function Get-LatestKimiVersion {
        try {
            $v = (Invoke-WebRequest -Uri 'https://code.kimi.com/kimi-code/latest' -UseBasicParsing).Content
            # CDN 未显式声明 text content-type 时 PS 可能返回 byte[]
            if ($v -is [byte[]]) { $v = [System.Text.Encoding]::UTF8.GetString($v) }
            $v = $v.Trim()
            if ($v) { return $v }
            return $null
        } catch {
            return $null
        }
    }

    $before = Get-KimiVersion
    $beforeText = if ($before) { $before } else { '未安装' }
    $localVer = Get-Semver $before
    'LOG|kimi|查询最新版本 (code.kimi.com) ...'
    $latest = Get-LatestKimiVersion
    if ($localVer -and $latest -and ($localVer -eq $latest)) {
        "LOG|kimi|已是最新 ($localVer)，跳过安装"
        "RESULT|kimi|OK|$beforeText|$beforeText"
        return
    }
    "LOG|kimi|安装/更新中: 官方安装器 (install.ps1)，当前 $beforeText"
    # 子进程是全新 PowerShell 会话，需同样启用 TLS 1.2 并绕开系统代理。
    # 瞬时 DNS/网络抖动（如 cdn.kimi.com 解析失败）自动重试，最多 3 次。
    $installerExit = 1
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        if ($attempt -gt 1) {
            "LOG|kimi|第 $attempt 次重试（前一次失败：网络/DNS 瞬时错误）"
            Start-Sleep -Seconds 5
        }
        & powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12; [System.Net.WebRequest]::DefaultWebProxy = `$null; irm https://code.kimi.com/kimi-code/install.ps1 | iex" 2>&1 | ForEach-Object {
            $s = "$_" -replace '\x1b\[[0-9;]*m', '' -replace "`r", ''
            if ($s.Trim()) { "LOG|kimi|$s" }
        }
        $installerExit = $LASTEXITCODE
        if ($installerExit -eq 0) { break }
        "LOG|kimi|install.ps1 exit=$installerExit (attempt $attempt/3)"
    }
    if ($installerExit -ne 0) {
        "LOG|kimi|ERROR: 安装失败 (install.ps1 exit=$installerExit，已重试 3 次)"
        "RESULT|kimi|FAIL|$beforeText|"
        return
    }
    $after = Get-KimiVersion
    $afterText = if ($after) { $after } else { '未知' }
    "LOG|kimi|完成: $beforeText -> $afterText"
    "RESULT|kimi|OK|$beforeText|$afterText"
}

# --- entire 线程：官方原生安装器 -----------------------------------------------------
$entireWorker = {
    param([string]$entireBin)
    $ErrorActionPreference = 'Continue'
    # Job 是全新 PowerShell 进程，需同样启用 TLS 1.2 并绕开系统代理
    # （本地代理对 code.kimi.com 会 TLS EOF；entire.com 同样约定直连不走代理）
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    [System.Net.WebRequest]::DefaultWebProxy = $null

    # entire 版本以官方安装位置的二进制为准（PATH 上的 entire 可能被其他来源遮蔽，
    # 如 Scoop shim 与其他安装源）。--version 输出形如 "Entire CLI 0.11.5"，
    # 偶有更新提示行（Update available! ...）夹杂，优先取带版本号的产品行
    function Get-EntireVersion {
        $lines = @()
        if (Test-Path $entireBin) {
            $lines = @(& $entireBin --version 2>$null)
        } elseif (Get-Command entire -ErrorAction SilentlyContinue) {
            $lines = @(& entire --version 2>$null)
        }
        $hit = $lines | Where-Object { $_ -match 'Entire CLI.*\d+\.\d+\.\d+' } | Select-Object -First 1
        if (-not $hit) { $hit = $lines | Where-Object { $_ -match '\d+\.\d+\.\d+' } | Select-Object -First 1 }
        return $hit
    }

    $before = Get-EntireVersion
    $beforeText = if ($before) { $before } else { '未安装' }
    # 官方没有独立的最新版本查询端点（install.ps1 即最新版安装器），不做"已是最新"
    # 预判而直接安装；前后版本一致时简报自然显示"已是最新"
    "LOG|entire|安装/更新中: 官方安装器 (install.ps1)，当前 $beforeText"
    # 子进程是全新 PowerShell 会话，需同样启用 TLS 1.2 并绕开系统代理。
    # 瞬时 DNS/网络抖动自动重试，最多 3 次（与 kimi 线程同约定）。
    $installerExit = 1
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        if ($attempt -gt 1) {
            "LOG|entire|第 $attempt 次重试（前一次失败：网络/DNS 瞬时错误）"
            Start-Sleep -Seconds 5
        }
        & powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12; [System.Net.WebRequest]::DefaultWebProxy = `$null; irm https://entire.com/install.ps1 | iex" 2>&1 | ForEach-Object {
            $s = "$_" -replace '\x1b\[[0-9;]*m', '' -replace "`r", ''
            if ($s.Trim()) { "LOG|entire|$s" }
        }
        $installerExit = $LASTEXITCODE
        if ($installerExit -eq 0) { break }
        "LOG|entire|install.ps1 exit=$installerExit (attempt $attempt/3)"
    }
    if ($installerExit -ne 0) {
        "LOG|entire|ERROR: 安装失败 (install.ps1 exit=$installerExit，已重试 3 次)"
        "RESULT|entire|FAIL|$beforeText|"
        return
    }
    # 安装器可能刚把安装目录写入用户 PATH（当前 Job 会话不自动继承），刷新后再探测
    $env:Path = "$([Environment]::GetEnvironmentVariable('Path', 'Machine'));$([Environment]::GetEnvironmentVariable('Path', 'User'))"
    $after = Get-EntireVersion
    $afterText = if ($after) { $after } else { '未知' }
    "LOG|entire|完成: $beforeText -> $afterText"
    "RESULT|entire|OK|$beforeText|$afterText"
}

# --- 输出机制 ----------------------------------------------------------------------
# Job 协议行在主线程按安装对象归集：折叠模式下每个对象只保留最新 3 行原位刷新；
# 非折叠模式流式打印 [对象] 文本。两种模式都会把干净文本写入日志。
$verboseMode = ($VerbosePreference -eq 'Continue')

# 探测宿主终端是否真的支持光标重定位：SetCursorPosition 在某些宿主里不报错但也不生效，
# 原位重绘会退化成逐帧追加刷屏。探测失败则关闭折叠面板，退化为逐行流式输出。
function Test-CursorRedraw {
    try {
        $y = [Console]::CursorTop
        $x0 = [Console]::CursorLeft
        $x1 = if ($x0 -eq 0) { [Math]::Min(2, [Console]::BufferWidth - 1) } else { 0 }
        [Console]::SetCursorPosition($x1, $y)
        if ([Console]::CursorLeft -ne $x1) { return $false }
        [Console]::SetCursorPosition($x0, $y)
        return ([Console]::CursorLeft -eq $x0)
    } catch { return $false }
}

$collapsed = (-not $verboseMode) -and (-not [Console]::IsOutputRedirected) -and ($Host.Name -notmatch 'ISE') -and (Test-CursorRedraw)

# 中文等全角字符在控制台占 2 列，按字符数截断/补齐会折行或错位，需按显示列宽处理
function Format-PanelLine($s, $width) {
    $sb = New-Object System.Text.StringBuilder
    $used = 0
    foreach ($c in "$s".ToCharArray()) {
        $cw = if ([int]$c -ge 0x2E80) { 2 } else { 1 }
        if ($used + $cw -gt $width) { break }
        [void]$sb.Append($c)
        $used += $cw
    }
    return $sb.ToString() + (' ' * ($width - $used))
}

$script:spinChars = @('|', '/', '-', '\')
$script:tick = 0
$script:panelTop = -1
$script:panelLines = 0
$script:toolLines = @{}
$script:toolState = @{}
$script:results = @{}

function Write-ToolLine($tool, $text) {
    $text = "$text".TrimEnd()
    if (-not $text.Trim()) { return }
    "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  [$tool] $text" | Out-File $log -Append -Encoding utf8
    if (-not $script:toolLines.Contains($tool)) {
        $script:toolLines[$tool] = New-Object 'System.Collections.Generic.List[string]'
    }
    $script:toolLines[$tool].Add($text)
    while ($script:toolLines[$tool].Count -gt 3) { $script:toolLines[$tool].RemoveAt(0) }
    if (-not $script:collapsed) { Write-Host "[$tool] $text" }
}

# 折叠面板：每个安装对象一行标题 + 最新 3 行过程消息，原位重绘。
# panelTop 每次重绘后按当前光标位置反推，缓冲区滚动时自校正。
function Render-Panel($entries) {
    $width = [Console]::BufferWidth - 2
    if ($width -lt 20) { $width = 20 }
    $out = New-Object 'System.Collections.Generic.List[string]'
    foreach ($e in $entries) {
        $out.Add("$($e.Mark) [$($e.Name)]")
        # 过程文本与标题行的 `[` 左对齐（mark + 空格共两列）。
        foreach ($l in $e.Lines) { $out.Add("  $l") }
    }
    if ($out.Count -eq 0) { return }
    if ($script:panelTop -lt 0) { $script:panelTop = [Console]::CursorTop }
    [Console]::SetCursorPosition(0, $script:panelTop)
    foreach ($l in $out) {
        [Console]::WriteLine((Format-PanelLine $l $width))
    }
    for ($i = $out.Count; $i -lt $script:panelLines; $i++) { [Console]::WriteLine(''.PadRight($width)) }
    $script:panelLines = $out.Count
    $script:panelTop = [Math]::Max(0, [Console]::CursorTop - $out.Count)
}

function Render-MainPanel {
    $entries = @()
    foreach ($t in $targets) {
        $state = $script:toolState[$t]
        if ($state -eq 'OK') { $mark = '√' }
        elseif ($state -eq 'FAIL') { $mark = '×' }
        else { $mark = $script:spinChars[$script:tick % 4] }
        $lines = if ($script:toolLines.Contains($t)) { $script:toolLines[$t] } else { @() }
        $entries += @{ Name = $t; Mark = $mark; Lines = $lines }
    }
    Render-Panel $entries
}

# 主线程轮询 Job 输出：LOG 行归集到对应对象，RESULT 行用于成败统计与简报
function Receive-WorkerOutput($worker) {
    foreach ($line in (Receive-Job $worker.Job)) {
        if ($line -is [System.Management.Automation.ErrorRecord]) {
            Write-ToolLine $worker.Tag $line.Exception.Message
            continue
        }
        if ($line -isnot [string] -or -not $line.Trim()) { continue }
        if ($line.StartsWith('RESULT|')) {
            $p = $line.Substring(7) -split '\|', 5
            $script:results[$p[0]] = @{
                Status = $p[1]
                Before = if ($p.Count -gt 2) { $p[2] } else { '' }
                After  = if ($p.Count -gt 3) { $p[3] } else { '' }
            }
            $script:toolState[$p[0]] = $p[1]
        } elseif ($line.StartsWith('LOG|')) {
            $rest = $line.Substring(4)
            $sep = $rest.IndexOf('|')
            if ($sep -gt 0) { Write-ToolLine $rest.Substring(0, $sep) $rest.Substring($sep + 1) }
        } else {
            Write-ToolLine $worker.Tag $line
        }
    }
}

# nodejs 部署子进程的输出归集（折叠模式迷你面板用，最多留 3 行展示、30 行失败展开）
function Receive-NodejsOutput($job) {
    foreach ($l in (Receive-Job $job)) {
        $s = "$l" -replace '\x1b\[[0-9;]*m', '' -replace "`r", ''
        if (-not $s.Trim()) { continue }
        if ($s -match '^EXIT\|(\d+)$') { $script:njExit = [int]$Matches[1]; continue }
        "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  [nodejs] $s" | Out-File $log -Append -Encoding utf8
        $script:njLines.Add($s)
        while ($script:njLines.Count -gt 3) { $script:njLines.RemoveAt(0) }
        $script:njAll.Add($s)
        while ($script:njAll.Count -gt 30) { $script:njAll.RemoveAt(0) }
    }
}

$tools = [ordered]@{
    codex  = @{ Command = 'codex';  Method = 'npm' }
    kimi   = @{ Command = 'kimi';   Method = 'native' }
    entire = @{ Command = 'entire'; Method = 'native' }
}

$targets = @()
if ($Codex)     { $targets += 'codex' }
if ($Kimi)      { $targets += 'kimi' }
if ($Entire)    { $targets += 'entire' }
if ($All -or $targets.Count -eq 0) { $targets = @($tools.Keys) }

Log "=== ai-tools setup start (targets: $($targets -join ', ')) ==="

# --- 依赖：nodejs / npm -------------------------------------------------------
if (-not (Test-Npm)) {
    Log '需要 Node.js >= 18 且 npm >= 8，先部署 nodejs ...'
    $nodeScript = Join-Path $dir '..\nodejs\setup_nodejs.ps1'
    if ($collapsed) {
        # 折叠模式：nodejs 部署作为迷你面板（标题 + 最新 3 行）
        $script:njLines = New-Object 'System.Collections.Generic.List[string]'
        $script:njAll = New-Object 'System.Collections.Generic.List[string]'
        $script:njExit = $null
        $njJob = Start-Job { param($f)
            & powershell -NoProfile -ExecutionPolicy Bypass -File $f 2>&1 | ForEach-Object { "$_" }
            "EXIT|$LASTEXITCODE"
        } -ArgumentList $nodeScript
        while ($njJob.State -eq 'Running') {
            Receive-NodejsOutput $njJob
            try {
                Render-Panel @(@{ Name = 'nodejs'; Mark = $script:spinChars[$script:tick % 4]; Lines = $script:njLines })
            } catch { $collapsed = $false; break }
            $script:tick++
            Start-Sleep -Milliseconds 100
        }
        Receive-NodejsOutput $njJob
        Wait-Job $njJob | Out-Null
        Remove-Job $njJob
        $njRc = if ($null -ne $script:njExit) { $script:njExit } else { 1 }
        if ($collapsed) {
            $njMark = if ($njRc -eq 0) { '√' } else { '×' }
            try { Render-Panel @(@{ Name = 'nodejs'; Mark = $njMark; Lines = $script:njLines }) } catch { $collapsed = $false }
            # 主面板有自己的坐标起点，重置避免覆盖 nodejs 面板
            $script:panelTop = -1
            $script:panelLines = 0
        }
        if ($njRc -ne 0) {
            foreach ($l in $script:njAll) { Write-Host $l }
        }
    } else {
        & powershell -NoProfile -ExecutionPolicy Bypass -File $nodeScript
        $njRc = $LASTEXITCODE
    }
    if ($njRc -ne 0) {
        Log "ERROR: nodejs 部署失败 (exit=$njRc)"
        exit 1
    }
    if (-not (Test-Npm)) {
        Log 'ERROR: 部署后 Node.js 或 npm 仍不符合要求'
        exit 1
    }
}
Log "npm 就绪: $(Get-ToolVersion 'node') (node)"

# 解析真实 npm（绕过 PATH 中可能被遮蔽/篡改的 npm 别名或 shim）
$npmExe = Get-NpmExe
if (-not $npmExe) {
    Log 'ERROR: 找不到可用的 npm（node 已就绪但 npm 不在预期位置）'
    exit 1
}
Log "npm 路径: $npmExe ($(& $npmExe --version 2>$null | Select-Object -First 1))"

# --- 并行安装/更新 ------------------------------------------------------------------
# 脚本的 npm 下载（view 元数据 + install 包）全部放进独立临时缓存，结束后删除，
# 不污染用户的全局 npm 缓存（%LocalAppData%\npm-cache）
$npmCache = Join-Path $env:TEMP ("ai-tools-npm-cache-" + [guid]::NewGuid().ToString('N'))
$npmPrefix = (& $npmExe prefix -g 2>$null | Select-Object -First 1)
if ($npmPrefix) { $npmPrefix = $npmPrefix.Trim() }
if (-not (Test-ValidPrefix $npmPrefix)) {
    Log "ERROR: 无法获取有效的 npm prefix（npm prefix -g 返回: '$npmPrefix'）。请确认 npm 本身可正常运行: npx prefix -g"
    exit 1
}

$npmNames = @($targets | Where-Object { $tools[$_].Method -eq 'npm' })
$kimiTarget = @($targets | Where-Object { $_ -eq 'kimi' }).Count -gt 0
$entireTarget = @($targets | Where-Object { $_ -eq 'entire' }).Count -gt 0

$workers = @()
try {
    if ($npmNames.Count -gt 0) {
        # 数组经 Start-Job 序列化后会被拼成单个字符串，
        # 所以干脆先 join 成逗号串，Job 内再 split 回来
        $workers += @{ Tag = 'npm'; Tools = $npmNames; Job = (Start-Job $npmWorker -ArgumentList ($npmNames -join ','), $npmCache, $npmPrefix, $npmExe) }
    }
    if ($kimiTarget) {
        $workers += @{ Tag = 'kimi'; Tools = @('kimi'); Job = (Start-Job $kimiWorker -ArgumentList $kimiBin) }
    }
    if ($entireTarget) {
        $workers += @{ Tag = 'entire'; Tools = @('entire'); Job = (Start-Job $entireWorker -ArgumentList $entireBin) }
    }

    while (@($workers | Where-Object { $_.Job.State -eq 'Running' }).Count -gt 0) {
        foreach ($w in $workers) { Receive-WorkerOutput $w }
        if ($collapsed) {
            try { Render-MainPanel } catch { $collapsed = $false }
            $script:tick++
        }
        Start-Sleep -Milliseconds 150
    }
    foreach ($w in $workers) {
        Receive-WorkerOutput $w  # 收尾排空残余输出
        if ($w.Job.State -ne 'Completed') {
            # 线程异常结束：无 RESULT 的对象记 FAIL
            foreach ($name in $w.Tools) {
                if (-not $script:results.Contains($name)) {
                    $script:results[$name] = @{ Status = 'FAIL'; Before = ''; After = '' }
                    $script:toolState[$name] = 'FAIL'
                    Write-ToolLine $name "ERROR: 线程异常结束 (State=$($w.Job.State))"
                }
            }
        }
        Remove-Job $w.Job
    }

    # npm 安装/更新（包括已是最新）成功后，才安装或修复 Codex 受管入口。
    if ($targets -contains 'codex' -and $script:results.Contains('codex') -and $script:results['codex'].Status -eq 'OK') {
        try {
            Install-CodexProfile $npmPrefix $codexBin
            Write-ToolLine 'codex' "受管多账号 wrapper 已安装: $codexBin"
        } catch {
            $script:results['codex'].Status = 'FAIL'
            $script:toolState['codex'] = 'FAIL'
            Write-ToolLine 'codex' "ERROR: 受管 wrapper 安装失败 - $($_.Exception.Message)"
        }
    }
    if ($collapsed) { try { Render-MainPanel } catch { $collapsed = $false } }  # 终态（√/× + 每个对象最后 3 行）

    # 原生安装就绪后，清理 npm 全局残留的旧 kimi 副本，避免双份并存
    if ($kimiTarget -and (Test-Path $kimiBin)) { Remove-NpmKimi $npmExe $npmCache $npmPrefix }

    Update-SessionPath
    foreach ($name in $targets) {
        # entire 走 Scoop 安装时二进制不在默认目录，无法判定预期位置，跳过遮蔽检查
        if ($name -eq 'entire' -and -not (Test-Path $entireBin)) { continue }
        $expected = if ($name -eq 'kimi') { Split-Path -Parent $kimiBin }
                    elseif ($name -eq 'entire') { Split-Path -Parent $entireBin }
                    elseif ($name -eq 'codex') { $codexBin }
                    else { $npmPrefix }
        Test-CommandShadow $tools[$name].Command $expected
    }

    $failed = @()
    foreach ($name in $targets) {
        if (-not $script:results.Contains($name) -or $script:results[$name].Status -ne 'OK') { $failed += $name }
    }

    # --- 安装简报 -------------------------------------------------------------------
    $summary = @('', '安装简报:')
    $summary += "  node/npm : $(Get-ToolVersion 'node') / npm $(& $npmExe --version 2>$null | Select-Object -First 1)"
    foreach ($name in $targets) {
        $r = $script:results[$name]
        if ($r -and $r.Status -eq 'OK') {
            if ($r.Before -eq '未安装') { $text = "安装成功 ($($r.After))" }
            elseif ($r.Before -eq $r.After) { $text = "已是最新 ($($r.After))" }
            else { $text = "更新成功 ($($r.Before) -> $($r.After))" }
            $mark = '√'
        } else {
            $text = "失败（详见日志 $log）"
            $mark = '×'
        }
        $summary += ("  {0} {1,-9}: {2}" -f $mark, $name, $text)
    }
    foreach ($l in $summary) {
        if ($l) { $l | Out-File $log -Append -Encoding utf8 }
        Write-Host $l
    }

    if ($failed.Count -gt 0) {
        Log "=== ai-tools setup done，失败: $($failed -join ', ') ==="
        exit 1
    }
    Log '=== ai-tools setup done ==='
} finally {
    Remove-Item $npmCache -Recurse -Force -ErrorAction SilentlyContinue
}
