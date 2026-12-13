param([Parameter(Mandatory=$true)][string]$IntermediateDirectory)
$ErrorActionPreference = 'Stop'
$sourceRoot = [IO.Path]::GetFullPath($PSScriptRoot)
$workspace = [IO.Path]::GetFullPath((Join-Path $sourceRoot '../../../../../..'))
$intermediate = [IO.Path]::GetFullPath($IntermediateDirectory)
$taskRoot = [IO.Path]::GetFullPath((Join-Path $workspace '.trellis/tasks/10-11-cli-bridge-core-agy/production-restricted-backend-20261017'))
if (-not $intermediate.StartsWith($taskRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'Build intermediates must be in the assigned task root' }
$asset = [IO.Path]::GetFullPath((Join-Path $sourceRoot '../../resources/agy-bridge/native/win32-x64'))
New-Item -ItemType Directory -Force -Path $intermediate,$asset | Out-Null
$inputs = @('RestrictedTokenCore.c','entry.c','build.ps1') | ForEach-Object { @{ path=$_; sha256=(Get-FileHash -LiteralPath (Join-Path $sourceRoot $_) -Algorithm SHA256).Hash.ToLowerInvariant() } }
$manifestPath=Join-Path $asset 'integrity.json'
$output=Join-Path $asset 'closure-agy-launch.exe'
if ((Test-Path -LiteralPath $manifestPath) -and (Test-Path -LiteralPath $output)) {
  $prior=Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
  if ((@($prior.inputs | ForEach-Object { $_.path + ':' + $_.sha256 } | Sort-Object) -join '|') -eq (@($inputs | ForEach-Object { $_.path + ':' + $_.sha256 } | Sort-Object) -join '|') -and $prior.sha256 -eq (Get-FileHash -LiteralPath $output -Algorithm SHA256).Hash.ToLowerInvariant()) { Write-Output 'Unchanged native inputs and output: artifact preserved'; exit 0 }
}
$setup='C:\Program Files\Microsoft Visual Studio\18\Community\VC\Auxiliary\Build\vcvars64.bat'
if (-not (Test-Path -LiteralPath $setup)) { throw 'Existing x64 Visual Studio compiler is required; no installation fallback' }
$command=Join-Path $intermediate 'compile.cmd'
$candidate=Join-Path $intermediate 'closure-agy-launch.exe'
@"
@echo off
setlocal
set VSCMD_SKIP_SENDTELEMETRY=1
set TEMP=$intermediate
set TMP=$intermediate
call "$setup"
if errorlevel 1 exit /b %errorlevel%
cl /nologo /MT /O2 /W4 /D_CRT_SECURE_NO_WARNINGS /Fo"$intermediate/" /Fe"$candidate" "$sourceRoot\RestrictedTokenCore.c" "$sourceRoot\entry.c" /link /Brepro Advapi32.lib Bcrypt.lib
exit /b %errorlevel%
"@ | Set-Content -LiteralPath $command -Encoding ascii
& $env:COMSPEC /d /c $command
if ($LASTEXITCODE -ne 0) { throw "Native compiler failed: $LASTEXITCODE" }
Copy-Item -LiteralPath $candidate -Destination $output -Force
@{ protocol=2; platform='win32'; arch='x64'; name='closure-agy-launch.exe'; sha256=(Get-FileHash -LiteralPath $output -Algorithm SHA256).Hash.ToLowerInvariant(); inputs=$inputs } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $manifestPath -Encoding utf8
