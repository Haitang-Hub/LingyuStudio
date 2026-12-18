param(
  [string]$Root = (Split-Path -Parent $PSScriptRoot)
)

# Lingyu launcher: rebuild when any input changed, sync the installed copy by
# content hash, then start the newest build. Kept ASCII-only (no BOM, CRLF)
# so Windows PowerShell 5.1 reads it correctly.

$ErrorActionPreference = 'Stop'
$scriptDir = $PSScriptRoot
$exe = Join-Path $Root 'apps\lingyu\src-tauri\target\release\lingyu.exe'
$releaseRes = Join-Path (Split-Path -Parent $exe) 'resources'
$staleScript = Join-Path $scriptDir 'check-build-stale.ps1'
$resolveScript = Join-Path $scriptDir 'resolve-installed.ps1'

function Step([string]$text) { Write-Host "[Lingyu] $text" }
function Fail([string]$text) {
  Write-Host "[!] $text" -ForegroundColor Red
  exit 1
}
function FileHash([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) { return '' }
  return (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
}
function Test-Stale {
  & $staleScript -Root $Root -ExePath $exe | Out-Null
  return ($LASTEXITCODE -ne 0)
}
function Stop-App {
  Get-Process -Name lingyu -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
}

# ---- locate pnpm (fallback: npx pnpm@12.23.0) ----
$pnpmPath = Get-Command pnpm -ErrorAction SilentlyContinue
if ($pnpmPath) {
  $runnerExe = $pnpmPath.Source
  $runnerArgs = @()
} else {
  $npxPath = Get-Command npx -ErrorAction SilentlyContinue
  if (-not $npxPath) { Fail 'Neither pnpm nor npx was found in PATH. Install Node.js first: https://nodejs.org' }
  $runnerExe = $npxPath.Source
  $runnerArgs = @('pnpm@12.23.0')
}

# ---- installed copy (keeps the taskbar icon) ----
$installedLines = @(& $resolveScript)
$installed = if ($installedLines.Count -gt 0) { [string]$installedLines[0] } else { '' }
$installedRes = if ($installed) { Join-Path (Split-Path -Parent $installed) 'resources' } else { '' }

# ---- rebuild when needed ----
$needBuild = -not (Test-Path -LiteralPath $exe)
if (-not $needBuild) { $needBuild = Test-Stale }
if ($needBuild) {
  Step 'Source files changed since last build, rebuilding ...'
  Step 'Building the release app (takes a few minutes) ...'
  Stop-App
  Push-Location -LiteralPath $Root
  try {
    $buildArgs = @($runnerArgs) + @('--filter', '@lingyu/lingyu', 'tauri', 'build', '--no-bundle')
    & $runnerExe @buildArgs
    $buildCode = $LASTEXITCODE
  } finally {
    Pop-Location
  }
  if ($buildCode -ne 0) { Fail 'Build failed. The old exe was not started. Run "pnpm dev" for a development build with logs.' }
  if (-not (Test-Path -LiteralPath $exe)) { Fail 'Build finished but the exe was not found.' }
  if (Test-Stale) { Fail 'Built exe is still older than the source files. Please rebuild.' }
}

# ---- sync the installed copy by content, not timestamps ----
if ($installed -and -not (Test-Path -LiteralPath $installed -PathType Leaf)) {
  Step 'Installed copy not found; launching the rebuilt exe instead.'
  $installed = ''
  $installedRes = ''
}
if ($installed) {
  $buildHash = FileHash $exe
  if ((FileHash $installed) -ne $buildHash) {
    Step 'Updating installed copy so the taskbar keeps the app icon ...'
    Stop-App
    try {
      Copy-Item -LiteralPath $exe -Destination $installed -Force
    } catch {
      Step 'Could not update the installed copy; launching the rebuilt exe instead.'
      $installed = ''
      $installedRes = ''
    }
    if ($installed -and (FileHash $installed) -ne $buildHash) {
      Step 'Installed copy does not match the build; launching the rebuilt exe instead.'
      $installed = ''
      $installedRes = ''
    }
  }
  if ($installed -and $installedRes -and (Test-Path -LiteralPath $releaseRes)) {
    & robocopy $releaseRes $installedRes /E /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) {
      Step 'Could not sync bundled resources; launching the rebuilt exe instead.'
      $installed = ''
    }
  }
}

# ---- start ----
$target = if ($installed) { $installed } else { $exe }
Step "Launching $target"
Start-Process -FilePath $target
exit 0
