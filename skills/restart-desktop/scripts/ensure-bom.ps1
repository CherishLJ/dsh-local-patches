# ensure-bom.ps1 -- rewrite a UTF-8 file WITH a BOM.
# Why: Windows PowerShell 5.1 reads .ps1 files as ANSI (GBK on zh-CN) when there is no BOM,
#      which turns Chinese comments/strings into mojibake and breaks parsing.
# This helper is intentionally ASCII-only so it parses under any PowerShell.
param([Parameter(Mandatory = $true)][string]$Path)

$full = (Resolve-Path -LiteralPath $Path).Path
$text = [System.IO.File]::ReadAllText($full, [System.Text.Encoding]::UTF8)
[System.IO.File]::WriteAllText($full, $text, (New-Object System.Text.UTF8Encoding($true)))
$bytes = [System.IO.File]::ReadAllBytes($full)[0..2]
Write-Host ('BOM ensured: {0} (first bytes: {1})' -f $full, ($bytes -join ','))
