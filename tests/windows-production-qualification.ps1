#Requires -Version 5.1
[CmdletBinding()]
param(
    [string] $EvidenceRoot = (Join-Path $env:LOCALAPPDATA 'textgenhub\qualification'),
    [switch] $StorageReadOnly,
    [switch] $Live,
    [switch] $DedicatedProfileConfirmed,
    [string] $ConversationUrl,
    [int] $Session = 0
)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Run this qualification on Windows.' }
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
    if ($null -eq $code -or $code -ne 0) { throw "Qualification step failed: $Name" }
}
Push-Location $root
try {
    $sha = & git rev-parse HEAD
    if ($LASTEXITCODE -ne 0) { throw 'Git checkout required.' }
    $receipt.commit = ($sha | Select-Object -First 1).Trim()
    $dirty = & git status --porcelain --untracked-files=normal
    if ($LASTEXITCODE -ne 0 -or $dirty) { throw 'Qualification requires a clean checkout.' }
    Save-QualificationReceipt
    Invoke-QualificationStep 'node-tests' 'npm.cmd' @('test')
    Invoke-QualificationStep 'python-tests' 'poetry' @('run','python','-m','pytest','-m','not integration')
    Invoke-QualificationStep 'lock-check' 'poetry' @('check','--lock')
    $build = Join-Path $run 'build'
    Invoke-QualificationStep 'python-build' 'poetry' @('build','--output',$build)
    Invoke-QualificationStep 'npm-pack' 'npm.cmd' @('pack','--dry-run','--json')
    Invoke-QualificationStep 'session-inspection' 'poetry' @('run','textgenhub','sessions','list') -PrivateOutput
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
        if (!$parsed.qualification_ready) { throw 'Storage assessment has blockers. Review the private assessment.' }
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
    $receipt.finishedUtc = [DateTime]::UtcNow.ToString('o')
    Save-QualificationReceipt
    Pop-Location
    Write-Host "Qualification receipt: $receiptPath"
}
