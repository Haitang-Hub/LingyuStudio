param(
  [Parameter(Mandatory = $true)][string]$InputPath,
  [Parameter(Mandatory = $true)][string]$OutputPath
)

# 文档 → PDF 转换脚本
# 按序尝试本机可用的文字处理引擎：Microsoft Word → WPS 文字（KWPS.Application），
# 两者 COM 接口同构（Documents.Open / SaveAs）。全部失败时抛出各引擎的原始错误。
$ErrorActionPreference = 'Stop'
$app = $null
$doc = $null
$engineErrors = @()

try {
  if (-not (Test-Path -LiteralPath $InputPath)) {
    throw 'Input file not found: ' + $InputPath
  }

  foreach ($progId in @('Word.Application', 'KWPS.Application')) {
    try {
      $app = New-Object -ComObject $progId
      $app.Visible = $false
      try { $app.DisplayAlerts = 0 } catch { }
      try { $app.AutomationSecurity = 3 } catch { }
      [ref]$confirmConversions = $false
      [ref]$readOnly = $true
      $doc = $app.Documents.Open($InputPath, $confirmConversions, $readOnly)
      break
    } catch {
      $engineErrors += "$progId : $($_.Exception.Message)"
      if ($doc -ne $null) { try { $doc.Close($false) } catch { }; $doc = $null }
      if ($app -ne $null) {
        try { $app.Quit() } catch { }
        try { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($app) | Out-Null } catch { }
        $app = $null
      }
    }
  }

  if ($app -eq $null -or $doc -eq $null) {
    throw 'no engine available: ' + ($engineErrors -join ' | ')
  }

  # wdFormatPDF = 17
  # Prefer ExportAsFixedFormat with CreateBookmarks=1 (heading bookmarks) so the
  # Word Navigation Pane structure becomes the PDF outline. Fall back to SaveAs
  # for engines (e.g. WPS) that do not accept the full parameter list.
  try {
    $doc.ExportAsFixedFormat($OutputPath, 17, $false, 0, 0, 1, 1, 0, $true, $true, 1, $true, $true, $false)
  } catch {
    [ref]$pdfPath = $OutputPath
    [ref]$pdfFormat = 17
    $doc.SaveAs($pdfPath, $pdfFormat)
  }

  if (-not (Test-Path -LiteralPath $OutputPath)) {
    throw 'PDF output was not created: ' + $OutputPath
  }

  Write-Output 'OK'
} catch {
  Write-Error $_.Exception.Message
  exit 1
} finally {
  if ($doc -ne $null) {
    try { [ref]$noSave = $false; $doc.Close($noSave) } catch { }
  }
  if ($app -ne $null) {
    try { [ref]$noSave = $false; $app.Quit($noSave) } catch { }
    try { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($app) | Out-Null } catch { }
  }
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
}
