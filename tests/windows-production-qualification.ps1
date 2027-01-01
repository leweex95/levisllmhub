#Requires -Version 5.1
[CmdletBinding()]
param(
    [string] $EvidenceRoot = (Join-Path $env:LOCALAPPDATA 'textgenhub\qualification'),
    [switch] $StorageReadOnly,
    [switch] $IsolatedStorage,
    [switch] $Live,
    [switch] $DedicatedProfileConfirmed,
    [string] $ConversationUrl,
    [int] $Session = 0
)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Run this qualification on Windows.' }
if ($IsolatedStorage -and $Live) { throw 'Isolated storage cannot be combined with live browser operations.' }
if ($IsolatedStorage) { $StorageReadOnly = $true }
if ($Live -and (!$DedicatedProfileConfirmed -or $ConversationUrl -notmatch '^https://chatgpt\.com/c/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/?$')) {
    throw 'Live recovery requires -DedicatedProfileConfirmed and an exact test conversation URL.'
}
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$run = Join-Path $EvidenceRoot ([guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $run -Force | Out-Null
$receipt = [ordered]@{
    schemaVersion = 1
    startedUtc = [DateTime]::UtcNow.ToString('o')
    commit = $null
    windows = $env:OS
    isolatedStorage = [bool]$IsolatedStorage
    storageReadOnlyRequested = [bool]$StorageReadOnly
    liveRequested = [bool]$Live
    verdict = 'failed'
    steps = @()
}
$receiptPath = Join-Path $run 'qualification.json'
function Save-QualificationReceipt {
    $receipt | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $receiptPath -Encoding UTF8
}
function Invoke-QualificationStep {
    param([string] $Name, [string] $Executable, [string[]] $Arguments, [switch] $PrivateOutput)
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $code = $null
    try {
        # Native stderr is evidence, and must not terminate Windows PowerShell 5.1.
        $ErrorActionPreference = 'Continue'
        if ($PrivateOutput) {
            & $Executable @Arguments 2>&1 | Out-Null
        } else {
            & $Executable @Arguments 2>&1 | Out-File -LiteralPath (Join-Path $run "$Name.log") -Encoding UTF8
        }
        $code = $LASTEXITCODE
    } finally {
        $watch.Stop()
        $receipt.steps += [ordered]@{ name = $Name; exitCode = $code; elapsedMs = $watch.ElapsedMilliseconds }
        Save-QualificationReceipt
    }
    if ($null -eq $code -or $code -ne 0) {
        throw "Qualification step '$Name' failed (exit $code). Review evidence in $run."
    }
}
$storageVariables = @('TEXTGENHUB_SESSIONS_FILE','TEXTGENHUB_STORAGE_PROFILE_ROOT',
    'TEXTGENHUB_CONVERSATIONS','TEXTGENHUB_GEMINI_CONVERSATIONS','TEXTGENHUB_BROWSER_CACHE_BUDGET_BYTES',
    'TEXTGENHUB_IDLE_CLOSE_ENABLED','PYTEST_DISABLE_PLUGIN_AUTOLOAD')
$previousEnvironment = @{}
foreach ($name in $storageVariables) { $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
Push-Location $root
try {
    $sha = & git rev-parse HEAD
    if ($LASTEXITCODE -ne 0) { throw 'Git checkout required.' }
    $receipt.commit = ($sha | Select-Object -First 1).Trim()
    $dirty = & git status --porcelain --untracked-files=normal
    if ($LASTEXITCODE -ne 0 -or $dirty) { throw 'Qualification requires a clean checkout.' }
    Save-QualificationReceipt
    $env:PYTEST_DISABLE_PLUGIN_AUTOLOAD = '1'
    Invoke-QualificationStep 'node-tests' 'npm.cmd' @('test')
    Invoke-QualificationStep 'python-tests' 'poetry' @('run','python','-m','pytest','-p','pytest_cov','-m','not integration')
    Invoke-QualificationStep 'lock-check' 'poetry' @('check','--lock')
    $build = Join-Path $run 'build'
    Invoke-QualificationStep 'python-build' 'poetry' @('build','--output',$build)
    Invoke-QualificationStep 'wheel-contents' 'poetry' @('run','python','tests/verify-distribution.py',$build)
    Invoke-QualificationStep 'npm-pack' 'npm.cmd' @('pack','--dry-run','--json')
    if ($IsolatedStorage) {
        Invoke-QualificationStep 'create-synthetic-storage' 'poetry' @('run','python',
            'tests/fixtures/create-storage-qualification.py',$run)
        $fixture = Join-Path $run 'synthetic-storage'
        $env:TEXTGENHUB_SESSIONS_FILE = Join-Path $fixture 'state\sessions.json'
        $env:TEXTGENHUB_STORAGE_PROFILE_ROOT = Join-Path $fixture 'profiles'
        $env:TEXTGENHUB_CONVERSATIONS = Join-Path $fixture 'state\conversations.json'
        $env:TEXTGENHUB_GEMINI_CONVERSATIONS = Join-Path $fixture 'state\gemini-conversations.json'
        $env:TEXTGENHUB_BROWSER_CACHE_BUDGET_BYTES = '0'
        $env:TEXTGENHUB_IDLE_CLOSE_ENABLED = $null
    }
    # The sessions list command can bootstrap a missing registry. Inspection never does.
    Invoke-QualificationStep 'storage-inspection' 'poetry' @('run','textgenhub','storage','inspect','--json') -PrivateOutput
    if ($StorageReadOnly) {
        # Inventory stays local because it contains private paths.
        Invoke-QualificationStep 'storage-inspect' 'poetry' @('run','textgenhub','storage','inspect','--json') -PrivateOutput
        Invoke-QualificationStep 'storage-plan' 'poetry' @('run','textgenhub','storage','cleanup','--dry-run','--json') -PrivateOutput
        $assessmentPath = Join-Path $run 'storage-assessment.json'
        $assessment = & poetry run textgenhub storage qualify --json
        if ($LASTEXITCODE -ne 0) { throw 'Read-only storage assessment failed.' }
        $assessment | Set-Content -LiteralPath $assessmentPath -Encoding UTF8
        $parsed = ($assessment -join "`n") | ConvertFrom-Json
        $receipt.storageAssessment = [ordered]@{
            ready = [bool]$parsed.qualification_ready
            freeBytes = $parsed.disk.free_bytes
            estimatedReclaimableBytes = $parsed.estimated_reclaimable_bytes
            targetCount = @($parsed.targets).Count
            skippedCount = @($parsed.skipped).Count
            blockers = @($parsed.blockers)
        }
        if (!$parsed.qualification_ready) {
            throw "Storage assessment blocked by $($parsed.blockers -join ', '). Review $assessmentPath."
        }
        if ($IsolatedStorage -and (@($parsed.targets).Count -lt 1 -or $parsed.estimated_reclaimable_bytes -le 0)) {
            throw "Synthetic storage assessment did not identify a reclaimable target. Review $assessmentPath."
        }
    }
    if ($Live) {
        # This adds a test turn and closes only the explicitly authorized dedicated browser.
        $shell = (Get-Process -Id $PID).Path
        Invoke-QualificationStep 'live-recovery' $shell @('-NoProfile','-ExecutionPolicy','Bypass','-File',
            (Join-Path $root 'tests\windows-conversation-recovery.ps1'),'-Live','-InterruptBrowser',
            '-DedicatedProfileConfirmed','-ConversationUrl',$ConversationUrl,'-Session',"$Session") -PrivateOutput
    }
    $receipt.verdict = 'pass'
} finally {
    foreach ($name in $storageVariables) {
        [Environment]::SetEnvironmentVariable($name, $previousEnvironment[$name], 'Process')
    }
    $receipt.finishedUtc = [DateTime]::UtcNow.ToString('o')
    Save-QualificationReceipt
    Pop-Location
    Write-Host "Qualification receipt: $receiptPath"
}
