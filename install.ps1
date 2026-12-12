[CmdletBinding()]
param([string]$Prefix = "$env:LOCALAPPDATA\arsi-evaluator", [switch]$Force, [switch]$NoModifyPath)
$ErrorActionPreference = "Stop"
$tools = Get-Content -LiteralPath "$PSScriptRoot/scripts/toolchain.json" -Raw | ConvertFrom-Json
if ($env:PROCESSOR_ARCHITECTURE -ne "AMD64") { throw "Windows x64 required" }
$file = "node-v$($tools.node)-win-x64.zip"
$base = if ($env:EVALUATOR_NODE_MIRROR) { $env:EVALUATOR_NODE_MIRROR.TrimEnd("/") } else { "https://nodejs.org/dist" }
$tmp = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ("arsi-bootstrap-" + [guid]::NewGuid()))
try {
  if ($tmp.PSDrive.Free -lt 300MB) { throw "Insufficient bootstrap space" }
  $zip = Join-Path $tmp.FullName $file
  if ($env:EVALUATOR_INSTALL_CACHE_DIR) {
    $dir = Join-Path $env:EVALUATOR_INSTALL_CACHE_DIR "node"
    [IO.Directory]::CreateDirectory($dir) | Out-Null
    $cached = Join-Path $dir $file
    if (Test-Path -LiteralPath $cached -PathType Leaf) { Copy-Item -LiteralPath $cached -Destination $zip }
  }
  if ((Test-Path -LiteralPath $zip) -and (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -eq $tools.archives.$file) {
    Write-Host "Verified cached $file"
  } else {
    Invoke-WebRequest -UseBasicParsing -Uri "$base/v$($tools.node)/$file" -OutFile $zip
    if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $tools.archives.$file) { throw "Node SHA-256 mismatch" }
    if ($env:EVALUATOR_INSTALL_CACHE_DIR) { Copy-Item -LiteralPath $zip -Destination $cached -Force }
  }
  Expand-Archive -LiteralPath $zip -DestinationPath $tmp.FullName
  $options = @("--prefix", $Prefix)
  if ($Force) { $options += "--force" }
  if ($NoModifyPath) { $options += "--no-modify-path" }
  & "$($tmp.FullName)\node-v$($tools.node)-win-x64\node.exe" "$PSScriptRoot/scripts/installer/install.mjs" @options
  if ($LASTEXITCODE -ne 0) { throw "Evaluator installation failed" }
} finally {
  if ((Resolve-Path -LiteralPath $tmp.FullName).Path -eq $tmp.FullName -and $tmp.Parent.FullName -eq [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd("\")) {
    Remove-Item -LiteralPath $tmp.FullName -Recurse -Force
  }
}
