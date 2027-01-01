[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Windows production runner required.' }
if ([string]::IsNullOrWhiteSpace($env:TEXTGENHUB_EXPECTED_RUNNER_NAME) -or
    $env:RUNNER_NAME -cne $env:TEXTGENHUB_EXPECTED_RUNNER_NAME) {
    throw 'Runner identity does not match the configured production runner.'
}
if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA) -or
    [string]::IsNullOrWhiteSpace($env:TEXTGENHUB_EXPECTED_SESSIONS_FILE) -or
    [string]::IsNullOrWhiteSpace($env:TEXTGENHUB_EXPECTED_PROFILE_ROOT)) {
    throw 'Explicit production root configuration is required.'
}

function Get-CanonicalStoragePath([string] $Value) {
    if (-not [IO.Path]::IsPathFullyQualified($Value)) { throw 'Storage paths must be absolute.' }
    return [IO.Path]::GetFullPath($Value).TrimEnd([IO.Path]::DirectorySeparatorChar)
}

function Assert-PlainStoragePath([string] $Value) {
    $current = $Value
    while ($current) {
        $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop
        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw 'Production storage path contains a reparse point.'
        }
        $parent = [IO.Directory]::GetParent($current)
        if ($null -eq $parent) { break }
        $current = $parent.FullName
    }
}

$expectedSessions = Get-CanonicalStoragePath $env:TEXTGENHUB_EXPECTED_SESSIONS_FILE
$expectedProfiles = Get-CanonicalStoragePath $env:TEXTGENHUB_EXPECTED_PROFILE_ROOT
$defaultSessions = Get-CanonicalStoragePath (Join-Path $env:LOCALAPPDATA 'textgenhub\sessions.json')
$defaultProfiles = Get-CanonicalStoragePath (Join-Path $env:LOCALAPPDATA 'chromium-chatgpt-sessions')
if ($expectedSessions -ine $defaultSessions -or $expectedProfiles -ine $defaultProfiles) {
    throw 'Configured production roots differ from the Windows production defaults.'
}
if ($env:TEXTGENHUB_SESSIONS_FILE -and
    (Get-CanonicalStoragePath $env:TEXTGENHUB_SESSIONS_FILE) -ine $expectedSessions) {
    throw 'Session override differs from production.'
}
if ($env:TEXTGENHUB_STORAGE_PROFILE_ROOT -and
    (Get-CanonicalStoragePath $env:TEXTGENHUB_STORAGE_PROFILE_ROOT) -ine $expectedProfiles) {
    throw 'Profile override differs from production.'
}
if (-not (Test-Path -LiteralPath $expectedSessions -PathType Leaf) -or
    -not (Test-Path -LiteralPath $expectedProfiles -PathType Container)) {
    throw 'Production registry or profile root is missing.'
}
$stateDir = [IO.Path]::GetDirectoryName($expectedSessions)
foreach ($pair in @(
    @{ Value = $env:TEXTGENHUB_CONVERSATIONS; Expected = (Join-Path $stateDir 'conversations.json') },
    @{ Value = $env:TEXTGENHUB_GEMINI_CONVERSATIONS; Expected = (Join-Path $stateDir 'gemini-conversations.json') }
)) {
    if ($pair.Value -and (Get-CanonicalStoragePath $pair.Value) -ine (Get-CanonicalStoragePath $pair.Expected)) {
        throw 'Conversation registry override differs from production.'
    }
}
Assert-PlainStoragePath $expectedSessions
Assert-PlainStoragePath $expectedProfiles
Write-Output 'Production runner and storage roots verified.'
