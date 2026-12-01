param([switch]$Integrated)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$stage = Join-Path $root 'artifacts/windows-service'
$nodePath = (Get-Command node.exe).Source
$signature = Get-AuthenticodeSignature -LiteralPath $nodePath
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(^|,\s*)O=OpenJS Foundation(,|$)') {
    throw 'The preview requires a Node.js binary signed by the OpenJS Foundation.'
}
if ((& $nodePath -p "process.platform+':'+process.arch+':'+process.versions.node.split('.')[0]") -ne 'win32:x64:24') {
    throw 'The preview requires Windows x64 Node.js 24.'
}

& (Join-Path $PSScriptRoot 'build-windows-service.ps1')
Copy-Item -LiteralPath $nodePath -Destination (Join-Path $stage 'node.exe') -Force

$workerStage = Join-Path $stage 'worker'
if (Test-Path -LiteralPath $workerStage) {
    $resolved = (Resolve-Path -LiteralPath $workerStage).Path
    $expected = Join-Path $root 'artifacts\windows-service\worker'
    if ($resolved -ne $expected -or ((Get-Item -LiteralPath $resolved).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Unexpected Service Preview staging directory.'
    }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
New-Item -ItemType Directory -Path $workerStage | Out-Null
Copy-Item -LiteralPath (Join-Path $root 'src') -Destination $workerStage -Recurse
Copy-Item -LiteralPath (Join-Path $root 'package.json') -Destination $workerStage

Push-Location $root
try {
    $config = if ($Integrated) { 'build/integrated-service.cjs' } else { 'build/service-preview.cjs' }
    & (Join-Path $root 'node_modules/.bin/electron-builder.cmd') --config $config --win nsis --x64
    if ($LASTEXITCODE -ne 0) { throw "Service Preview packaging failed ($LASTEXITCODE)." }
} finally {
    Pop-Location
}
