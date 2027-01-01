#Requires -Version 7.2
$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) ('tgh-port-test-' + [guid]::NewGuid())
New-Item -ItemType Directory $root | Out-Null
try {
    $rows = @(
        @{index=1; id='one'; debugPort=9222; userDataDir="$root/one"},
        @{index=7; id='seven'; debugPort=9222; userDataDir="$root/seven"},
        @{index=10; id='ten'; debugPort=9223; userDataDir="$root/ten"},
        @{index=0; id='translation-a'; debugPort=9224; userDataDir="$root/a"},
        @{index=$null; id='translation-session-delivery'; debugPort=9225; userDataDir="$root/b"}
    )
    $file = Join-Path $root 'sessions.json'
    @{sessions=$rows; metadata=@{}} | ConvertTo-Json -Depth 10 | Set-Content $file
    $before = (Get-FileHash $file).Hash
    Set-Content (Join-Path $root 'sessions.json.9222.lock.abandoned-journal.abc.json') '{}'
    $script = Join-Path $PSScriptRoot '../scripts/Repair-TextGenHubDebugPorts.ps1'
    $result = & $script -RegistryPath $file | ConvertFrom-Json
    if ($result.plan.Count -ne 3 -or !$result.blockers.Count -or (Get-FileHash $file).Hash -ne $before) {
        throw 'Dry-run failed.'
    }
    try {
        & $script -RegistryPath $file -Mode Apply -ExpectedHash $before -ClientsStopped -Confirm:$false
        throw 'Unexpected apply success'
    } catch {
        if ($_.Exception.Message -eq 'Unexpected apply success') { throw }
    }
    if ((Get-FileHash $file).Hash -ne $before) { throw 'Registry changed despite blocker.' }
} finally { Remove-Item -LiteralPath $root -Recurse -Force }

# Classifier fixtures use synthetic local state only.
$root = Join-Path ([IO.Path]::GetTempPath()) ('tgh-evidence-test-' + [guid]::NewGuid())
New-Item -ItemType Directory $root | Out-Null
try {
    . (Join-Path $PSScriptRoot '../scripts/DebugPortEvidence.ps1')
    $owner = '12345678-1234-1234-1234-123456789abc'
    $terminal = @{ schema_version=1; owner=$owner; phase='finished'
        disposition='remote_operation_finished'; replay_permitted=$false
        journal=@(@{owner=$owner; phase='finished'}) }
    $archive = Join-Path $root "sessions.json.9222.lock.reconciled.$owner.json"
    $terminal | ConvertTo-Json -Depth 8 | Set-Content $archive
    Set-Content (Join-Path $root 'sessions.json.9223.lock.persistent.aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json') '{"owner":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","journal":[{"owner":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","phase":"submission_uncertain"}]}'
    Set-Content (Join-Path $root 'sessions.json.9224.lock') '{}'
    Set-Content (Join-Path $root 'sessions.json.9225.lock.reconciled.bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.json') '{bad'
    $records = Get-PortEvidence $root
    if (($records | Where-Object name -eq ([IO.Path]::GetFileName($archive))).category -ne 'safe-to-acknowledge historical archive') { throw 'Terminal classification failed.' }
    foreach ($category in @('unresolved recovery dependency','active lock','malformed evidence')) {
        if (!@($records | Where-Object category -eq $category).Count) { throw "Missing $category" }
    }
    @{lockOwner=$owner} | ConvertTo-Json | Set-Content (Join-Path $root 'conversations.json')
    $records = Get-PortEvidence $root
    if (($records | Where-Object name -eq ([IO.Path]::GetFileName($archive))).category -ne 'unresolved recovery dependency') { throw 'Reference was missed.' }
} finally { Remove-Item -LiteralPath $root -Recurse -Force }
