# OpenSSH Server 部署 (Windows)
# - 未安装 OpenSSH 时：优先使用组件目录内的 OpenSSH-Win64*.msi 静默安装，
#   本地没有则从 GitHub 官方发布页下载最新 MSI 后再安装
# - 已安装时直接进入配置流程：备份并改写 sshd_config 端口、生成主机密钥、
#   修复 ACL、注册 sshd 服务、配置防火墙、启动并验证监听
# - 默认端口 2222（本机 WSL 占用 TCP 22，Windows sshd 避让，详见 docs/openssh-notes.md）
# 需要管理员权限运行（由 scripts/setup.ps1 统一提权；单独运行时脚本会自行请求 UAC）。
# 用法:
#   setup_openssh.ps1                          # 默认端口 2222
#   setup_openssh.ps1 -Port 2223               # 自定义端口
#   setup_openssh.ps1 -FirewallProfile Any     # 所有网络类型放行（含公用网络，慎用）

[CmdletBinding()]
param(
    [ValidateRange(1, 65535)]
    [int]$Port = 2222,

    [ValidateSet('PrivateAndDomain', 'Any')]
    [string]$FirewallProfile = 'PrivateAndDomain'
)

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

$firewallRuleName = 'OpenSSH-Server-In-TCP'
$configDirectory = Join-Path $env:ProgramData 'ssh'
$configPath = Join-Path $configDirectory 'sshd_config'

function Log($msg) {
    $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $msg"
    $line | Out-File $log -Append -Encoding utf8
    Write-Host $line
}

function Find-OpenSshInstallation {
    $candidates = @(
        (Join-Path $env:ProgramFiles 'OpenSSH'),
        (Join-Path $env:WINDIR 'System32\OpenSSH')
    )

    foreach ($directory in $candidates) {
        $sshdPath = Join-Path $directory 'sshd.exe'
        $sshKeygenPath = Join-Path $directory 'ssh-keygen.exe'
        if ((Test-Path -LiteralPath $sshdPath) -and
            (Test-Path -LiteralPath $sshKeygenPath)) {
            return [pscustomobject]@{
                Directory     = $directory
                SshdPath      = $sshdPath
                SshKeygenPath = $sshKeygenPath
                DefaultConfig = Join-Path $directory 'sshd_config_default'
            }
        }
    }

    return $null
}

function Install-OpenSshServer {
    # 优先使用组件目录内的 MSI（离线可用、版本可控）
    $msi = Get-ChildItem -LiteralPath $dir -Filter 'OpenSSH-Win64*.msi' -File |
        Sort-Object Name -Descending |
        Select-Object -First 1

    if (-not $msi) {
        Log '组件目录内未找到 MSI，查询 GitHub 最新发布 ...'
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $release = Invoke-RestMethod `
            -Uri 'https://api.github.com/repos/PowerShell/Win32-OpenSSH/releases/latest' `
            -Headers @{ 'User-Agent' = 'Env-Tools' }
        $asset = $release.assets |
            Where-Object { $_.name -match '^OpenSSH-Win64.*\.msi$' } |
            Select-Object -First 1
        if (-not $asset) {
            throw '未在 GitHub 最新发布中找到 OpenSSH-Win64 MSI 资产。'
        }
        $msiPath = Join-Path $dir $asset.name
        Log "下载 $($asset.browser_download_url)"
        Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $msiPath
        $msi = Get-Item -LiteralPath $msiPath
    }

    Log "使用 MSI 静默安装 OpenSSH Server: $($msi.Name)"
    $process = Start-Process msiexec.exe -Wait -PassThru -ArgumentList `
        '/i', "`"$($msi.FullName)`"", '/qn', 'ADDLOCAL=Server', '/norestart'
    if ($process.ExitCode -ne 0) {
        throw "MSI 安装失败 (exit=$($process.ExitCode))。"
    }
}

