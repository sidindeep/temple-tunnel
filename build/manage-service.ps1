param(
    [Parameter(Mandatory)][ValidateSet('Prepare','Install','Remove')][string]$Action,
    [Parameter(Mandatory)][string]$InstallDirectory,
    [switch]$Integrated
)

$ErrorActionPreference = 'Stop'
$manifestName = if ($Integrated) { 'integrated-service-install.json' } else { 'service-install.json' }
$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot $manifestName) -Raw | ConvertFrom-Json
$name = [string]$manifest.name
$productName = [string]$manifest.productName
$programFiles = if ($env:ProgramW6432) { $env:ProgramW6432 } else { [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles) }
$root = [IO.Path]::GetFullPath($InstallDirectory).TrimEnd('\')
$expectedRoot = Join-Path $programFiles $(if ($Integrated) { 'Temple Tunnel Service Runtime' } else { 'Temple Tunnel Service Preview' })
$payload = Join-Path $root 'resources/service'
$hostExe = Join-Path $payload 'TempleTunnelService.exe'
$guard = Join-Path $payload 'bin/network-guard.exe'
$ownerFile = Join-Path $payload 'runtime/guard-owner'
$sc = Join-Path ([Environment]::SystemDirectory) 'sc.exe'
$enabledMarker = Join-Path $root 'service-enabled'

function Assert-FixedLocation {
    $valid = if ($Integrated) {
        $name -eq 'TempleTunnelService-64d1a2e8b917' -and $productName -eq 'Temple Tunnel' -and
        $manifest.runtimeDirectory -eq 'Temple Tunnel Service Runtime'
    } else {
        $name -eq 'TempleTunnelService-6f29a4c3801e' -and $productName -eq 'Temple Tunnel Service Preview' -and $Action -ne 'Prepare'
    }
    if (!$valid -or $root -ne $expectedRoot) {
        throw 'Temple Tunnel service must use its dedicated Program Files directory.'
    }
    foreach ($directory in @($root, (Join-Path $root 'resources'), $payload)) {
        $item = Get-Item -LiteralPath $directory -Force -ErrorAction SilentlyContinue
        if (!$item -and $Integrated -and $Action -eq 'Prepare') { continue }
        if (!$item -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Temple Tunnel service found a missing or redirected installation path.'
        }
    }
}

function Get-RegisteredService {
    $current = Get-CimInstance Win32_Service -Filter "Name='$name'"
    if ($current) {
        $expected = '^' + [regex]::Escape('"' + $hostExe + '" serve ' + $name + ' ') + 'S-1-5-21-(\d+-){3}\d+$'
        if ($current.PathName -notmatch $expected) { throw 'The Windows service name already belongs to a different installation.' }
    }
    return $current
}

function Secure-Payload {
    $administrators = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
    $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $users = [Security.Principal.SecurityIdentifier]::new('S-1-5-11')
    $items = @(Get-Item -LiteralPath $root -Force)
    for ($i = 0; $i -lt $items.Count; $i++) {
        $item = $items[$i]
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Service Preview contains a redirected runtime file.' }
        if ($item.PSIsContainer) {
            # Enumerate each checked directory before descending.
            $items += @(Get-ChildItem -LiteralPath $item.FullName -Force)
        }
    }
    foreach ($item in $items) {
        $acl = Get-Acl -LiteralPath $item.FullName
        $acl.SetOwner($administrators)
        $acl.SetAccessRuleProtection($true, $false)
        foreach ($rule in @($acl.Access)) { $acl.RemoveAccessRuleSpecific($rule) }
        $inheritance = if ($item.PSIsContainer) { 'ContainerInherit,ObjectInherit' } else { 'None' }
        foreach ($identity in @($system, $administrators)) {
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($identity,'FullControl',$inheritance,'None','Allow'))
        }
        $private = $item.FullName -eq $payload -or $item.FullName.StartsWith($payload + '\', [StringComparison]::OrdinalIgnoreCase)
        if (!$private) {
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($users,'ReadAndExecute',$inheritance,'None','Allow'))
        }
        Set-Acl -LiteralPath $item.FullName -AclObject $acl
    }
}

function Get-DesktopOwner {
    Add-Type -Namespace TempleTunnel -Name DesktopOwner -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr handle, out uint pid);
'@
    $window = [TempleTunnel.DesktopOwner]::GetShellWindow()
    [uint32]$shellPid = 0
    [void][TempleTunnel.DesktopOwner]::GetWindowThreadProcessId($window, [ref]$shellPid)
    if (!$shellPid) { throw 'Install Service Preview from the Windows desktop of the account that will use it.' }
    $shellProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$shellPid"
    $owner = Invoke-CimMethod -InputObject $shellProcess -MethodName GetOwnerSid
    if ($owner.ReturnValue -ne 0 -or $owner.Sid -notmatch '^S-1-5-21-(\d+-){3}\d+$') {
        throw 'Service Preview requires a local or domain Windows desktop account.'
    }
    return $owner.Sid
}

