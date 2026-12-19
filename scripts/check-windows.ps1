# Windows PowerShell 5.1, no Pester or administrator rights required.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$files = @(git -C $root ls-files -- '*.ps1')
if ($LASTEXITCODE -ne 0 -or !$files.Count) { throw 'No PowerShell scripts found' }
foreach ($file in $files) {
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
