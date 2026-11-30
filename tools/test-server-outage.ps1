#Requires -RunAsAdministrator
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string]$BuildDirectory,

    [Parameter(Mandatory)]
    [ValidateCount(1, 2)]
    [string[]]$Peer
)

$ErrorActionPreference = 'Stop'
$buildPath = (Resolve-Path -LiteralPath $BuildDirectory).Path
if (-not (Test-Path -LiteralPath (Join-Path $buildPath 'Temple Tunnel.exe') -PathType Leaf)) {
    throw 'BuildDirectory must point to a packaged Temple Tunnel directory.'
}
$programs = @(
    (Join-Path $buildPath 'resources\bin\sing-box.exe')
    (Join-Path $buildPath 'resources\bin\xray\xray.exe')
)
foreach ($program in $programs) {
    if (-not (Test-Path -LiteralPath $program -PathType Leaf)) {
        throw "Packaged core not found: $program"
    }
}

$endpoints = foreach ($entry in $Peer) {
    $parts = $entry.Split(',')
    $protocol, $addressText, $portText = $parts
    $address = $null
    $port = 0
    if ($parts.Count -ne 3 -or $protocol -notin @('TCP', 'UDP') -or
        $addressText -notmatch '[.:]' -or -not [IPAddress]::TryParse($addressText, [ref]$address) -or
        -not [int]::TryParse($portText, [ref]$port) -or $port -lt 1 -or $port -gt 65535) {
        throw 'Use TCP,IP,port or UDP,IP,port with the literal address of each test peer.'
    }
    [pscustomobject]@{ Protocol = $protocol; Address = $address.ToString(); Port = $port }
}
if (@($endpoints | ForEach-Object { "$($_.Protocol)/$($_.Address)/$($_.Port)" } | Select-Object -Unique).Count -ne $Peer.Count) {
    throw 'Specify distinct test endpoints.'
}

$runName = 'TempleTunnelLiveTest-' + [Guid]::NewGuid().ToString('N')
$ruleNames = [System.Collections.Generic.List[string]]::new()
Write-Host "Temporary firewall rules: $runName-*"
try {
    foreach ($endpoint in $endpoints) {
        foreach ($program in $programs) {
            $name = "$runName-$($ruleNames.Count)"
            $ruleNames.Add($name)
            $rule = @{
                Name = $name; DisplayName = $name; Direction = 'Outbound'; Action = 'Block'
                Program = $program; Protocol = $endpoint.Protocol; RemoteAddress = $endpoint.Address
                RemotePort = $endpoint.Port; Profile = 'Any'
            }
            New-NetFirewallRule @rule | Out-Null
        }
    }
    Write-Host "Rules installed at $(Get-Date -Format o)."
    [void](Read-Host 'Press Enter after the VPN scenario to remove these rules')
} finally {
    foreach ($name in $ruleNames) {
        $rule = Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue
        if ($rule) {
            try { $rule | Remove-NetFirewallRule -ErrorAction Stop }
            catch { Write-Warning "Could not remove $name. $($_.Exception.Message)" }
        }
    }
    if (Get-NetFirewallRule -Name "$runName-*" -ErrorAction SilentlyContinue) {
        throw "Temporary firewall rules remain. Remove only rules named $runName-*."
    }
    Write-Host "Rules removed at $(Get-Date -Format o)."
}
