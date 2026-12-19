# Offline file deployment in a temporary directory. Do not invoke the setup
# executable or change registry keys, shortcuts, accounts or real app data.
[CmdletBinding()]
param([string]$ReleaseDir = (Join-Path $PSScriptRoot '..\release'))
$ErrorActionPreference = 'Stop'
$release = (Resolve-Path -LiteralPath $ReleaseDir).Path
$version = [IO.File]::ReadAllText((Join-Path $PSScriptRoot '..\..\VERSION')).Trim()
$archive = Join-Path $release "env-tools-desktop-v$version-win32-x64.zip"
$helper = Join-Path $PSScriptRoot 'install-files.ps1'
$base = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$tmp = Join-Path $base ("envtools-package-" + [guid]::NewGuid().ToString('N'))
$before = $env:LOCALAPPDATA
$dest = Join-Path $tmp 'Programs\Env Tools 检查'
function Expand-TestPayload([string]$Name) {
    $dir = Join-Path $tmp $Name
    [void][IO.Directory]::CreateDirectory($dir)
    & tar.exe -xf $archive -C $dir
    if ($LASTEXITCODE) { throw 'Cannot extract Windows ZIP' }
    $payload = Join-Path $dir 'Env-Tools-win32-x64'
    # NSIS normally writes this file into its own private payload.
    [IO.File]::WriteAllText((Join-Path $payload 'Uninstall.exe'), 'placeholder')
    return $payload
}

try {
    [void][IO.Directory]::CreateDirectory($tmp)
    $env:LOCALAPPDATA = $tmp
    $data = Join-Path $tmp 'Env-Tools'
    [void][IO.Directory]::CreateDirectory($data)
    $history = Join-Path $data 'space-history.jsonl'
    [IO.File]::WriteAllText($history, 'fixture')
    $first = Expand-TestPayload 'good'
    & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $helper -Action Install -Source $first -Destination $dest
    if ($LASTEXITCODE) { throw 'Fresh deployment or offline startup failed' }
    $manifest = Join-Path $dest '.envtools-install.json'
    $expected = [IO.File]::ReadAllText($manifest)
    $note = Join-Path $dest 'user.txt'
    [IO.File]::WriteAllText($note, 'keep')

    # Let the real startup check detect a manifest/backend version mismatch.
    $second = Expand-TestPayload 'bad'
    $package = Join-Path $second 'resources\app\package.json'
    $json = [IO.File]::ReadAllText($package) | ConvertFrom-Json
    $json.version = "0.0.0"
    [IO.File]::WriteAllText($package, ($json | ConvertTo-Json -Depth 10))
    $output = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $helper -Action Install -Source $second -Destination $dest -Previous $dest
    if (!$LASTEXITCODE -or "$output" -notlike '*Application verification failed*Previous files restored*') {
        throw "Unexpected startup failure result: $output"
    }
    if ([IO.File]::ReadAllText($manifest) -cne $expected) { throw 'Installation manifest not restored' }
    $entries = ($expected | ConvertFrom-Json).files
    foreach ($entry in $entries) {
        $actual = (Get-FileHash -LiteralPath (Join-Path $dest $entry.name) -Algorithm SHA256).Hash
        if ($entry.sha256 -ne $actual) { throw "Failed to restore $($entry.name)" }
    }
    & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $helper -Action Uninstall -Destination $dest
    if ($LASTEXITCODE -or (Test-Path -LiteralPath (Join-Path $dest 'Env-Tools.exe')) -or
        [IO.File]::ReadAllText($note) -ne 'keep' -or [IO.File]::ReadAllText($history) -ne 'fixture') {
        throw 'Isolated uninstall did not preserve history or user files'
    }
    Write-Host "Verified offline startup, rollback of $($entries.Count) files and preservation of user data."
} finally {
    $env:LOCALAPPDATA = $before
    $resolved = [IO.Path]::GetFullPath($tmp)
    if ((Split-Path -Parent $resolved) -eq $base -and
        (Split-Path -Leaf $resolved) -match '^envtools-package-[a-f0-9]{32}$' -and (Test-Path -LiteralPath $resolved)) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
