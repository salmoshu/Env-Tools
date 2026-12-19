# Windows PowerShell 5.1, no Pester or administrator rights required.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$files = @(git -C $root ls-files -- '*.ps1')
if ($LASTEXITCODE -ne 0 -or !$files.Count) { throw 'No PowerShell scripts found' }
foreach ($file in $files) {
    $bytes = [IO.File]::ReadAllBytes((Join-Path $root $file))
    if (($bytes[0..2] -join ',') -ne '239,187,191') { throw "UTF-8 BOM missing from $file" }
    $errorsFound = $null
    $tree = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $root $file), [ref]$null, [ref]$errorsFound)
    if ($errorsFound) { throw "$file $errorsFound" }
    if ($file -eq 'scripts/setup.ps1') { $entry = $tree }
}

# Exercise parameter binding and dispatch with child processes replaced by a stub.
# Only the setup script's own parameter and routing blocks are executed.
$source = $entry.Extent.Text
$prefix = $source.Substring(0, $source.IndexOf('# --- self-elevate'))
$dispatch = $source.Substring($source.IndexOf('$targets = if'))
$simulate = [scriptblock]::Create($prefix + [Environment]::NewLine + $dispatch)
function powershell {
    $script:children += ,$args
    $script:LASTEXITCODE = 0
}
function Read-Host { return '7 8' }
$children = @()
& $simulate
if ($children.Count -ne 2 -or $children[0][-1] -notlike '*setup_zcode.ps1' -or $children[1][-1] -notlike '*setup_openssh.ps1') {
    throw 'Menu routing failed'
}
$children = @()
& $simulate openssh -Port 2223 -FirewallProfile Any
if (($children[0][-4..-1] -join ' ') -ne '-Port 2223 -FirewallProfile Any') { throw 'OpenSSH flags lost' }
$children = @()
& $simulate nodejs codex
if ($children.Count -ne 2 -or $children[1][-1] -ne '--codex') { throw 'Multi-component routing failed' }

# Verify that both a failing UAC child and a rejected prompt propagate a failure.
$elevate = $entry.Find({param($n) $n -is [System.Management.Automation.Language.IfStatementAst] -and $n.Extent.Text.StartsWith('if (-not $principal.')}, $true)
$invoke = [scriptblock]::Create($elevate.Clauses[0].Item2.Extent.Text.Trim('{}').Replace('exit ', 'return '))
$Component = @('nodejs')
function Start-Process {
    param($FilePath, $Verb, $ArgumentList, [switch]$Wait, [switch]$PassThru, $ErrorAction)
    if (!$Wait -or !$PassThru -or $Verb -ne 'RunAs') { throw 'Missing UAC process tracking' }
    if ($reject) { throw 'Cancelled' }
    return [pscustomobject]@{ ExitCode = 37 }
}
$reject = $false
if ((& $invoke) -ne 37) { throw 'Elevated failure was not propagated' }
$reject = $true
if ((& $invoke) -ne 1) { throw 'UAC cancellation was not propagated' }
Write-Host "Parsed $($files.Count) PowerShell scripts and verified deployment dispatch."

function Get-ScriptFunctions([string]$file, [string[]]$names) {
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $root $file), [ref]$null, [ref]$null)
    $functions = @($ast.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -in $names}, $true))
    if ($functions.Count -ne $names.Count) { throw "Missing functions in $file" }
    return [scriptblock]::Create(($functions | ForEach-Object { $_.Extent.Text }) -join [Environment]::NewLine)
}

