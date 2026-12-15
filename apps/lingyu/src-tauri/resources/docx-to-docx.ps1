param(
  [Parameter(Mandatory = $true)][string]$InputPath,
  [Parameter(Mandatory = $true)][string]$OutputPath
)

# 老式 .doc → .docx 转换脚本
# 按序尝试本机可用的文字处理引擎：Microsoft Word → WPS 文字（KWPS.Application），
# 两者 COM 接口同构（Documents.Open / SaveAs）。全部失败时抛出各引擎的原始错误，
# 供上层透传真实原因，而不是笼统的「转换失败」。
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

  # wdFormatXMLDocument = 12 (docx). Some Office/WPS builds reject [ref] int args,
  # so pass values directly; fall back to SaveAs when SaveAs2 is unavailable.
  try {
    $doc.SaveAs2([string]$OutputPath, [int]12)
  } catch {
    $doc.SaveAs([string]$OutputPath, [int]12)
  }

  if (-not (Test-Path -LiteralPath $OutputPath)) {
    throw 'DOCX output was not created: ' + $OutputPath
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
