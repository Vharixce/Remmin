# Packages dist\win-unpacked as the portable Remmin zip (no installer).
# Adds PORTABLE.txt first: its presence next to Remmin.exe is how the app knows it is
# running portable and should self-update from GitHub releases instead of using the
# NSIS/electron-updater path. Run electron-builder (dir or nsis target) before this script.
# Usage: powershell -NoProfile -File make-portable.ps1 [-Version x.y.z]
param([string]$Version = "")

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not $Version) {
    $pkg = Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
    $Version = $pkg.version
}

$unpacked = Join-Path $root 'dist\win-unpacked'
if (-not (Test-Path $unpacked)) { throw "dist\win-unpacked not found; run electron-builder first" }

Set-Content -Path (Join-Path $unpacked 'PORTABLE.txt') -Value 'Portable build: self-updates from GitHub releases.' -Encoding ASCII

$zip = Join-Path $root "dist\Remmin-portable-$Version.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $unpacked '*') -DestinationPath $zip -Force
Write-Host "Portable zip written: $zip"