# No access to the real service, firewall, host keys or ProgramData. Exercise the
# production file replacement and roll it back inside a unique temporary folder.
& {
    . (Get-ScriptFunctions 'windows/openssh/setup_openssh.ps1' @(
        'Write-SshdCandidate', 'Assert-SshdPortAvailable', 'Assert-SshdCandidate',
        'Start-ValidatedSshd', 'Restore-SshdSnapshot'
    ))
    $testDir = Join-Path ([IO.Path]::GetTempPath()) ("envtools-ssh-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $testDir | Out-Null
    $configPath = Join-Path $testDir 'sshd_config'
    $candidate = Join-Path $testDir 'candidate'
    $state = @{ stops=0; starts=0; mode='Manual'; pid=123; config='valid'; failAt='listen'; firewall=22 }
    $service = [pscustomobject]@{ Status='Running'; ProcessId=123; StartMode='Manual' }
    $service | Add-Member ScriptMethod WaitForStatus { param($want, $time) if ($this.Status -ne $want) { throw 'wrong service state' } }
    function Get-NetTCPConnection { [pscustomobject]@{OwningProcess=$state.pid} }
    function Test-PortCanBind { throw 'unexpected bind' }
    function Get-Service { $service }
    function New-Service { throw 'unexpected service creation' }
    function Stop-Service { $state.stops++; $service.Status='Stopped' }
    function Start-Service { $state.starts++; $service.Status='Running' }
    function Set-Service { param($Name, $StartupType) $state.mode=$StartupType }
    function Set-OpenSshFirewallRule { param($LocalPort) $state.firewall=$LocalPort; throw 'firewall error' }
    function Set-NetFirewallRule { param($LocalPort) $state.firewall=$LocalPort }
    function Wait-SshdPort { if ($state.failAt -eq 'listen') { throw 'failed listener' } }
    function TestSshdExe {
        $script:LASTEXITCODE = [int]($state.config -eq 'invalid')
        if ($args[0] -ceq '-T') { 'port 2222'; if ($state.config -eq 'duplicate') { 'port 22' } }
    }
    try {
        $original = "# Port 22`r`n PORT=22`r`nPort 23 # old`r`nMatch Group users`r`n  X11Forwarding no`r`n"
        [IO.File]::WriteAllText($configPath, $original)
        $snapshot = @{ Service=$service; Running=$true; HadConfig=$true; Firewall=@{Enabled='True'}; Filter=@{LocalPort=22} }
        Write-SshdCandidate $configPath $candidate 2222
        if ([IO.File]::ReadAllText($candidate) -ne "Port 2222`r`n# Port 22`r`nMatch Group users`r`n  X11Forwarding no`r`n") { throw 'wrong generated config' }
        $state.pid=999
        $denied=$false
        try { Assert-SshdPortAvailable $snapshot 2222 } catch { $denied=$true }
        if (!$denied -or $state.stops) { throw 'conflict not rejected' }
        $state.pid=123
        Assert-SshdPortAvailable $snapshot 2222
        foreach ($mode in @('invalid','duplicate')) {
            $state.config=$mode
            $denied=$false
            try { Assert-SshdCandidate TestSshdExe $candidate 2222 } catch { $denied=$true }
            if (!$denied -or $state.stops) { throw "bad config accepted: $mode" }
        }
        $state.config='valid'
        Assert-SshdCandidate TestSshdExe $candidate 2222
        foreach ($fault in @('listen','firewall')) {
            $state.failAt=$fault
            $tx=$snapshot.Clone()
            Write-SshdCandidate $configPath $candidate 2222
            try { Start-ValidatedSshd $tx TestSshdExe $candidate 2222 }
            catch {
                if ($_.Exception.Message -notin @('failed listener','firewall error')) { throw }
                Restore-SshdSnapshot $tx
            }
            if ([IO.File]::ReadAllText($configPath) -cne $original -or $service.Status -ne 'Running' -or
                $state.mode -ne 'Manual' -or $state.firewall -ne 22) { throw "rollback failed: $fault" }
        }
        if ($state.stops -ne 4 -or $state.starts -ne 4) { throw 'unexpected number of service transitions' }
    } finally {
        if ((Split-Path -Parent $testDir) -eq [IO.Path]::GetTempPath().TrimEnd('\') -and
            (Split-Path -Leaf $testDir) -match '^envtools-ssh-[a-f0-9]{32}$') {
            Remove-Item -LiteralPath $testDir -Recurse -Force
        }
    }
}
Write-Host 'Verified sshd preflight, failed listener and firewall rollback.'

& {
    . (Join-Path $root 'windows\nodejs\runtime-check.ps1')
    function testnode { $script:LASTEXITCODE=0; $nodeVersion }
    function testnpm { $script:LASTEXITCODE=$npmExit; $npmVersion }
    $nodeVersion='v18.0.0'; $npmVersion='8.0.0'; $npmExit=0
    if ((Get-NodeRuntime testnode testnpm) -ne 'node v18.0.0, npm 8.0.0') { throw 'valid node/npm pair rejected' }
    $nodeVersion='v17.9.9'
    if (Get-NodeRuntime testnode testnpm) { throw 'accepted old node' }
    $nodeVersion='v22.0.0'; $npmVersion='7.0.0'
    if (Get-NodeRuntime testnode testnpm) { throw 'accepted old npm' }
    $npmVersion='10.0.0'; $npmExit=127
    if (Get-NodeRuntime testnode testnpm) { throw 'accepted broken npm' }
    if (Get-NodeRuntime testnode '') { throw 'accepted missing npm' }
}
Write-Host 'Verified Node.js and npm runtime checks.'

& {
    . (Get-ScriptFunctions 'windows/zcode/setup_zcode.ps1' @('Invoke-ZcodeUpdate'))
    . (Get-ScriptFunctions 'windows/kdesk/setup_elevated.ps1' @('Save-KdeskSnapshot'))
    $temp = Join-Path ([IO.Path]::GetTempPath()) ("envtools-installer-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $temp | Out-Null
    $installer = Join-Path $temp 'test.exe'
    $data = @{ mode=''; steps=''; polls=0 }
    function Log { }
    function Start-Sleep { }
    function Get-Process { $data.steps+='P'; if ($data.mode -eq 'busy') { [pscustomobject]@{MainWindowHandle=0} } }
    function Invoke-WebRequest {
        param($Uri, $OutFile, [switch]$UseBasicParsing, $ErrorAction)
        if ($OutFile -ne $installer) { throw 'unexpected path' }
        $data.steps+='D'
        if ($data.mode -eq 'offline') { throw 'offline' }
        $content = if ($data.mode -eq 'html') { 'html' } else { 'MZ' }
        [IO.File]::WriteAllText($OutFile, $content)
    }
    function Start-Process {
        param($FilePath, $ArgumentList, [switch]$Wait, [switch]$PassThru, $ErrorAction)
        if (!$Wait -or !$PassThru -or $FilePath -ne $installer -or $ArgumentList -ne '/S') { throw 'wrong arguments' }
        $data.steps+='I'
        [pscustomobject]@{ ExitCode=([int]($data.mode -eq 'exit')) }
    }
    function Get-InstalledZcode {
        $data.polls++
        if ($data.mode -eq 'lag' -and $data.polls -gt 1) { return '2.1.0' }
        return '1.1.0'
    }
    function robocopy {
        if ($args -contains '/L') { $script:LASTEXITCODE = 1; return }
        $script:LASTEXITCODE = $rc
        if ($rc -eq 1) { [IO.File]::WriteAllText((Join-Path $args[1] 'kwallpaper.exe'), 'new') }
    }
    try {
        foreach ($test in @('offline','html','busy','exit','old','lag')) {
            $data.mode=$test; $data.steps=''; $data.polls=0
            $failed=$false
            try { $installed=Invoke-ZcodeUpdate '2.1.0' $installer }
            catch { $failed=$true }
            if ($failed -ne ($test -ne 'lag')) { throw "unexpected ZCode result: $test" }
            if ($test -in @('offline','html') -and $data.steps -ne 'D') { throw 'process touched on a failed download' }
            if ($test -eq 'busy' -and $data.steps.Contains('I')) { throw 'started installation while busy' }
            if ($test -eq 'exit' -and $data.polls) { throw 'ignored failing installer' }
            if ($test -eq 'old' -and $data.polls -ne 60) { throw 'old registry entry accepted' }
            if ($test -eq 'lag' -and ($data.steps -ne 'DPI' -or $installed -ne '2.1.0' -or $data.polls -ne 2)) { throw 'failed version poll' }
        }
        $snapshot = Join-Path $temp 'snapshot'
        New-Item -ItemType Directory -Path $snapshot | Out-Null
        $file = Join-Path $snapshot 'kwallpaper.exe'
        [IO.File]::WriteAllText($file, 'old')
        foreach ($rc in @(16,8,0,1)) {
            $failed=$false
            try { Save-KdeskSnapshot 'fixture' $snapshot } catch { $failed=$true }
            if ($failed -ne ($rc -ne 1)) { throw "unexpected backup result: $rc" }
            $expected = if ($rc -eq 1) { 'new' } else { 'old' }
            if ([IO.File]::ReadAllText($file) -ne $expected) { throw 'previous snapshot was damaged' }
        }
    } finally {
        if ((Split-Path -Parent $temp) -eq [IO.Path]::GetTempPath().TrimEnd('\') -and
            (Split-Path -Leaf $temp) -match '^envtools-installer-[a-f0-9]{32}$') {
            Remove-Item -LiteralPath $temp -Recurse -Force
        }
    }
}
Write-Host 'Verified ZCode download, exit and version checks and KDesk snapshot preservation.'

& {
    . (Get-ScriptFunctions 'app/scripts/install-files.ps1' @(
        'Get-ProgramPath','Get-ProgramFiles','Read-ProgramManifest','Test-ExistingBuild',
        'Remove-EmptyParents','Install-ProgramFiles','Remove-ProgramFiles'
    ))
    $manifestName = '.envtools-install.json'
    $oldLocal = $env:LOCALAPPDATA
    $temp = Join-Path ([IO.Path]::GetTempPath()) ("envtools-setup-" + [guid]::NewGuid().ToString('N'))
    $env:LOCALAPPDATA = $temp
    function Assert-InstalledBuild([string]$Root) {
        if ($failBoot) { throw 'fixture boot failed' }
        if (![IO.File]::Exists((Get-ProgramPath $Root 'Env-Tools.exe'))) { throw 'not installed' }
    }
    function New-TestPayload([string]$folder, [string]$version) {
        foreach ($name in @('Env-Tools.exe','Uninstall.exe','resources\app\package.json','resources\VERSION',
            'resources\app\electron\main.js','resources\app\electron\preload.js','resources\app\dist\index.html',
            'resources\app\backend-rs\target\release\env-tools-api.exe','locales\en-US.pak')) {
            $path = Join-Path $folder $name
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
            [IO.File]::WriteAllText($path, $version)
        }
        [IO.File]::WriteAllText((Join-Path $folder 'resources\app\package.json'), '{"name":"env-tools-app"}')
    }
    try {
        $legacy = Join-Path $temp 'Env-Tools'
        $destination = Join-Path $temp 'Programs\Env-Tools'
        $first = Join-Path $temp 'payload A'
        $second = Join-Path $temp 'payload B'
        $third = Join-Path $temp 'payload C'
        $app = Join-Path $destination 'Env-Tools.exe'
        $history = Join-Path $legacy 'space-history.jsonl'
        $data = Join-Path $legacy 'other-user-file.txt'
        $note = Join-Path $destination 'user.txt'
        New-TestPayload $legacy 'legacy'
        New-TestPayload $first 'v1'
        New-TestPayload $second 'v2'
        New-TestPayload $third 'v3'
        [IO.File]::WriteAllText($history, 'history')
        [IO.File]::WriteAllText($data, 'unrelated')
        $failBoot=$false
        Install-ProgramFiles $first $destination $legacy
        if ([IO.File]::Exists((Join-Path $legacy 'Uninstall.exe')) -or [IO.File]::ReadAllText($app) -ne 'v1') {
            throw 'legacy application not retired'
        }
        [IO.File]::WriteAllText($note, 'local')
        $failBoot=$true
        $rejected=$false
        try { Install-ProgramFiles $second $destination $destination }
        catch { if ($_.Exception.Message -notmatch 'fixture boot failed') { throw }; $rejected=$true }
        if (!$rejected -or [IO.File]::ReadAllText($app) -ne 'v1') { throw 'failed launch did not restore old build' }
        $failBoot=$false
        Install-ProgramFiles $third $destination $destination
        if ([IO.File]::ReadAllText($app) -ne 'v3') { throw 'update not applied' }
        [IO.File]::WriteAllText((Join-Path $destination 'locales\en-US.pak'), 'locally changed')
        Remove-ProgramFiles $destination $false
        if ([IO.File]::Exists($app) -or [IO.File]::ReadAllText($note) -ne 'local' -or
            [IO.File]::ReadAllText($history) -ne 'history' -or
            [IO.File]::ReadAllText((Join-Path $destination 'locales\en-US.pak')) -ne 'locally changed') {
            throw 'default uninstall failed to preserve user data'
        }
        $fresh = Join-Path $temp 'another install'
        $payload = Join-Path $temp 'fresh'
        New-TestPayload $payload 'v4'
        Install-ProgramFiles $payload $fresh ''
        Remove-ProgramFiles $fresh $true
        if ([IO.File]::Exists($history) -or [IO.File]::ReadAllText($data) -ne 'unrelated') { throw 'history opt-in scope error' }
        foreach ($bad in @('..\other', 'C:\outside', 'folder\..\outside','name:stream')) {
            $denied=$false
            try { [void](Get-ProgramPath $destination $bad) } catch { $denied=$true }
            if (!$denied) { throw 'invalid manifest path accepted' }
        }
    } finally {
        $env:LOCALAPPDATA=$oldLocal
        if ((Split-Path -Parent $temp) -eq [IO.Path]::GetTempPath().TrimEnd('\') -and
            (Split-Path -Leaf $temp) -match '^envtools-setup-[a-f0-9]{32}$') {
            Remove-Item -LiteralPath $temp -Recurse -Force
        }
    }
}
Write-Host 'Verified install migration, startup rollback, updates and both uninstall modes.'

# A source launcher needs a full UNC path, including both leading backslashes.
& {
    . (Get-ScriptFunctions 'app/launch-windows.ps1' @('Get-WslSourceInfo', 'Copy-LauncherApp'))
    foreach ($prefix in @('\\wsl.localhost\', 'Microsoft.PowerShell.Core\FileSystem::\\wsl$\')) {
        $info = Get-WslSourceInfo ($prefix + '测试 发行版\home\user\项目 A\app\')
        if ($info.Distro -ne '测试 发行版' -or $info.LinuxPath -ne '/home/user/项目 A/app') {
            throw 'WSL UNC decoding failed'
        }
    }
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("envtools-launch-" + [guid]::NewGuid().ToString('N'))
    try {
        $source = Join-Path $root 'app'
        Copy-LauncherApp $source $tmp
        foreach ($dir in @('electron','dist')) {
            foreach ($file in Get-ChildItem -LiteralPath (Join-Path $source $dir) -File -Recurse) {
                $copy = Join-Path $tmp $file.FullName.Substring($source.Length + 1)
                if ((Get-FileHash -LiteralPath $copy).Hash -ne (Get-FileHash -LiteralPath $file.FullName).Hash) {
                    throw "Missing or stale launcher asset $copy"
                }
            }
        }
    } finally {
        if ((Split-Path -Parent $tmp) -eq [IO.Path]::GetTempPath().TrimEnd('\') -and
            (Split-Path -Leaf $tmp) -match '^envtools-launch-[a-f0-9]{32}$' -and (Test-Path -LiteralPath $tmp)) {
            Remove-Item -LiteralPath $tmp -Recurse -Force
        }
    }
}
Write-Host "Verified WSL launcher UNC paths and full renderer and Electron copies."
