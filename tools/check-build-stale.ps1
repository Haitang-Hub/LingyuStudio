param(
  [Parameter(Mandatory = $true)][string]$Root,
  [Parameter(Mandatory = $true)][Alias('Exe', 'Executable')][string]$ExePath
)

# Exit 0 when the built exe is up to date, exit 1 when an input is newer.
# Anything that ends up inside the exe, embedded as frontend assets, or next
# to it as a bundled resource must be listed here, otherwise the launcher
# would silently start an old build.
if (-not (Test-Path -LiteralPath $ExePath)) { exit 1 }

$exeTime = (Get-Item -LiteralPath $ExePath).LastWriteTimeUtc
$relRoots = @(
  # frontend sources, entry pages and build config
  'apps\lingyu\src',
  'apps\lingyu\studio.html',
  'apps\lingyu\panel.html',
  'apps\lingyu\pill.html',
  'apps\lingyu\snip.html',
  'apps\lingyu\vite.config.ts',
  'apps\lingyu\tsconfig.json',
  'apps\lingyu\package.json',
  # frontend output embedded by the tauri build
  'apps\lingyu\dist',
  # workspace libraries bundled into the frontend
  'packages',
  # rust side, config and bundled resources
  'apps\lingyu\src-tauri\src',
  'apps\lingyu\src-tauri\build.rs',
  'apps\lingyu\src-tauri\tauri.conf.json',
  'apps\lingyu\src-tauri\Cargo.toml',
  'apps\lingyu\src-tauri\Cargo.lock',
  'apps\lingyu\src-tauri\capabilities',
  'apps\lingyu\src-tauri\icons',
  'apps\lingyu\src-tauri\resources',
  # workspace level inputs
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.base.json',
  'tsconfig.json',
  'Cargo.lock',
  'Cargo.toml'
)
$paths = @($relRoots | ForEach-Object { Join-Path $Root $_ } | Where-Object { Test-Path -LiteralPath $_ })
# No inputs found means the root is wrong: fail safe and force a rebuild.
if ($paths.Count -eq 0) { exit 1 }

$newest = Get-ChildItem -LiteralPath $paths -Recurse -File -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -notmatch '\\node_modules\\|\\target\\' } |
  Sort-Object LastWriteTimeUtc -Descending |
  Select-Object -First 1

if ($newest -and $newest.LastWriteTimeUtc -gt $exeTime) { exit 1 }
exit 0
