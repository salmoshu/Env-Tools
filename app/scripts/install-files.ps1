# Invoked from the NSIS private plugin directory. Deploy only named package
# files, roll back on failed startup, and never recursively delete an install
# root. The installer and uninstaller run as the signed-in user.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Install', 'Uninstall')][string]$Action,
    [Parameter(Mandatory)][string]$Destination,
    [string]$Source,
    [string]$Previous,
    [switch]$ClearHistory
)
$ErrorActionPreference = 'Stop'
$manifestName = '.envtools-install.json'

function Get-ProgramPath([string]$Root, [string]$Name) {
    if (!$Root -or ![IO.Path]::IsPathRooted($Root) -or $Root -notmatch '^[a-z]:\\' -or
        !$Name -or $Name -match '[:/]|(^|\\)\.{1,2}(\\|$)|[ .](\\|$)' -or [IO.Path]::IsPathRooted($Name)) {
        throw "Invalid program path $Name"
    }
    $base = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    if ($base.Length -le 2) { throw "Drive roots cannot be application directories" }
    $full = [IO.Path]::GetFullPath([IO.Path]::Combine($base, $Name))
    if (!$full.StartsWith($base + '\', [StringComparison]::OrdinalIgnoreCase)) { throw "Outside install directory" }
    $cursor = $full
    while ($cursor -and $cursor.Length -ge $base.Length) {
        if ([IO.File]::Exists($cursor) -or [IO.Directory]::Exists($cursor)) {
            if ([IO.File]::GetAttributes($cursor) -band [IO.FileAttributes]::ReparsePoint) {
                throw "Refusing linked package path $cursor"
            }
        }
        $cursor = [IO.Path]::GetDirectoryName($cursor)
    }
    return $full
}

function Get-ProgramFiles([string]$Root) {
    $base = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    foreach ($file in Get-ChildItem -LiteralPath $base -File -Force -Recurse) {
        $name = $file.FullName.Substring($base.Length + 1)
        $path = Get-ProgramPath $base $name
        if ($name -in @($manifestName,'space-history.jsonl','trash-log.jsonl','capacity-history.json','gadget.json')) {
            throw "Non-program file in payload: $name"
        }
        [pscustomobject]@{ name=$name; sha256=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash }
    }
}

function Read-ProgramManifest([string]$Root) {
    $file = Get-ProgramPath $Root $manifestName
    if (![IO.File]::Exists($file)) { return }
    $doc = [IO.File]::ReadAllText($file) | ConvertFrom-Json
    if ($doc.application -ne 'env-tools-app' -or !$doc.files) { throw 'Invalid program manifest' }
    foreach ($entry in $doc.files) {
        if ($entry.sha256 -notmatch '^[a-f0-9]{64}$' -or
            $entry.name -in @($manifestName,'space-history.jsonl','trash-log.jsonl','capacity-history.json','gadget.json')) {
            throw 'Invalid package entry'
        }
        [void](Get-ProgramPath $Root $entry.name)
        $entry
    }
}

function Test-ExistingBuild([string]$Root) {
    $package = Get-ProgramPath $Root 'resources\app\package.json'
    return ([IO.File]::Exists((Get-ProgramPath $Root 'Env-Tools.exe')) -and [IO.File]::Exists($package) -and
        ([IO.File]::ReadAllText($package) | ConvertFrom-Json).name -eq 'env-tools-app')
}

function Assert-InstalledBuild([string]$Root) {
    $exe = Get-ProgramPath $Root 'Env-Tools.exe'
    $env:ELECTRON_RUN_AS_NODE = $null
    $process = Start-Process -FilePath $exe -ArgumentList '--envtools-smoke' -WindowStyle Hidden -PassThru -WorkingDirectory $Root
    [void]$process.Handle
    if (!$process.WaitForExit(45000)) {
        $process.Kill()
        [void]$process.WaitForExit(5000)
        throw 'Application verification timed out'
    }
    if ($process.ExitCode -ne 0) { throw "Application verification failed ($($process.ExitCode))" }
}

function Remove-EmptyParents([string]$Root, [string]$Path) {
    $base = [IO.Path]::GetFullPath($Root).TrimEnd('\') + '\'
    $dir = [IO.Path]::GetDirectoryName($Path)
    while ($dir -and $dir.StartsWith($base, [StringComparison]::OrdinalIgnoreCase)) {
        try { [IO.Directory]::Delete($dir, $false) } catch { break }
        $dir = [IO.Path]::GetDirectoryName($dir)
    }
}

function Install-ProgramFiles([string]$Payload, [string]$Root, [string]$OldRoot) {
    $files = @(Get-ProgramFiles $Payload)
    foreach ($required in @('Env-Tools.exe','Uninstall.exe','resources\app\package.json','resources\VERSION',
        'resources\app\electron\main.js','resources\app\electron\preload.js','resources\app\dist\index.html',
        'resources\app\backend-rs\target\release\env-tools-api.exe')) {
        if ($required -notin $files.name) { throw "Incomplete package: $required" }
    }
    $manifest = Get-ProgramPath $Root $manifestName
    $last = @(Read-ProgramManifest $Root)
    $known = @{}
    foreach ($entry in $last) { $known[$entry.name]=$entry.sha256 }
    $isExisting = Test-ExistingBuild $Root
    $payloadManifest = Get-ProgramPath $Payload $manifestName
    [IO.File]::WriteAllText($payloadManifest, (@{application='env-tools-app'; files=$files} | ConvertTo-Json -Depth 4 -Compress))
    [void][IO.Directory]::CreateDirectory($Root)
    $backup = Get-ProgramPath $Root ('.envtools-rollback-' + [guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($backup)
    $moved = [Collections.Generic.List[object]]::new()
    $written = [Collections.Generic.List[string]]::new()
    $retire = @()
    # Versions <= 0.8.9 co-located the application and history. Only retire
    # matching program names in the registered legacy directory. Never move the root.
    $legacy = Join-Path $env:LOCALAPPDATA 'Env-Tools'
    if ($OldRoot -eq $legacy -and $Root -ne $legacy -and (Test-ExistingBuild $legacy)) {
        foreach ($name in $files.name) {
            $old = Get-ProgramPath $legacy $name
            if ([IO.File]::Exists($old)) { $retire += $old }
        }
    }
    try {
        foreach ($entry in $last) {
            if ($entry.name -in $files.name) { continue }
            $old = Get-ProgramPath $Root $entry.name
            if ([IO.File]::Exists($old) -and (Get-FileHash -LiteralPath $old).Hash -eq $entry.sha256) { $retire += $old }
        }
        foreach ($name in @($files.name) + @($manifestName)) {
            $target = Get-ProgramPath $Root $name
            if ([IO.File]::Exists($target)) {
                if (!$isExisting -and !$last.Count) { throw "File already exists: $target" }
                if ($name -ne $manifestName -and $last.Count -and !$known.ContainsKey($name)) {
                    throw "Unmanaged file already exists: $target"
                }
                $retire += $target
            }
        }
        foreach ($old in $retire) {
            $saved = [IO.Path]::Combine($backup, [string]$moved.Count)
            [IO.File]::Move($old, $saved)
            $moved.Add(@{ path=$old; saved=$saved })
        }
        foreach ($entry in $files) {
            $target = Get-ProgramPath $Root $entry.name
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
            $stream = [IO.File]::Open($target, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
            $written.Add($target)
            try {
                $sourceStream = [IO.File]::OpenRead((Get-ProgramPath $Payload $entry.name))
                try { $sourceStream.CopyTo($stream) } finally { $sourceStream.Dispose() }
            } finally { $stream.Dispose() }
            if ((Get-FileHash -LiteralPath $target).Hash -ne $entry.sha256) { throw "Copy verification failed: $target" }
        }
        [IO.File]::Copy($payloadManifest, $manifest, $false)
        $written.Add($manifest)
        Assert-InstalledBuild $Root
    } catch {
        $failure = $_.Exception.Message
        try {
            foreach ($file in $written) { [IO.File]::Delete($file) }
            foreach ($item in $moved) { [IO.File]::Move($item.saved, $item.path) }
            [IO.Directory]::Delete($backup, $false)
        } catch { throw "$failure. Recovery incomplete, backup at $backup. $($_.Exception.Message)" }
        throw "$failure. Previous files restored."
    }
    foreach ($item in $moved) {
        [IO.File]::Delete($item.saved)
        if ($item.path.StartsWith($legacy + '\', [StringComparison]::OrdinalIgnoreCase)) {
            Remove-EmptyParents $legacy $item.path
        }
    }
    [IO.Directory]::Delete($backup, $false)
}

function Remove-ProgramFiles([string]$Root, [bool]$Clear) {
    $files = @(Read-ProgramManifest $Root)
    if (!$files.Count) { throw 'No installation manifest, existing files were left intact' }
    foreach ($entry in $files) {
        $file = Get-ProgramPath $Root $entry.name
        if ([IO.File]::Exists($file) -and (Get-FileHash -LiteralPath $file).Hash -eq $entry.sha256) {
            [IO.File]::Delete($file)
            Remove-EmptyParents $Root $file
        }
    }
    if ($Clear) {
        $data = Join-Path $env:LOCALAPPDATA 'Env-Tools'
        foreach ($name in @('space-history.jsonl','capacity-history.json','trash-log.jsonl')) {
            [IO.File]::Delete((Get-ProgramPath $data $name))
        }
    }
    [IO.File]::Delete((Get-ProgramPath $Root $manifestName))
}

try {
    if ($Action -eq 'Install') { Install-ProgramFiles $Source $Destination $Previous }
    else { Remove-ProgramFiles $Destination $ClearHistory.IsPresent }
} catch {
    Write-Output $_.Exception.Message
    exit 1
}
exit 0