function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Start-ElevatedCopy {
    $argumentList = @(
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-File', "`"$PSCommandPath`"",
        '-Port', $Port,
        '-FirewallProfile', $FirewallProfile
    )

    $process = Start-Process `
        -FilePath "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" `
        -ArgumentList $argumentList `
        -Verb RunAs `
        -Wait `
        -PassThru

    exit $process.ExitCode
}

function Test-PortCanBind {
    param([int]$LocalPort)

    $listeners = [System.Collections.Generic.List[System.Net.Sockets.TcpListener]]::new()
    try {
        $ipv4 = [System.Net.Sockets.TcpListener]::new(
            [System.Net.IPAddress]::Any,
            $LocalPort
        )
        $ipv4.Start()
        $listeners.Add($ipv4)

        $ipv6 = [System.Net.Sockets.TcpListener]::new(
            [System.Net.IPAddress]::IPv6Any,
            $LocalPort
        )
        $ipv6.Server.DualMode = $false
        $ipv6.Start()
        $listeners.Add($ipv6)

        return $true
    }
    catch {
        return $false
    }
    finally {
        foreach ($listener in $listeners) {
            $listener.Stop()
        }
    }
}

function Write-SshdCandidate {
    param([string]$Source, [string]$Destination, [int]$NewPort)
    # Keep non-ASCII paths and comments intact, with the global Port before
    # any Match block. Refuse invalid text instead of saving a lossy copy.
    $encoding = [Text.UTF8Encoding]::new($false, $true)
    $lines = [IO.File]::ReadAllLines($Source, $encoding)
    $updated = @("Port $NewPort") + @($lines | Where-Object { $_ -notmatch '^\s*Port(?:\s+|\s*=\s*)\d+\s*(?:#.*)?$' })
    [IO.File]::WriteAllLines($Destination, [string[]]$updated, $encoding)
}

function Get-SshdSnapshot {
    $service = Get-CimInstance Win32_Service -Filter "Name='sshd'"
    if ($service -and $service.State -notin @('Stopped', 'Running')) {
        throw "sshd 正在切换状态，请稍后重试。"
    }
    $rule = Get-NetFirewallRule -Name $firewallRuleName -ErrorAction SilentlyContinue
    $filter = if ($rule) { $rule | Get-NetFirewallPortFilter }
    return @{
        Service = $service
        Running = ($service -and $service.State -eq 'Running')
        HadConfig = (Test-Path -LiteralPath $configPath -PathType Leaf)
        Firewall = $rule
        Filter = $filter
        ChangedConfig = $false
        TouchedService = $false
        TouchedFirewall = $false
        ChangedStartup = $false
        CreatedService = $false
        Backup = $null
    }
}

function Assert-SshdPortAvailable($Snapshot, [int]$LocalPort) {
    $listeners = @(Get-NetTCPConnection -LocalPort $LocalPort -State Listen -ErrorAction SilentlyContinue)
    if ($listeners.Count -gt 0) {
        $other = @($listeners | Where-Object { $_.OwningProcess -ne $Snapshot.Service.ProcessId })
        if ($Snapshot.Running -and !$other.Count) { return }
    } elseif (Test-PortCanBind -LocalPort $LocalPort) {
        return
    }
    throw "端口 $LocalPort 已被其他程序占用，未停止原有服务。请使用 -Port 指定其他端口。"
}

function Wait-SshdPort([int]$LocalPort) {
    for ($i = 0; $i -lt 20; $i++) {
        $service = Get-CimInstance Win32_Service -Filter "Name='sshd'"
        if ($service.ProcessId -and (Get-NetTCPConnection -LocalPort $LocalPort -State Listen -ErrorAction SilentlyContinue |
                Where-Object { $_.OwningProcess -eq $service.ProcessId })) { return }
        Start-Sleep -Milliseconds 500
    }
    throw "sshd 未在端口 $LocalPort 监听。"
}

function Restore-SshdSnapshot($Snapshot) {
    $failures = @()
    if ($Snapshot.TouchedService) {
        try {
            $active = Get-Service -Name 'sshd' -ErrorAction SilentlyContinue
            if ($active -and $active.Status -ne 'Stopped') {
                Stop-Service -Name 'sshd' -Force
                $active.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(15))
            }
        } catch { $failures += $_.Exception.Message }
    }
    if ($Snapshot.ChangedConfig) {
        try {
            if ($Snapshot.HadConfig) {
                Copy-Item -LiteralPath $Snapshot.Backup -Destination $configPath -Force
            } else {
                # Preserve the failed new file for diagnostics.
                Move-Item -LiteralPath $configPath -Destination "$configPath.failed-$([guid]::NewGuid().ToString('N'))"
            }
        } catch { $failures += $_.Exception.Message }
    }
    if ($Snapshot.TouchedFirewall) {
        try {
            $old = $Snapshot.Firewall
            if ($old) {
                Set-NetFirewallRule -Name $firewallRuleName -NewDisplayName $old.DisplayName `
                    -Enabled $old.Enabled -Direction $old.Direction -Action $old.Action -Profile $old.Profile `
                    -Protocol $Snapshot.Filter.Protocol -LocalPort $Snapshot.Filter.LocalPort | Out-Null
            } elseif (Get-NetFirewallRule -Name $firewallRuleName -ErrorAction SilentlyContinue) {
                Remove-NetFirewallRule -Name $firewallRuleName
            }
        } catch { $failures += $_.Exception.Message }
    }
    if ($Snapshot.CreatedService) {
        try {
            & sc.exe delete sshd | Out-Null
            if ($LASTEXITCODE) { throw "无法撤销新建的 sshd 服务。" }
        } catch { $failures += $_.Exception.Message }
    } elseif ($Snapshot.Service -and $Snapshot.TouchedService) {
        try {
            if ($Snapshot.ChangedStartup) {
                $mode = @{ Auto = 'Automatic'; Manual = 'Manual'; Disabled = 'Disabled' }[$Snapshot.Service.StartMode]
                Set-Service -Name 'sshd' -StartupType $mode
                if ($mode -eq 'Automatic' -and $Snapshot.Service.DelayedAutoStart) {
                    & sc.exe config sshd start= delayed-auto | Out-Null
                    if ($LASTEXITCODE) { throw "无法恢复延迟启动设置。" }
                }
            }
            if ($Snapshot.Running) {
                Start-Service -Name 'sshd'
                (Get-Service -Name 'sshd').WaitForStatus('Running', [TimeSpan]::FromSeconds(15))
            }
        } catch { $failures += $_.Exception.Message }
    }
    if ($failures.Count) { throw ($failures -join ' / ') }
}

function Set-SshdFilePermissions([string]$FilePath) {
    # Limit changes to our staging file and private keys created on this run.
    & icacls.exe $FilePath /inheritance:r /grant:r '*S-1-5-18:(F)' '*S-1-5-32-544:(F)' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "无法设置 SSH 文件访问权限：$FilePath" }
}

function Assert-SshdCandidate([string]$SshdExecutable, [string]$Candidate, [int]$LocalPort) {
    & $SshdExecutable -t -f $Candidate
    if ($LASTEXITCODE -ne 0) { throw '候选配置验证失败，原服务未改动。' }
    $effective = @(& $SshdExecutable -T -f $Candidate | Where-Object { $_ -match '^port\s+' })
    if ($LASTEXITCODE -ne 0 -or $effective.Count -ne 1 -or $effective[0].Trim() -ne "port $LocalPort") {
        throw '生效端口不唯一或与目标不符，请检查 Include 文件。'
    }
}

function Start-ValidatedSshd($Snapshot, [string]$SshdExecutable, [string]$Candidate, [int]$LocalPort) {
    if ($Snapshot.Running) {
        $Snapshot.TouchedService = $true
        Stop-Service -Name 'sshd' -Force
        (Get-Service -Name 'sshd').WaitForStatus('Stopped', [TimeSpan]::FromSeconds(15))
    }

    if ($Snapshot.HadConfig) {
        $Snapshot.Backup = "$configPath.backup-$([guid]::NewGuid().ToString('N'))"
        [IO.File]::Replace($Candidate, $configPath, $Snapshot.Backup)
    } else {
        Move-Item -LiteralPath $Candidate -Destination $configPath
    }
    $Snapshot.ChangedConfig = $true
    if (-not $Snapshot.Service) {
        New-Service -Name 'sshd' -BinaryPathName "`"$SshdExecutable`"" -DisplayName 'OpenSSH SSH Server' `
            -Description 'OpenSSH SSH Server' -StartupType Automatic | Out-Null
        $Snapshot.CreatedService = $true
    }
    $Snapshot.TouchedService = $true
    if ($Snapshot.Service -and $Snapshot.Service.StartMode -ne 'Auto') {
        $Snapshot.ChangedStartup = $true
        Set-Service -Name 'sshd' -StartupType Automatic
    }
    Start-Service -Name 'sshd'
    (Get-Service -Name 'sshd').WaitForStatus('Running', [TimeSpan]::FromSeconds(15))
    Wait-SshdPort $LocalPort
    $Snapshot.TouchedFirewall = $true
    Set-OpenSshFirewallRule -LocalPort $LocalPort -ProfileMode $FirewallProfile
}

