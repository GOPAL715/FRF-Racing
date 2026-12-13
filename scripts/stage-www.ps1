<#
.SYNOPSIS
  Stage the web build into www/ for Capacitor (npx cap sync afterwards).
.DESCRIPTION
  Copies the exact file set Capacitor bundles (see capacitor.config.json
  webDir). Safe to re-run; www/ is git-ignored.
#>
$ErrorActionPreference = 'Stop'
$root = Join-Path $PSScriptRoot '..'
$www = Join-Path $root 'www'
New-Item -ItemType Directory -Force -Path $www | Out-Null
$files = @('index.html', 'game.js', 'sw.js', 'style.css', 'manifest.webmanifest', 'icon.svg', 'privacy.html', 'terms.html')
foreach ($f in $files) { Copy-Item (Join-Path $root $f) (Join-Path $www $f) -Force }
Copy-Item -Recurse -Force (Join-Path $root 'client') (Join-Path $www 'client')
Write-Host "Staged web build -> $www"
Write-Host 'Next: npx cap sync'
