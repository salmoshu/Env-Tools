# Shared by the standalone installer and the AI tools bootstrap.
function Get-NodeRuntime([string]$Node = 'node.exe', [string]$Npm = 'npm.cmd') {
    if (!$Node -or !$Npm) { return $null }
    try {
        $v = [string](& $Node --version 2>$null)
        if ($LASTEXITCODE -ne 0 -or $v -notmatch '^v(\d+)\.\d+\.\d+$' -or [int]$Matches[1] -lt 18) { return $null }
        $n = [string](& $Npm --version 2>$null)
        if ($LASTEXITCODE -ne 0 -or $n -notmatch '^(\d+)\.\d+\.\d+$' -or [int]$Matches[1] -lt 8) { return $null }
        return "node $v, npm $n"
    } catch {
        return $null
    }
}
