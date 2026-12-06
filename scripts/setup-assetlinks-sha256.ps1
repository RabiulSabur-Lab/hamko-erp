<#
.SYNOPSIS
  Extracts the Android App Links SHA-256 certificate fingerprint from an APK or Keystore
  and automatically updates public/.well-known/assetlinks.json for com.hamko.erp.

.EXAMPLES
  # 1. From a built APK (e.g. downloaded from GitHub Actions or Android Studio):
  .\scripts\setup-assetlinks-sha256.ps1 -ApkPath "C:\path\to\Hamko-ERP.apk"

  # 2. From a release/debug keystore (.jks / .keystore):
  .\scripts\setup-assetlinks-sha256.ps1 -KeystorePath "android\app\hamko-release.jks" -Alias "hamko-erp"

  # 3. Directly from a known SHA-256 fingerprint (e.g. Google Play App Signing):
  .\scripts\setup-assetlinks-sha256.ps1 -Sha256 "AA:BB:CC:..."
#>
param(
  [string]$ApkPath,
  [string]$KeystorePath,
  [string]$Alias = "hamko-erp",
  [string]$StorePass,
  [string]$Sha256,
  [switch]$Append
)

$ErrorActionPreference = "Stop"

function Resolve-Keytool {
  $candidates = @(
    "C:\Users\Hamko\.jdks\jdk-21.0.13.1+2\bin\keytool.exe",
    "$env:JAVA_HOME\bin\keytool.exe"
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path $c)) { return $c }
  }
  $cmd = Get-Command keytool -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  throw "keytool.exe not found. Please install JDK 21 or set JAVA_HOME."
}

$extracted = $null

if ($Sha256) {
  $extracted = $Sha256.Trim().ToUpperInvariant()
} elseif ($ApkPath) {
  if (-not (Test-Path $ApkPath)) { throw "APK file not found: $ApkPath" }
  $keytool = Resolve-Keytool
  $out = & $keytool -printcert -jarfile $ApkPath 2>&1
  $line = $out | Select-String -Pattern "SHA256:\s*([0-9A-Fa-f:]+)" | Select-Object -First 1
  if (-not $line) { throw "Could not extract SHA-256 from APK:`n$($out -join "`n")" }
  $extracted = $line.Matches[0].Groups[1].Value.Trim().ToUpperInvariant()
} elseif ($KeystorePath) {
  if (-not (Test-Path $KeystorePath)) { throw "Keystore file not found: $KeystorePath" }
  $keytool = Resolve-Keytool
  $ktArgs = @("-list", "-v", "-keystore", $KeystorePath, "-alias", $Alias)
  if ($StorePass) { $ktArgs += @("-storepass", $StorePass) }
  $out = & $keytool @ktArgs 2>&1
  $line = $out | Select-String -Pattern "SHA256:\s*([0-9A-Fa-f:]+)" | Select-Object -First 1
  if (-not $line) { throw "Could not extract SHA-256 from Keystore:`n$($out -join "`n")" }
  $extracted = $line.Matches[0].Groups[1].Value.Trim().ToUpperInvariant()
} else {
  throw "Provide one of -ApkPath, -KeystorePath, or -Sha256."
}

if ($extracted -notmatch "^([0-9A-F]{2}:){31}[0-9A-F]{2}$") {
  throw "Invalid SHA-256 fingerprint format: '$extracted'. Expected 32 colon-separated hex bytes (e.g. AA:BB:...:FF)."
}

$projectRoot = Split-Path -Parent $PSScriptRoot
$assetLinksPath = Join-Path $projectRoot "public\.well-known\assetlinks.json"
$fingerprints = New-Object System.Collections.Generic.List[string]

if ($Append -and (Test-Path $assetLinksPath)) {
  try {
    $existing = Get-Content $assetLinksPath -Raw | ConvertFrom-Json
    foreach ($fp in $existing[0].target.sha256_cert_fingerprints) {
      if ($fp -match "^([0-9A-F]{2}:){31}[0-9A-F]{2}$" -and -not $fingerprints.Contains($fp)) {
        $fingerprints.Add($fp)
      }
    }
  } catch {
    # Ignore malformed existing file
  }
}

if (-not $fingerprints.Contains($extracted)) {
  $fingerprints.Add($extracted)
}

$payload = @(
  [ordered]@{
    relation = @("delegate_permission/common.handle_all_urls")
    target = [ordered]@{
      namespace = "android_app"
      package_name = "com.hamko.erp"
      sha256_cert_fingerprints = @($fingerprints)
    }
  }
)

$dir = Split-Path -Parent $assetLinksPath
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }

$json = ConvertTo-Json -InputObject $payload -Depth 5
[System.IO.File]::WriteAllText($assetLinksPath, $json + "`n", (New-Object System.Text.UTF8Encoding($false)))

Write-Host "Updated $assetLinksPath successfully!" -ForegroundColor Green
Write-Host "Package Name : com.hamko.erp"
Write-Host "SHA-256      : $extracted"
