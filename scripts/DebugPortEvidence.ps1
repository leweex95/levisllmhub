#Requires -Version 7.2
function Test-AttemptJournal($Journal, [string] $Owner) {
    $rows = @($Journal)
    if ($rows.Count -lt 1 -or $rows.Count -gt 5) { return $false }
    $first = $rows[0]
    if ($first -isnot [System.Collections.IDictionary] -or $first.phase -ne 'acquired') { return $false }
    $version = $first.schema_version
    if ($version -notin @(1,2)) { return $false }
    $keys = if ($version -eq 1) { 'observed_ms,owner,phase,pid,schema_version' } else {
        'observed_ms,owner,phase,pid,process_identity_source,process_started_ms,schema_version'
    }
    $next = @{ acquired=@('submission_uncertain','deletion_uncertain'); submission_uncertain=@('response_observed','finished')
        response_observed=@('deletion_uncertain','finished'); deletion_uncertain=@('finished'); finished=@() }
    for ($i=0; $i -lt $rows.Count; $i++) {
        $r = $rows[$i]
        if ($r -isnot [System.Collections.IDictionary] -or (($r.Keys | Sort-Object) -join ',') -cne $keys -or
            $r.schema_version -ne $version -or $r.owner -cnotmatch '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' -or
            ($Owner -and $r.owner -cne $Owner) -or $r.owner -cne $first.owner -or
            $r.pid -isnot [long] -or $r.pid -le 0 -or $r.pid -ne $first.pid -or
            $r.observed_ms -isnot [long] -or $r.observed_ms -le 0 -or
            !$next.ContainsKey([string]$r.phase)) { return $false }
        if ($version -eq 2 -and ($r.process_started_ms -isnot [long] -or $r.process_started_ms -le 0 -or
            $r.process_started_ms -ne $first.process_started_ms -or $r.process_identity_source -notin @('os','runtime') -or
            $r.process_identity_source -ne $first.process_identity_source)) { return $false }
        if ($i -gt 0 -and ($r.phase -notin $next[[string]$rows[$i-1].phase] -or
            $r.observed_ms -lt $rows[$i-1].observed_ms)) { return $false }
    }
    return $true
}
# The writers serialize each lock row as compact JSON followed by LF.
# Reconstruct those bytes to bind the archived journal to its recorded digest.
function Get-AttemptJournalHash($Journal) {
    $lines = foreach ($row in $Journal) { ConvertTo-Json -InputObject $row -Compress -Depth 10 }
    $bytes = [Text.Encoding]::UTF8.GetBytes((($lines -join "`n") + "`n"))
    return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
}
function Get-PortEvidence([string] $Directory) {
    $files = @(Get-ChildItem -LiteralPath $Directory -Force -File)
    $pattern = '^sessions\.json\.(\d+)\.lock\.(abandoned-journal|persistent|reconciled|abandoned|cleanup)\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$'
    # Only live registries can reference a recovery owner. Historical archives are not live references.
    $liveText = @()
    $unreadable = $false
    foreach ($f in $files | Where-Object Name -Match '\.json$') {
        if ($f.Name -match '^sessions\.json\.\d+\.lock\.' -or $f.Name -match '^sessions\.json\.\d+\.lock$') { continue }
        try {
            if ($f.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Reparse registry' }
            $raw = [IO.File]::ReadAllText($f.FullName)
            $null = $raw | ConvertFrom-Json -AsHashtable -ErrorAction Stop
            $liveText += $raw
        } catch { $unreadable = $true }
    }
    $records = @()
    foreach ($file in $files | Where-Object Name -Match '(?i)lock|journal|recovery|lifecycle|maintenance') {
        $category = 'unknown ownership'; $reason = 'Unrecognized evidence format'; $hash = $null; $port = $null
        if ($file.Name -match '^sessions\.json\.(\d+)\.lock(?:$|\.)') { $port = [int]$Matches[1] }
        if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { $reason = 'Reparse point' }
        elseif ($file.Name -match '\.lock$|\.recovery$') {
            $category = 'active lock'; $reason = 'Live lock or recovery guard; liveness unverified'
        } elseif ($file.Name -match $pattern) {
            $port = [int]$Matches[1]; $kind = $Matches[2]; $id = $Matches[3]
            try {
                $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
                $d = Get-Content -LiteralPath $file.FullName -Raw | ConvertFrom-Json -AsHashtable
                $valid = $d -is [System.Collections.IDictionary]
                if ($valid -and $kind -eq 'abandoned') {
                    $valid = $d.schema_version -eq 1 -and $d.legacy_lock_bytes -eq 0 -and
                        $d.original_mtime_ms -gt 0 -and $d.recorded_ms -gt 0 -and
                        $d.operator_confirmed_local_quiescence -is [bool] -and $d.operator_confirmed_local_quiescence -and
                        $d.loopback_port_reserved -is [bool] -and $d.loopback_port_reserved -and
                        $d.disposition -ceq 'abandoned_inconclusive' -and
                        $d.remote_completion_verified -is [bool] -and !$d.remote_completion_verified -and
                        $d.response_delivery_verified -is [bool] -and !$d.response_delivery_verified -and
                        $d.replay_permitted -is [bool] -and !$d.replay_permitted
                } elseif ($valid) {
                    $owner = if ($kind -eq 'cleanup') { $null } else { $id }
                    $valid = Test-AttemptJournal $d.journal $owner
                    if ($valid) {
                        $last = @($d.journal)[-1]
                        switch ($kind) {
                            'persistent' { $valid = $d.owner -ceq $id -and $d.replayPermitted -is [bool] -and !$d.replayPermitted -and $last.phase -eq 'submission_uncertain' }
                            'reconciled' { $valid = $d.schema_version -eq 1 -and $d.owner -ceq $id -and $d.pid -eq $last.pid -and
                                $d.phase -eq $last.phase -and $d.replay_permitted -is [bool] -and !$d.replay_permitted -and
                                $d.response_delivery_verified -is [bool] -and !$d.response_delivery_verified -and
                                (($last.phase -eq 'acquired' -and $d.disposition -eq 'no_submission_started') -or
                                 ($last.phase -eq 'finished' -and $d.disposition -eq 'remote_operation_finished')) }
                            'abandoned-journal' {
                                $expected = switch ($last.phase) {
                                    acquired { 'no_submission_started' }; finished { 'remote_operation_finished' }
                                    default { 'abandoned_inconclusive' }
                                }
                                $priorValid = $d.Contains('prior_run_id') -and ($null -eq $d.prior_run_id -or
                                    ($d.prior_run_id -is [string] -and $d.prior_run_id -cmatch '^[0-9]{1,20}$'))
                                if ($d.Contains('recovery_mode')) {
                                    $modeValid = ($d.recovery_mode -ceq 'idle_dead_owner' -and
                                        $d.operator_confirmed_local_quiescence -is [bool] -and !$d.operator_confirmed_local_quiescence) -or
                                        ($d.recovery_mode -ceq 'operator' -and
                                        $d.operator_confirmed_local_quiescence -is [bool] -and $d.operator_confirmed_local_quiescence)
                                } else {
                                    # Original operator-only writer (e540503), before recovery_mode existed.
                                    $modeValid = $d.operator_confirmed_local_quiescence -is [bool] -and
                                        $d.operator_confirmed_local_quiescence -and $d.prior_run_id -is [string] -and
                                        $last.phase -in @('submission_uncertain','response_observed','deletion_uncertain')
                                }
                                $valid = $d.schema_version -eq 1 -and $priorValid -and $modeValid -and
                                    $d.phase -ceq $last.phase -and $d.journal_sha256 -cmatch '^[0-9a-f]{64}$' -and
                                    (Get-AttemptJournalHash $d.journal) -ceq $d.journal_sha256 -and
                                    $d.recorded_ms -is [long] -and $d.recorded_ms -ge $last.observed_ms -and
                                    $d.loopback_port_reserved -is [bool] -and $d.loopback_port_reserved -and
                                    $d.disposition -ceq $expected -and $d.remote_completion_verified -is [bool] -and !$d.remote_completion_verified -and
                                    $d.response_delivery_verified -is [bool] -and !$d.response_delivery_verified -and
                                    $d.replay_permitted -is [bool] -and !$d.replay_permitted
                            }
                            'cleanup' { $valid = $last.owner -ceq $id -and $d.schema_version -eq 1 -and
                                $d.disposition -eq 'local_cleanup_remote_uncertain' -and $last.phase -eq 'submission_uncertain' -and
                                $d.replay_permitted -is [bool] -and !$d.replay_permitted }
                        }
                    }
                }
                if (!$valid) { $category = 'malformed evidence'; $reason = 'Archive does not match its writer schema or journal identity' }
                else {
                    $owner = if ($kind -eq 'abandoned') { $null } else { $id }
                    $referenced = $owner -and @($liveText | Where-Object { $_ -match [regex]::Escape($owner) }).Count -gt 0
                    if ($referenced -or $unreadable) {
                        $category = 'unresolved recovery dependency'; $reason = 'Owner referenced in live state or live JSON unreadable'
                    } else {
                        $category = 'safe-to-acknowledge historical archive'
                        $reason = 'Validated historical disposition; no live owner reference. Remote delivery unverified; replay forbidden'
                    }
                }
            } catch { $category = 'malformed evidence'; $reason = 'Unreadable or invalid archive JSON' }
        }
        $records += @{ name=$file.Name; port=$port; category=$category; reason=$reason; sha256=$hash }
    }
    return $records
}
function Get-PortProcesses([string] $Directory, [string[]] $ProfilePaths = @(), [int[]] $DebugPorts = @(9222,9223,9231,9232,9233)) {
    $all = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    $listeners = @(Get-NetTCPConnection -ErrorAction Stop | Where-Object { $_.State -eq 'Listen' -and $_.LocalPort -in $DebugPorts })
    $byId = @{}
    foreach ($p in $all) { $byId[[int]$p.ProcessId] = $p }
    $indicators = @{}
    foreach ($p in $all) {
        $cmd = [string]$p.CommandLine
        $matchesProfile = @(@($Directory) + $ProfilePaths | Where-Object { $_ -and $cmd.Contains($_,[StringComparison]::OrdinalIgnoreCase) }).Count -gt 0
        if ($matchesProfile -or $cmd -match '(?i)chromium-chatgpt-sessions|(?:chatgpt_cli|conversation_cli)\.js|(?:-m\s+textgenhub)(?:\s|$)' -or $p.Name -eq 'textgenhub.exe') { $indicators[[int]$p.ProcessId] = $true }
    }
    $results = @()
    foreach ($p in $all) {
        $pidValue = [int]$p.ProcessId
        if ($pidValue -eq $PID) { continue }
        $endpoint = @($listeners | Where-Object OwningProcess -eq $pidValue).Count -gt 0
        $direct = $indicators.ContainsKey($pidValue)
        $ancestor = $false; $seen = @{}; $parent = [int]$p.ParentProcessId
        while ($parent -gt 0 -and !$seen.ContainsKey($parent) -and $byId.ContainsKey($parent)) {
            $seen[$parent] = $true
            if ($indicators.ContainsKey($parent)) { $ancestor = $true; break }
            $parent = [int]$byId[$parent].ParentProcessId
        }
        $candidate = $p.Name -match '^(node|chrome|chromium|python|pythonw|textgenhub)\.exe$'
        if (!$candidate -and !$direct -and !$ancestor -and !$endpoint) { continue }
        $classification = if ($direct) { 'TextGenHub path or command line' } elseif ($ancestor) { 'TextGenHub ancestry' }
            elseif ($endpoint) { 'debug endpoint ownership ambiguous' } elseif (!$p.CommandLine) { 'command-line unavailable' }
            else { 'no TextGenHub indicator' }
        $blocks = $direct -or $ancestor -or $endpoint -or (!$p.CommandLine -and $candidate)
        $results += @{ pid=$pidValue; executable=$p.ExecutablePath; classification=$classification
            resourceAccess=if ($direct -or $ancestor) { 'indicated' } elseif ($endpoint) { 'ambiguous endpoint' } else { 'not indicated' }
            blocks=[bool]$blocks }
    }
    return $results
}
