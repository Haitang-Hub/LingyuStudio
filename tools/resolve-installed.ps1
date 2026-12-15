$ErrorActionPreference = 'SilentlyContinue'

$ws = New-Object -ComObject WScript.Shell
$roots = @(
  [Environment]::GetFolderPath('Desktop'),
  [Environment]::GetFolderPath('CommonDesktopDirectory'),
  [Environment]::GetFolderPath('StartMenu'),
  [Environment]::GetFolderPath('CommonStartMenu')
)

foreach ($root in $roots) {
  if (-not $root -or -not (Test-Path -LiteralPath $root)) { continue }
  $links = Get-ChildItem -LiteralPath $root -Recurse -Filter '*.lnk' -File
  foreach ($link in $links) {
    try {
      $shortcut = $ws.CreateShortcut($link.FullName)
      $target = $shortcut.TargetPath
      if ($target -and (Split-Path -Path $target -Leaf) -ieq 'lingyu.exe' -and (Test-Path -LiteralPath $target)) {
        $target
        exit 0
      }
    } catch {
      continue
    }
  }
}
