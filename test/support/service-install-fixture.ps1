param([Parameter(Mandatory)][string]$Helper)
$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$tree = [Management.Automation.Language.Parser]::ParseFile($Helper, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw $errors[0] }
foreach ($node in $tree.FindAll({param($current)
    $current -is [Management.Automation.Language.FunctionDefinitionAst] -and
    $current.Name -in @('Get-RegisteredService','Remove-PreviewService')
}, $true)) {
    . ([scriptblock]::Create($node.Extent.Text))
}

$name = 'TempleTunnelService-6f29a4c3801e'
$hostExe = 'C:\Program Files\Temple Tunnel Service Preview\resources\service\TempleTunnelService.exe'
$ownerFile = 'fixture-owner'
$owner = 'S-1-5-21-1-2-3-1000'
$guardOwner = '97c75d14-033c-42d7-a317-4bdb795ab25b'
$script:events = [Collections.Generic.List[string]]::new()
$script:removed = $false
$currentPath = '"' + $hostExe + '" serve ' + $name + ' ' + $owner
$guardState = 'active'

function Get-CimInstance { return [pscustomobject]@{ PathName=$currentPath } }
function Stop-Service { $script:events.Add('stop') }
function Get-Service {
    if (!$script:removed) {
        $fixture = [pscustomobject]@{}
        $fixture | Add-Member -MemberType ScriptMethod -Name WaitForStatus -Value { $script:events.Add('wait') }
        return $fixture
    }
}
function Test-Path { return $true }
function Get-Content { return $guardOwner }
function Invoke-ServiceControl {
    $script:events.Add($args[0])
    $script:removed = $true
}
$guard = {
    if ($args[2] -ne $guardOwner) { throw 'Incorrect WFP owner' }
    $script:events.Add($args[0])
    $global:LASTEXITCODE = 0
    if ($args[0] -eq 'status-owned') { return $guardState }
}

Remove-PreviewService
$owned = $script:events.ToArray()
$script:events.Clear()
$script:removed = $false
$guardState = 'foreign'
Remove-PreviewService
$foreign = $script:events.ToArray()
$script:events.Clear()
$currentPath = '"C:\Different\TempleTunnelService.exe" serve ' + $name + ' ' + $owner
$mismatch = $false
try { Remove-PreviewService } catch {
    $mismatch = ($_.Exception.Message -like '*different installation*' -and !$script:events.Count)
}
@{ owned=$owned; foreign=$foreign; mismatch=$mismatch } | ConvertTo-Json -Compress
