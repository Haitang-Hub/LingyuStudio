param(
  [Parameter(Mandatory = $true)][string]$Root,
  [Parameter(Mandatory = $true)][Alias('Exe', 'Executable')][string]$ExePath
)

# Exit 0 when the built exe is up to date, exit 1 when sources are newer.
if (-not (Test-Path -LiteralPath $ExePath)) { exit 1 }

$exeTime = (Get-Item -LiteralPath $ExePath).LastWriteTimeUtc
$relRoots = @(
  'apps\lingyu\src',
  'apps\lingyu\index.html',
  'apps\lingyu\vite.config.ts',
  'apps\lingyu\package.json',
  'packages',
  'apps\lingyu\src-tauri\src',
  'apps\lingyu\src-tauri\build.rs',
  'apps\lingyu\src-tauri\tauri.conf.json',
  'apps\lingyu\src-tauri\Cargo.toml',
  'pnpm-lock.yaml'
)
$paths = $relRoots | ForEach-Object { Join-Path $Root $_ } | Where-Object { Test-Path -LiteralPath $_ }
$newest = Get-ChildItem -LiteralPath $paths -Recurse -File -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -notmatch '\\node_modules\\|\\target\\|\\dist\\' } |
  Sort-Object LastWriteTimeUtc -Descending |
  Select-Object -First 1

if ($newest -and $newest.LastWriteTimeUtc -gt $exeTime) { exit 1 }
exit 0
