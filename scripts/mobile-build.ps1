# FRF Race - one-command native builds (Windows + Android SDK).
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts/mobile-build.ps1 -Platform android -Variant debug
#   powershell -ExecutionPolicy Bypass -File scripts/mobile-build.ps1 -Platform android -Variant release
# Release signing: set env FRF_KEYSTORE_PATH / FRF_KEYSTORE_PASSWORD /
# FRF_KEY_ALIAS / FRF_KEY_PASSWORD (or android/keystore.properties - gitignored).
# Output: android/app/build/outputs/apk/<variant>/app-<variant>.apk
#         android/app/build/outputs/bundle/release/app-release.aab
param(
    [ValidateSet('android', 'ios')]
    [string]$Platform = 'android',
    [ValidateSet('debug', 'release')]
    [string]$Variant = 'debug'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not $env:ANDROID_HOME -and (Test-Path "$env:LOCALAPPDATA\Android\Sdk")) {
    $env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
}

Write-Host 'Staging web build (scripts/stage-www.ps1)...'
& powershell -ExecutionPolicy Bypass -File scripts/stage-www.ps1
if ($LASTEXITCODE -ne 0) { throw "stage-www failed ($LASTEXITCODE)" }

Write-Host "Syncing Capacitor ($Platform)..."
npx cap sync $Platform
if ($LASTEXITCODE -ne 0) { throw "cap sync failed ($LASTEXITCODE)" }

if ($Platform -eq 'ios') {
    Write-Host 'iOS project synced. Archive from Xcode on a Mac (see docs/STORE-SUBMISSION.md).'
    exit 0
}

Push-Location android
try {
    if ($Variant -eq 'release') {
        Write-Host 'Building signed release bundle (Play Store AAB)...'
        .\gradlew bundleRelease --console=plain
        if ($LASTEXITCODE -ne 0) { throw "bundleRelease failed ($LASTEXITCODE)" }
        Write-Host 'AAB: android/app/build/outputs/bundle/release/app-release.aab'
    } else {
        Write-Host 'Building debug APK...'
        .\gradlew assembleDebug --console=plain
        if ($LASTEXITCODE -ne 0) { throw "assembleDebug failed ($LASTEXITCODE)" }
        Write-Host 'APK: android/app/build/outputs/apk/debug/app-debug.apk'
    }
} finally {
    Pop-Location
}
