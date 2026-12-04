$ErrorActionPreference = 'Stop'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) {
  throw 'Windows .NET Framework x64 C# compiler not found.'
}

$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$source = Join-Path $root 'src\windows-service\ServiceHost.cs'
$output = Join-Path $root 'artifacts\windows-service'
New-Item -ItemType Directory -Path $output -Force | Out-Null
$binary = Join-Path $output 'TempleTunnelService.exe'
& $compiler /nologo /optimize+ /platform:x64 /target:exe /reference:System.ServiceProcess.dll /reference:System.Security.dll "/out:$binary" $source
if ($LASTEXITCODE -ne 0) { throw "Windows service build failed with exit code $LASTEXITCODE." }
& (Join-Path $PSScriptRoot 'build-network-guard.cmd') $output
if ($LASTEXITCODE -ne 0) { throw "Windows service WFP helper build failed with exit code $LASTEXITCODE." }
Write-Output $binary
