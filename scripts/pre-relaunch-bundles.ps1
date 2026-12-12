param(
    [string]$ProfileDir,
    [string]$LastGoodPath,
    [string[]]$Require = @()
)
$ErrorActionPreference = 'Stop'
if (-not $ProfileDir) {
    $dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
    $ProfileDir = Join-Path $dshHome 'profiles\desktop'
}
if (-not $LastGoodPath) {
    $dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
    $LastGoodPath = Join-Path $dshHome 'logs\daily-plugin-maintenance\last-good-bundles.json'
}
$node = (Get-Command node.exe -ErrorAction Stop).Source
$script = Join-Path $PSScriptRoot 'pre-relaunch-bundles.mjs'
$arguments = @('--profile-dir', $ProfileDir, '--last-good', $LastGoodPath)
foreach ($name in $Require) { $arguments += @('--require', $name) }
& $node $script @arguments
exit $LASTEXITCODE
