param(
    [string]$InstructionKitPath = "tools/project-memory/instruction-kit.json",
    [string]$SharedLibraryPath = "",
    [string]$SourceRepo = "",
    [string]$SourceCachePath = "",
    [switch]$RecordApplied,
    [switch]$VerboseOutput,
    [switch]$Apply
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Get-VersionFromFile {
    param([Parameter(Mandatory = $true)][string]$VersionFile)

    if (-not (Test-Path -LiteralPath $VersionFile)) {
        return $null
    }

    $match = Select-String -LiteralPath $VersionFile -Pattern '`([0-9]{4}\.[0-9]{2}\.[0-9]{2}(?:\.[0-9]+)?)`' | Select-Object -First 1
    if ($match -and $match.Matches.Count -gt 0) {
        return $match.Matches[0].Groups[1].Value
    }

    return $null
}

function Test-SharedLibraryRoot {
    param([string]$Path)

    if ([string]::IsNullOrWhiteSpace($Path)) {
        return $false
    }

    try {
        return (
            (Test-Path -LiteralPath (Join-Path $Path 'VERSION.md') -PathType Leaf) -and
            (Test-Path -LiteralPath (Join-Path $Path 'templates/check-instruction-kit-updates.template.ps1') -PathType Leaf)
        )
    }
    catch {
        return $false
    }
}

function Get-DefaultSourceCachePath {
    if ($env:LOCALAPPDATA) {
        return (Join-Path $env:LOCALAPPDATA "general-instructions\source-repo")
    }

    return (Join-Path $PWD "tools\project-memory\shared-instruction-cache")
}

function Resolve-SourceRepo {
    param([object]$Kit)

    if (($Kit.PSObject.Properties.Name -contains "source") -and $Kit.source -and ([string]$Kit.source -match '\.git$|^https://github\.com/')) {
        return [string]$Kit.source
    }

    return "https://github.com/Dimosfil/general-instructions.git"
}

function Invoke-SourceGit {
    param([string]$Operation, [string[]]$Arguments)

    $gitPath = (Get-Command git -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    if ($env:OS -eq 'Windows_NT' -and $gitPath -notmatch '[\\/](mingw64|mingw32|clangarm64)[\\/]bin[\\/]git\.exe$') {
        $gitRoot = Split-Path -Parent (Split-Path -Parent $gitPath)
        $gitPath = @('mingw64', 'mingw32', 'clangarm64') |
            ForEach-Object { Join-Path $gitRoot "$_/bin/git.exe" } |
            Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
            Select-Object -First 1
        if (-not $gitPath) { throw 'Windowless Git executable not found for the instruction source check.' }
    }

    $start = [System.Diagnostics.ProcessStartInfo]::new($gitPath)
    $start.WorkingDirectory = (Get-Location).ProviderPath
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.EnvironmentVariables['GIT_TERMINAL_PROMPT'] = '0'
    $start.EnvironmentVariables['GIT_ASKPASS'] = ''
    $start.EnvironmentVariables['GCM_INTERACTIVE'] = 'Never'
    $nullDevice = if ($env:OS -eq 'Windows_NT') { 'NUL' } else { '/dev/null' }
    $gitArguments = @('--no-pager', '-c', "core.hooksPath=$nullDevice", '-c', 'core.fsmonitor=false',
        '-c', 'credential.helper=') + $Arguments
    if ($start.PSObject.Properties.Name -contains 'ArgumentList') {
        foreach ($argument in $gitArguments) { $start.ArgumentList.Add($argument) }
    } else {
        $start.Arguments = ($gitArguments | ForEach-Object {
            '"' + ($_ -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
        }) -join ' '
    }

    $process = [System.Diagnostics.Process]::Start($start)
    try {
        $output = $process.StandardOutput.ReadToEndAsync()
        $errors = $process.StandardError.ReadToEndAsync()
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) {
            $detail = $errors.GetAwaiter().GetResult().Trim() -replace '(://)[^/\s]+@', '$1[redacted]@'
            throw "$Operation failed (Git exit $($process.ExitCode)). $detail"
        }
        return $output.GetAwaiter().GetResult().Trim()
    } finally { $process.Dispose() }
}

function Sync-SourceRepo {
    param(
        [Parameter(Mandatory = $true)][string]$RepoUrl,
        [string]$CachePath
    )

    if ([string]::IsNullOrWhiteSpace($CachePath)) {
        $CachePath = Get-DefaultSourceCachePath
    }

    $CachePath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($CachePath)
    if (Test-Path -LiteralPath (Join-Path $CachePath ".git") -PathType Container) {
        if ((Invoke-SourceGit 'Read instruction cache origin' @('-C', $CachePath, 'remote', 'get-url', 'origin')) -cne $RepoUrl) {
            throw "Instruction source cache origin differs from the configured repository: $CachePath"
        }
        if ((Invoke-SourceGit 'Read instruction cache branch' @('-C', $CachePath, 'branch', '--show-current')) -ne 'main' -or
            (Invoke-SourceGit 'Check instruction cache worktree' @('-C', $CachePath, 'status', '--porcelain'))) {
            throw "Instruction source cache must be on main with a clean worktree: $CachePath"
        }
        Write-Detail "Refreshing shared instruction source repo at $CachePath"
        $null = Invoke-SourceGit 'Fetch instruction source main' @('-C', $CachePath, 'fetch', '--quiet', 'origin', 'refs/heads/main')
        $null = Invoke-SourceGit 'Fast-forward instruction source cache' @('-C', $CachePath, 'merge', '--quiet', '--ff-only', 'FETCH_HEAD')
        $tips = (Invoke-SourceGit 'Verify fetched instruction source' @('-C', $CachePath, 'rev-parse', 'HEAD', 'FETCH_HEAD')) -split '\r?\n'
        if ($tips[0] -ne $tips[1]) { throw "Instruction source cache HEAD differs from fetched main: $CachePath" }
        return $CachePath
    }

    if (Test-Path -LiteralPath $CachePath) {
        throw "Source cache path exists but is not a git checkout: $CachePath"
    }

    $parent = Split-Path -Parent $CachePath
    if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent | Out-Null
    }

    Write-Detail "Cloning shared instruction source repo to $CachePath"
    $null = Invoke-SourceGit 'Clone instruction source main' @('clone', '--quiet', '--depth', '1', '--branch', 'main', '--', $RepoUrl, $CachePath)
    return $CachePath
}

function Resolve-SharedLibraryPath {
    param(
        [object]$Kit,
        [string]$ExplicitPath,
        [string]$ExplicitRepo,
        [string]$CachePath,
        [string]$ProjectRoot
    )

    if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
        return $ExplicitPath
    }
    if (-not [string]::IsNullOrWhiteSpace($ExplicitRepo)) {
        return Sync-SourceRepo -RepoUrl $ExplicitRepo -CachePath $CachePath
    }
    if (Test-SharedLibraryRoot $ProjectRoot) {
        return $ProjectRoot
    }
    if ($Kit.PSObject.Properties.Name -contains 'update_check' -and $Kit.update_check) {
        $options = $Kit.update_check.PSObject.Properties
        if ($options['shared_library_path'] -and $options['shared_library_path'].Value) {
            return [string]$options['shared_library_path'].Value
        }
        if ($options['source_repo'] -and $options['source_repo'].Value) {
            return Sync-SourceRepo -RepoUrl ([string]$options['source_repo'].Value) -CachePath $CachePath
        }
    }

    if ($env:GENERAL_INSTRUCTIONS_HOME -and (Test-SharedLibraryRoot $env:GENERAL_INSTRUCTIONS_HOME)) {
        return $env:GENERAL_INSTRUCTIONS_HOME
    }

    $repo = Resolve-SourceRepo -Kit $Kit
    return Sync-SourceRepo -RepoUrl $repo -CachePath $CachePath
}

