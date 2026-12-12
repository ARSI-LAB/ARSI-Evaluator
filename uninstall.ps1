param([string]$Prefix = "$env:LOCALAPPDATA\arsi-evaluator")
$ErrorActionPreference = "Stop"
$tmp = New-TemporaryFile
$exe = "$($tmp.FullName).exe"
try {
  Copy-Item -LiteralPath "$Prefix\installation\node\node.exe" -Destination $exe
  & $exe "$PSScriptRoot/scripts/installer/install.mjs" --uninstall --prefix $Prefix
  if ($LASTEXITCODE -ne 0) { throw "Evaluator uninstall failed" }
} finally {
  Remove-Item -LiteralPath $tmp.FullName,$exe -ErrorAction SilentlyContinue
}