function Set-OpenSshFirewallRule {
    param(
        [int]$LocalPort,
        [string]$ProfileMode
    )

    $profiles = if ($ProfileMode -eq 'Any') {
        'Any'
    }
    else {
        'Private,Domain'
    }

    $existingRule = Get-NetFirewallRule `
        -Name $firewallRuleName `
        -ErrorAction SilentlyContinue

    if ($null -eq $existingRule) {
        New-NetFirewallRule `
            -Name $firewallRuleName `
            -DisplayName "OpenSSH Server (sshd) - TCP $LocalPort" `
            -Enabled True `
            -Direction Inbound `
            -Protocol TCP `
            -Action Allow `
            -LocalPort $LocalPort `
            -Profile $profiles | Out-Null
    }
    else {
        Set-NetFirewallRule `
            -Name $firewallRuleName `
            -NewDisplayName "OpenSSH Server (sshd) - TCP $LocalPort" `
            -Enabled True `
            -Direction Inbound `
            -Action Allow `
            -Protocol TCP `
            -LocalPort $LocalPort `
            -Profile $profiles | Out-Null
    }
}

Log '=== openssh setup start ==='
Log "目标端口：$Port"

if (-not (Test-IsAdministrator)) {
    Log '请求管理员权限 (UAC) ...'
    Start-ElevatedCopy
}