function Write-Detail {
    param([string]$Message)

    if ($VerboseOutput) {
        Write-Host $Message
    }
}

function Get-MigrationVersion {
    param([Parameter(Mandatory = $true)][string]$MigrationId)

    $match = [regex]::Match($MigrationId, '^(?<version>[0-9]{4}\.[0-9]{1,2}\.[0-9]{1,2}(?:\.[0-9]+)?)__')
    if (-not $match.Success) { return [version]"0.0" }
    try { return [version]$match.Groups['version'].Value }
    catch { return [version]"0.0" }
}

function Compare-MigrationId {
    param(
        [Parameter(Mandatory = $true)][string]$Left,
        [Parameter(Mandatory = $true)][string]$Right
    )

    $versionComparison = (Get-MigrationVersion -MigrationId $Left).CompareTo(
        (Get-MigrationVersion -MigrationId $Right)
    )
    if ($versionComparison -ne 0) { return $versionComparison }
    return [string]::CompareOrdinal($Left, $Right)
}

if (-not (Test-Path -LiteralPath $InstructionKitPath)) {
    Write-Host "No instruction kit metadata found at $InstructionKitPath."
    Write-Host "Bootstrap this project from the shared instruction library first."
    exit 1
}

$kit = Get-Content -LiteralPath $InstructionKitPath -Raw | ConvertFrom-Json

