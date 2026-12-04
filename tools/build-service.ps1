$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path -LiteralPath $compiler)) { throw 'Windows .NET Framework x64 C# compiler not found.' }
$outputDirectory = Join-Path $projectRoot 'artifacts/service'
[void](New-Item -ItemType Directory -Path $outputDirectory -Force)
$outputFile = Join-Path $outputDirectory 'temple-service.exe'
& $compiler /nologo /optimize+ /platform:x64 /target:exe /reference:System.ServiceProcess.dll /reference:System.Security.dll /reference:System.Web.Extensions.dll "/out:$outputFile" (Join-Path $projectRoot 'src/service/WindowsService.cs')
if ($LASTEXITCODE -ne 0) { throw "Service build failed: $LASTEXITCODE" }
Write-Output $outputFile