function Invoke-ServiceControl {
    param([Parameter(ValueFromRemainingArguments)][string[]]$Arguments)
    $start = [Diagnostics.ProcessStartInfo]::new($sc, ($Arguments -join ' '))
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($start)
    try {
        # SCM output uses the system code page. Drain bytes without decoding either stream.
        $output = $process.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
        $errors = $process.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        if (!$process.WaitForExit(10000)) {
            $process.Kill()
            throw [TimeoutException]::new('Service control command timed out.')
        }
        if (![Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($output, $errors), 2000)) {
            throw [TimeoutException]::new('Service control output did not close.')
        }
        if ($process.ExitCode -ne 0) { throw [ComponentModel.Win32Exception]::new($process.ExitCode) }
    } finally {
        $process.Dispose()
    }
}

function Remove-PreviewService {
    $current = Get-RegisteredService
    if ($current) {
        Stop-Service -Name $name
        (Get-Service -Name $name).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(15))
    }
    if (Test-Path -LiteralPath $ownerFile) {
        $guardOwner = Get-Content -LiteralPath $ownerFile -Raw
        if ($guardOwner -notmatch '^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$') { throw 'Cannot identify the Service Preview WFP owner.' }
        $status = & $guard status-owned --owner $guardOwner
        if ($LASTEXITCODE -ne 0 -or $status -notin @('off','active','foreign')) {
            throw 'Cannot read Service Preview WFP state.'
        }
        if ($status -eq 'active') {
            & $guard clear-owned --owner $guardOwner | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'Cannot clear Service Preview WFP filters.' }
        }
    }
    if ($current) {
        Invoke-ServiceControl delete $name
        $deadline = [Diagnostics.Stopwatch]::StartNew()
        while (Get-Service -Name $name -ErrorAction SilentlyContinue) {
            if ($deadline.Elapsed.TotalSeconds -ge 10) { throw 'Windows has not removed the service.' }
            Start-Sleep -Milliseconds 250
        }
    }
}

$stage = 'validate-location'
try {
    Assert-FixedLocation
    if ($Action -eq 'Prepare') {
        $stage = 'prepare-payload'
        New-Item -ItemType Directory -Path $payload -Force | Out-Null
        Assert-FixedLocation
        if (Get-RegisteredService) { Remove-PreviewService }
        if (Test-Path -LiteralPath $enabledMarker) { Remove-Item -LiteralPath $enabledMarker -Force }
        Secure-Payload
    } elseif ($Action -eq 'Remove') {
        $stage = 'remove-service'
        Remove-PreviewService
        if ($Integrated -and (Test-Path -LiteralPath $enabledMarker)) { Remove-Item -LiteralPath $enabledMarker -Force }
    } else {
        $stage = 'check-network'
        if (Get-RegisteredService) { throw 'The previous Service Preview must be removed before its files are replaced.' }
        $status = & $guard status
        if ($LASTEXITCODE -ne 0 -or $status -ne 'off' -or
            @(Get-NetAdapter -Name 'temple-tun-*' -ErrorAction SilentlyContinue | Where-Object Status -eq 'Up').Count) {
            throw 'A Temple Tunnel connection or Kill Switch is already active. Service Preview setup has stopped.'
        }
        $stage = 'identify-owner'
        $sid = Get-DesktopOwner
        $stage = 'secure-payload'
        Secure-Payload
        $stage = 'register-service'
        New-Service -Name $name -DisplayName $productName -BinaryPathName ('"{0}" serve {1} {2}' -f $hostExe,$name,$sid) -StartupType Automatic | Out-Null
        try {
            $stage = 'configure-recovery'
            Invoke-ServiceControl failure $name 'reset=' '86400' 'actions=' 'restart/1500/restart/5000'
            Invoke-ServiceControl failureflag $name '1'
            $stage = 'start-service'
            Start-Service -Name $name
            $stage = 'worker-ready'
            (Get-Service -Name $name).WaitForStatus('Running', [TimeSpan]::FromSeconds(15))
            if ($Integrated) {
                $stage = 'enable-service-mode'
                @{ service = $name; owner = $sid } | ConvertTo-Json -Compress |
                    Set-Content -LiteralPath $enabledMarker -Encoding ascii
            }
        } catch {
            $failure = $_
            if ($stage -in @('start-service', 'worker-ready')) {
                try {
                    $service = Get-RegisteredService
                    if ($service) {
                        Write-Output ('SCM exit={0}, service exit={1}' -f [uint32]$service.ExitCode, [uint32]$service.ServiceSpecificExitCode)
                    }
                } catch { }
            }
            try { Remove-PreviewService } catch { Write-Output 'Service rollback failed.' }
            throw $failure
        }
    }
    Write-Output 'Service Preview setup completed.'
    exit 0
} catch {
    $failure = $_.Exception
    $native = $failure
    while ($native -and $native -isnot [ComponentModel.Win32Exception]) { $native = $native.InnerException }
    $detail = if ($native) { " Win32=$($native.NativeErrorCode)." } else { '' }
    Write-Output ("Service setup: {0} failed ({1}, HRESULT=0x{2:X8}).{3}" -f $stage, $failure.GetType().Name, $failure.HResult, $detail)
    if ($stage -eq 'check-network' -and $failure.Message -like 'A Temple Tunnel connection or Kill Switch is already active.*') {
        Write-Output 'Disconnect Temple Tunnel and turn off its Kill Switch before enabling the service.'
    }
    exit 1
}
