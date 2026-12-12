param(
    [string]$ProfileDir,
    [string]$LastGoodPath,
    [string[]]$Require = @()
)
$ErrorActionPreference = 'Stop'
if (-not $ProfileDir) {
    $home = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
    $ProfileDir = Join-Path $home 'profiles\desktop'
}
if (-not $LastGoodPath) {
    $home = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
    $LastGoodPath = Join-Path $home 'logs\daily-plugin-maintenance\last-good-bundles.json'
}
$node = (Get-Command node.exe -ErrorAction Stop).Source
$script = Join-Path $PSScriptRoot 'pre-relaunch-bundles.mjs'
$arguments = @('--profile-dir', $ProfileDir, '--last-good', $LastGoodPath)
foreach ($name in $Require) { $arguments += @('--require', $name) }
& $node $script @arguments
exit $LASTEXITCODE
