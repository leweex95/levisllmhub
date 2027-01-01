#Requires -Version 5.1
[CmdletBinding()]
param(
    [string] $PreviousReceipt,
    [string] $EvidenceRoot = (Join-Path $env:LOCALAPPDATA 'textgenhub\qualification')
)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Windows required.' }
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$run = Join-Path $EvidenceRoot ([guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $run -Force | Out-Null
$receipt = [ordered]@{ schemaVersion = 2; commit = $null; verdict = 'failed'; checks = @() }
$prior = $null
$oldPlugin = $env:PYTEST_DISABLE_PLUGIN_AUTOLOAD
$oldVenv = $env:POETRY_VIRTUALENVS_PATH
$oldProject = $env:POETRY_VIRTUALENVS_IN_PROJECT
$oldCreate = $env:POETRY_VIRTUALENVS_CREATE
$oldActive = $env:VIRTUAL_ENV
function Save-Receipt {
    $receipt | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $run 'qualification.json') -Encoding UTF8
}
function Check([string] $Name, [string] $Exe, [string[]] $ArgList) {
    $previous = @($prior.checks | Where-Object { $_.name -eq $Name -and $_.status -eq 'pass' })
    if ($Name -ne 'environment' -and $prior -and $prior.commit -eq $receipt.commit -and $previous.Count -eq 1) {
        $receipt.checks += @{ name = $Name; status = 'reused' }
        Save-Receipt
        return
    }
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $code = $null
    try {
        $ErrorActionPreference = 'Continue'
        & $Exe @ArgList 2>&1 | Out-File -LiteralPath (Join-Path $run "$Name.log") -Encoding UTF8
        $code = $LASTEXITCODE
    } finally {
        $watch.Stop()
        $status = if ($null -ne $code -and $code -eq 0) { 'pass' } else { 'failed' }
        $receipt.checks += @{ name = $Name; status = $status; exitCode = $code; elapsedMs = $watch.ElapsedMilliseconds }
        Save-Receipt
    }
    if ($status -ne 'pass') { throw "Failed check $Name" }
}
Push-Location $root
try {
    $receipt.commit = (& git rev-parse HEAD).Trim()
    if ($LASTEXITCODE -ne 0) { throw 'Git checkout required.' }
    $dirty = & git status --porcelain --untracked-files=normal
    if ($LASTEXITCODE -ne 0 -or $dirty) { throw 'Clean checkout required.' }
    if ($PreviousReceipt) { $prior = Get-Content -LiteralPath $PreviousReceipt -Raw | ConvertFrom-Json }
    $env:PYTEST_DISABLE_PLUGIN_AUTOLOAD = '1'
    # Separate Poetry environment prevents installed third-party pytest plugins leaking in.
    $env:VIRTUAL_ENV = $null
    $env:POETRY_VIRTUALENVS_PATH = Join-Path $run 'venvs'
    $env:POETRY_VIRTUALENVS_IN_PROJECT = 'false'
    $env:POETRY_VIRTUALENVS_CREATE = 'true'
    Check 'lock' 'poetry' @('check','--lock')
    Check 'environment' 'poetry' @('install','--sync','--no-interaction')
    Check 'storage' 'poetry' @('run','python','-m','pytest','-p','pytest_cov','-o','addopts=',
        'tests/test_storage.py','tests/test_storage_inventory.py','tests/test_storage_concurrency.py','tests/test_legacy_registry.py','-q')
    Check 'routing' 'npm.cmd' @('exec','--','mocha','tests/session-lifecycle.test.js',
        'tests/chatgpt-session-routing.test.js','tests/gemini-managed-tabs.test.js','--timeout','120000','--exit')
    $receipt.checks += @{ name = 'authenticated-browser'; status = 'unverified' }
    $receipt.verdict = 'deterministic-pass'
} finally {
    $env:PYTEST_DISABLE_PLUGIN_AUTOLOAD = $oldPlugin
    $env:POETRY_VIRTUALENVS_PATH = $oldVenv
    $env:POETRY_VIRTUALENVS_IN_PROJECT = $oldProject
    $env:POETRY_VIRTUALENVS_CREATE = $oldCreate
    $env:VIRTUAL_ENV = $oldActive
    Save-Receipt
    Pop-Location
    Write-Host "Evidence: $run"
}