# Policy belongs to metadata, not to whether this helper edits migration files.
$updatePolicy = if ($kit.PSObject.Properties.Name -contains 'update_check') { $kit.update_check } else { $null }
function Get-UpdatePolicyBoolean {
    param([string]$Name)
    if ($null -eq $updatePolicy -or $updatePolicy.PSObject.Properties.Name -notcontains $Name) { return $true }
    $value = $updatePolicy.$Name
    if ($value -isnot [bool]) { throw "Invalid update_check.${Name}: expected a JSON boolean; automatic application policy is unverified." }
    return $value
}
$updateEnabled = Get-UpdatePolicyBoolean 'enabled'
$autoApply = Get-UpdatePolicyBoolean 'auto_apply_pending_migrations'
if (-not $updateEnabled) {
    Write-Host "Instruction update check: disabled (evidence: $InstructionKitPath update_check.enabled=false)"
    Write-Host 'Pending instruction migrations: unknown (check explicitly disabled)'
    exit 0
}
if ($autoApply) {
    $policyEvidence = if ($null -ne $updatePolicy -and $updatePolicy.PSObject.Properties.Name -contains 'auto_apply_pending_migrations') {
        'update_check.auto_apply_pending_migrations=true'
    } else { 'update_check.auto_apply_pending_migrations absent; default=true' }
    Write-Host "Automatic migration application: enabled (evidence: $InstructionKitPath $policyEvidence)"
} else {
    Write-Host "Automatic migration application: disabled (evidence: $InstructionKitPath update_check.auto_apply_pending_migrations=false)"
}

$projectRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent (Resolve-Path -LiteralPath $InstructionKitPath).Path))
$sharedPath = Resolve-SharedLibraryPath -Kit $kit -ExplicitPath $SharedLibraryPath -ExplicitRepo $SourceRepo -CachePath $SourceCachePath -ProjectRoot $projectRoot

$versionFile = Join-Path $sharedPath "VERSION.md"
$migrationsPath = Join-Path $sharedPath "migrations"
$latestVersion = Get-VersionFromFile -VersionFile $versionFile
$acceptedVersion = $null
if (-not [version]::TryParse($latestVersion, [ref]$acceptedVersion)) {
    throw "Could not read shared instruction version from $versionFile."
}

$installedVersionProperty = $kit.PSObject.Properties['instruction_kit_version']
$installedVersion = if ($installedVersionProperty) { $installedVersionProperty.Value }
$installedVersionValue = $null
if ($installedVersion -isnot [string] -or -not [version]::TryParse($installedVersion, [ref]$installedVersionValue)) {
    throw "Invalid or missing instruction_kit_version in $InstructionKitPath."
}
$legacyApplied = @()
if (($kit.PSObject.Properties.Name -contains "applied_migrations") -and $kit.applied_migrations) {
    $legacyApplied = @($kit.applied_migrations | ForEach-Object { [string]$_ })
}
$appliedThrough = ""
$additionalApplied = @()
$skippedMigrations = @()
if (($kit.PSObject.Properties.Name -contains "migration_state") -and $kit.migration_state) {
    if ($kit.migration_state.applied_through) {
        $appliedThrough = [string]$kit.migration_state.applied_through
    }
    if ($kit.migration_state.additional_applied_migrations) {
        $additionalApplied = @($kit.migration_state.additional_applied_migrations | ForEach-Object { [string]$_ })
    }
    if ($kit.migration_state.skipped_migrations) {
        $skippedMigrations = @($kit.migration_state.skipped_migrations | ForEach-Object { [string]$_ })
    }
}

function Test-MigrationApplied {
    param([Parameter(Mandatory = $true)][string]$MigrationId)

    if ($skippedMigrations -contains $MigrationId) {
        return $false
    }
    if ($legacyApplied -contains $MigrationId -or $additionalApplied -contains $MigrationId) {
        return $true
    }
    if ([string]::IsNullOrWhiteSpace($appliedThrough)) { return $false }

    return (Compare-MigrationId -Left $MigrationId -Right $appliedThrough) -le 0
}