$snapshot = $null
$candidate = $null
$verified = $false
try {
    $openSsh = Find-OpenSshInstallation
    if ($null -eq $openSsh) {
        Log '未检测到 OpenSSH Server，开始安装 ...'
        Install-OpenSshServer
        $openSsh = Find-OpenSshInstallation
        if ($null -eq $openSsh) {
            throw '安装完成后仍未检测到 OpenSSH Server。'
        }
        Log "OpenSSH 安装完成：$($openSsh.Directory)"
    }
    else {
        Log "检测到 OpenSSH：$($openSsh.Directory)"
    }

    $snapshot = Get-SshdSnapshot
    Assert-SshdPortAvailable $snapshot $Port
    if ($snapshot.Service) {
        $registered = [Environment]::ExpandEnvironmentVariables($snapshot.Service.PathName.Trim().Trim('"'))
        if ($registered -ne $openSsh.SshdPath) {
            throw "现有 sshd 服务使用其他程序或自定义参数。请先核对服务配置，原配置未改动。"
        }
    }
    New-Item -ItemType Directory -Path $configDirectory -Force | Out-Null
    $source = if ($snapshot.HadConfig) { $configPath } else { $openSsh.DefaultConfig }
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw '找不到可用的 sshd_config。' }
    $candidate = Join-Path $configDirectory "sshd_config.test-$([guid]::NewGuid().ToString('N'))"
    Write-SshdCandidate -Source $source -Destination $candidate -NewPort $Port
    Set-SshdFilePermissions $candidate
    $previousKeys = @(Get-ChildItem -LiteralPath $configDirectory -Filter 'ssh_host_*_key' -File | Select-Object -ExpandProperty FullName)
    & $openSsh.SshKeygenPath -A
    if ($LASTEXITCODE -ne 0) { throw '生成 OpenSSH 主机密钥失败。' }
    foreach ($key in Get-ChildItem -LiteralPath $configDirectory -Filter 'ssh_host_*_key' -File) {
        if ($key.FullName -notin $previousKeys) { Set-SshdFilePermissions $key.FullName }
    }
    Log "验证候选配置和端口 $Port"
    Assert-SshdCandidate $openSsh.SshdPath $candidate $Port
    Start-ValidatedSshd $snapshot $openSsh.SshdPath $candidate $Port
    $configBackup = if ($snapshot.Backup) { $snapshot.Backup } else { '新建配置' }
    $verified = $true
    Log '=== openssh setup done ==='

    Write-Host ''
    Write-Host '部署成功。' -ForegroundColor Green
    Write-Host "服务状态：$((Get-Service sshd).Status)"
    Write-Host '启动类型：Automatic'
    Write-Host "监听端口：$Port"
    Write-Host "配置备份：$configBackup"
    Write-Host ''
    Write-Host '本机测试：'
    Write-Host "ssh -p $Port $env:USERNAME@localhost" -ForegroundColor Yellow

    $addresses = Get-NetIPAddress `
        -AddressFamily IPv4 `
        -ErrorAction SilentlyContinue |
        Where-Object {
            $_.IPAddress -notlike '127.*' -and
            $_.PrefixOrigin -ne 'WellKnown'
        }

    if ($addresses) {
        Write-Host ''
        Write-Host '局域网连接示例：'
        foreach ($address in $addresses) {
            Write-Host "ssh -p $Port $env:USERNAME@$($address.IPAddress)"
        }
    }

    $profiles = Get-NetConnectionProfile -ErrorAction SilentlyContinue
    $publicProfiles = @($profiles | Where-Object NetworkCategory -eq 'Public')
    if ($FirewallProfile -eq 'PrivateAndDomain' -and $publicProfiles.Count -gt 0) {
        Write-Warning '检测到公用网络。当前防火墙规则不会允许该网络上的远程 SSH。'
        Write-Host '确认是可信局域网后，可在管理员 PowerShell 中执行：'
        foreach ($profile in $publicProfiles) {
            Write-Host "Set-NetConnectionProfile -InterfaceAlias `"$($profile.InterfaceAlias)`" -NetworkCategory Private"
        }
    }

    exit 0
}
catch {
    $message = $_.Exception.Message
    if ($snapshot -and -not $verified) {
        try { Restore-SshdSnapshot $snapshot }
        catch { $message += " 回滚未完成：$($_.Exception.Message) 备份：$($snapshot.Backup)" }
    }
    Log "部署失败：$message"
    Log '=== openssh setup aborted ==='
    exit 1
}
finally {
    if ($candidate -and (Test-Path -LiteralPath $candidate)) {
        Remove-Item -LiteralPath $candidate -Force -ErrorAction SilentlyContinue
    }
}
