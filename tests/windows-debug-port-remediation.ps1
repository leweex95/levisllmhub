#Requires -Version 7.2
$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) ('tgh-port-test-' + [guid]::NewGuid())
New-Item -ItemType Directory $root | Out-Null
try {
    . (Join-Path $PSScriptRoot '../scripts/DebugPortEvidence.ps1')
    $rows = @(
        @{index=1; id='one'; debugPort=9222; userDataDir="$root/one"},
        @{index=7; id='seven'; debugPort=9222; userDataDir="$root/seven"},
        @{index=10; id='ten'; debugPort=9223; userDataDir="$root/ten"},
        @{index=0; id='translation-a'; debugPort=9224; userDataDir="$root/a"},
        @{index=$null; id='translation-session-delivery'; debugPort=9225; userDataDir="$root/b"}
    )
    $file = Join-Path $root 'sessions.json'
    @{sessions=$rows; metadata=@{}} | ConvertTo-Json -Depth 10 | Set-Content $file
    @{} | ConvertTo-Json | Set-Content (Join-Path $root 'conversations.json')
    @{} | ConvertTo-Json | Set-Content (Join-Path $root 'gemini-conversations.json')
    $before = (Get-FileHash $file).Hash
    $owner = '12345678-1234-1234-1234-123456789abc'
    function New-Journal([string] $Id, [string[]] $Phases) {
        $n = 0
        foreach ($phase in $Phases) {
            $n++
            @{ schema_version=2; owner=$Id; pid=123; process_started_ms=1000
                process_identity_source='os'; phase=$phase; observed_ms=(1000 + $n) }
        }
    }
    function Write-Archive([string] $Name, $Data) {
        $Data | ConvertTo-Json -Depth 12 -Compress | Set-Content (Join-Path $root $Name)
    }
    # Five affected archives, 57 unrelated archives. Include all writer schemas.
    $journal = @(New-Journal $owner @('acquired','submission_uncertain'))
    $abandoned = @{schema_version=1; prior_run_id=$null; legacy_lock_bytes=0; original_mtime_ms=1000
        recorded_ms=2000; operator_confirmed_local_quiescence=$true; loopback_port_reserved=$true
        disposition='abandoned_inconclusive'; remote_completion_verified=$false
        response_delivery_verified=$false; replay_permitted=$false}
    Write-Archive "sessions.json.9222.lock.abandoned.$owner.json" $abandoned
    Write-Archive "sessions.json.9222.lock.persistent.$owner.json" @{owner=$owner; replayPermitted=$false; journal=$journal}
    Write-Archive "sessions.json.9223.lock.abandoned-journal.$owner.json" @{
        schema_version=1; prior_run_id=$null; journal_sha256=('a'*64); phase='submission_uncertain'
        recorded_ms=2000; operator_confirmed_local_quiescence=$false; recovery_mode='idle_dead_owner'
        loopback_port_reserved=$true; disposition='abandoned_inconclusive'; remote_completion_verified=$false
        response_delivery_verified=$false; replay_permitted=$false; journal=$journal }
    $finished = @(New-Journal $owner @('acquired','submission_uncertain','finished'))
    Write-Archive "sessions.json.9223.lock.reconciled.$owner.json" @{
        schema_version=1; owner=$owner; pid=123; phase='finished'; disposition='remote_operation_finished'
        response_delivery_verified=$false; replay_permitted=$false; journal=$finished }
    Write-Archive "sessions.json.9223.lock.cleanup.$owner.json" @{
        schema_version=1; disposition='local_cleanup_remote_uncertain'; replay_permitted=$false; journal=$journal }
    for ($i=0; $i -lt 57; $i++) {
        $id = [guid]::NewGuid().ToString()
        Write-Archive "sessions.json.9300.lock.abandoned.$id.json" $abandoned
    }
    $records = @(Get-PortEvidence $root)
    if ($records.Count -ne 62 -or @($records | Where-Object category -ne 'safe-to-acknowledge historical archive').Count) {
        throw 'Historical classification failed.'
    }
    # A registered request, including the other provider, is a real dependency.
    @{conversations=@{x=@{requests=@{r=@{lockOwner=$owner; status='pending'}}}}} |
        ConvertTo-Json -Depth 10 | Set-Content (Join-Path $root 'gemini-conversations.json')
    $records = @(Get-PortEvidence $root)
    if (@($records | Where-Object category -eq 'unresolved recovery dependency').Count -ne 4) {
        throw 'Registered owner dependency missed.'
    }
    '{}' | Set-Content (Join-Path $root 'gemini-conversations.json')
    $bad = "sessions.json.9222.lock.reconciled.$owner.json"
    Write-Archive $bad @{schema_version=1; owner=$owner; journal=@(@{owner=$owner;phase='finished'})}
    if (@(Get-PortEvidence $root | Where-Object category -eq 'malformed evidence').Count -ne 1) {
        throw 'Invalid journal accepted.'
    }
    # Synthetic process inventory: executable name alone never blocks.
    function Get-CimInstance {
        @(
            [pscustomobject]@{ProcessId=10; ParentProcessId=0; Name='node.exe'; ExecutablePath='C:\\node.exe'; CommandLine='node unrelated.js'},
            [pscustomobject]@{ProcessId=11; ParentProcessId=0; Name='chrome.exe'; ExecutablePath='C:\\chrome.exe'; CommandLine="chrome --user-data-dir=$root/one"},
            [pscustomobject]@{ProcessId=12; ParentProcessId=11; Name='chrome.exe'; ExecutablePath='C:\\chrome.exe'; CommandLine='chrome --type=renderer'},
            [pscustomobject]@{ProcessId=13; ParentProcessId=0; Name='other.exe'; ExecutablePath='C:\\other.exe'; CommandLine='other'}
        )
        for ($i=20; $i -lt 106; $i++) {
            [pscustomobject]@{ProcessId=$i; ParentProcessId=0; Name='python.exe'; ExecutablePath='C:\\python.exe'; CommandLine='python unrelated.py'}
        }
    }
    function Get-NetTCPConnection { @([pscustomobject]@{State='Listen';LocalPort=9223;OwningProcess=13}) }
    $processes = @(Get-PortProcesses $root @("$root/one"))
    if (($processes | Where-Object pid -eq 10).blocks -or
        @($processes | Where-Object blocks).Count -ne 3 -or
        !($processes | Where-Object pid -eq 12).blocks -or !($processes | Where-Object pid -eq 13).blocks) {
        throw 'Process ownership classification failed.'
    }
    # Remove mocks before invoking the Windows-only script.
    Remove-Item Function:Get-CimInstance
    Remove-Item Function:Get-NetTCPConnection
    $script = Join-Path $PSScriptRoot '../scripts/Repair-TextGenHubDebugPorts.ps1'
    $result = & $script -RegistryPath $file | ConvertFrom-Json
    if ($result.plan.Count -ne 3 -or !$result.blockers.Count -or (Get-FileHash $file).Hash -ne $before) {
        throw 'Dry-run failed.'
    }
    try {
        & $script -RegistryPath $file -Mode Apply -ExpectedHash $before -ClientsStopped -Confirm:$false
        throw 'Unexpected apply success'
    } catch { if ($_.Exception.Message -eq 'Unexpected apply success') { throw } }
    if ((Get-FileHash $file).Hash -ne $before) { throw 'Registry changed despite blocker.' }
} finally { Remove-Item -LiteralPath $root -Recurse -Force }