Write-Host "Instruction kit: installed=$installedVersion available=$latestVersion"

$versionComparison = $installedVersionValue.CompareTo($acceptedVersion)

if ($versionComparison -eq 0 -and $skippedMigrations.Count -eq 0) {
    Write-Host "Pending instruction migrations: 0"
    exit 0
}

if ($versionComparison -gt 0) {
    Write-Host "Accepted source is older than the installed instruction kit."
    Write-Host "Pending instruction migrations: 0"
    exit 0
}

if (-not (Test-Path -LiteralPath $migrationsPath)) {
    throw "Pending instruction migrations: unknown; migration source is missing: $migrationsPath"
}

$pending = @(Get-ChildItem -LiteralPath $migrationsPath -Filter "*.md" |
    Where-Object { $_.Name -ne "README.md" } |
    Where-Object {
        $migrationId = [System.IO.Path]::GetFileNameWithoutExtension($_.Name)
        -not (Test-MigrationApplied -MigrationId $migrationId)
    } |
    Sort-Object `
        @{ Expression = { Get-MigrationVersion -MigrationId $_.BaseName } }, `
        @{ Expression = { $_.BaseName } })

if (-not $pending) {
    Write-Host "Pending instruction migrations: 0"
    exit 0
}

Write-Host "Pending instruction migrations: $($pending.Count)"
Write-Host "Migration applicability: verify installation separately from host activation; unavailable runtime checks do not block installed migrations."
Write-Host "Read accepted applicability contract: $(Join-Path $migrationsPath 'README.md')"
Write-Host "Codex trust/CLI/Desktop checks are Codex-only; OpenCode plugin/response-loop checks are OpenCode-only. Report unverified runtime status separately."
$pending | ForEach-Object {
    $migrationId = [System.IO.Path]::GetFileNameWithoutExtension($_.Name)
    Write-Host "- $migrationId"
    Write-Detail "  file: $($_.Name)"
}

if ($Apply) {
    Write-Host ""
    Write-Host "-Apply cannot execute agent-authored Markdown migrations or record them before file verification."
    Write-Host "This helper limitation does not disable the automatic application policy shown above."
    Write-Host "The agent must apply the pending migration instructions first."
    Write-Host "After verifying the file changes, run with -RecordApplied to update metadata."
    exit 1
}

if (-not $RecordApplied) {
    if ($autoApply) {
        Write-Host "Required agent action: apply pending accepted migrations now, before task-specific work; no additional confirmation is required."
        Write-Host "Migration source: $migrationsPath"
        Write-Host "Read the listed migration files in order, merge and verify the whole batch including later host adapters, then run with -RecordApplied."
        Write-Host "An availability notice is not completion. Report a concrete blocker if application cannot proceed; never infer disabled policy from helper behavior."
    } else {
        Write-Host "Automatic application skipped by the explicit metadata choice; leave migration state unchanged."
    }
    exit 0
}

Write-Detail "Recording migration metadata only after file changes were applied and verified."
Write-Detail "If file changes are not complete, stop now and do not record migrations as applied."

$allMigrationIds = @(Get-ChildItem -LiteralPath $migrationsPath -Filter "*.md" |
    Where-Object { $_.Name -ne "README.md" } |
    ForEach-Object { [System.IO.Path]::GetFileNameWithoutExtension($_.Name) } |
    Sort-Object `
        @{ Expression = { Get-MigrationVersion -MigrationId $_ } }, `
        @{ Expression = { $_ } })
$latestMigrationId = if ($allMigrationIds.Count -gt 0) { $allMigrationIds[-1] } else { "" }

$kit.instruction_kit_version = $latestVersion
$migrationState = [pscustomobject][ordered]@{
    schema_version = 2
    applied_through = $latestMigrationId
    additional_applied_migrations = @()
    skipped_migrations = @()
}
$kit | Add-Member -NotePropertyName migration_state -NotePropertyValue $migrationState -Force
if ($kit.PSObject.Properties.Name -contains "applied_migrations") {
    $kit.PSObject.Properties.Remove("applied_migrations")
}
$kit | Add-Member -NotePropertyName last_update_check_at -NotePropertyValue (Get-Date -Format "yyyy-MM-ddTHH:mm:ssK") -Force
$kit | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $InstructionKitPath -Encoding UTF8

Write-Host "Recorded applied migrations: $($pending.Count)"
Write-Host "Instruction kit metadata: $InstructionKitPath"
