#Requires -Version 7.2
function Get-PortEvidence([string] $Directory) {
    $files = @(Get-ChildItem -LiteralPath $Directory -Force -File)
    $pattern = '^sessions\.json\.\d+\.lock\.(abandoned-journal|persistent|reconciled|abandoned|cleanup)\.[0-9a-f-]+\.json$'
    $records = @()
    foreach ($file in $files | Where-Object Name -Match '(?i)lock|journal|recovery|lifecycle|maintenance') {
        $category = 'unknown ownership'
        $reason = 'Unrecognized evidence format'
        $hash = $null
        if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            $reason = 'Reparse point'
        } elseif ($file.Name -match '\.lock$|\.recovery$') {
            $category = 'active lock'
            $reason = 'Lock or recovery guard present; liveness unverified'
        } elseif ($file.Name -match $pattern) {
            try {
                $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
                $data = Get-Content -LiteralPath $file.FullName -Raw | ConvertFrom-Json -AsHashtable
                $journal = @($data.journal)
                $last = if ($journal.Count) { $journal[-1] } else { $null }
                $owner = if ($data.owner) { $data.owner } elseif ($last) { $last.owner } else { $null }
                if ($owner -notmatch '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' -or
                    @($journal | Where-Object { !$_.owner -or $_.owner -ne $owner }).Count -or !$last -or !$last.phase -or $file.Name -notmatch ([regex]::Escape([string]$owner) + '\.json$')) {
                    $category = 'malformed evidence'; $reason = 'Missing or inconsistent journal identity'
                } elseif ($file.Name -match '\.reconciled\.' -and $data.schema_version -eq 1 -and
                    $data.replay_permitted -eq $false -and $data.phase -eq $last.phase -and
                    (($last.phase -eq 'acquired' -and $data.disposition -eq 'no_submission_started') -or
                     ($last.phase -eq 'finished' -and $data.disposition -eq 'remote_operation_finished'))) {
                    $referenced = $false
                    # Search all live state files, including both conversation registries.
                    # Any unreadable state or owner reference prevents acknowledgement.
                    foreach ($other in $files) {
                        if ($other.FullName -eq $file.FullName) { continue }
                        try {
                            if ($other.Attributes -band [IO.FileAttributes]::ReparsePoint) { $referenced = $true; break }
                            if ([IO.File]::ReadAllText($other.FullName).Contains([string]$owner)) { $referenced = $true; break }
                        } catch { $referenced = $true; break }
                    }
                    if ($referenced) {
                        $category = 'unresolved recovery dependency'; $reason = 'Owner referenced or live state unreadable'
                    } else {
                        $category = 'safe-to-acknowledge historical archive'
                        $reason = 'Terminal reconciled journal; no owner reference in local live state'
                    }
                } else {
                    $category = 'unresolved recovery dependency'
                    $reason = 'Persistent, abandoned or nonterminal outcome requires independent resolution'
                }
            } catch {
                $category = 'malformed evidence'; $reason = 'Unreadable or invalid JSON'
            }
        }
        $records += @{ name=$file.Name; category=$category; reason=$reason; sha256=$hash }
    }
    return ,$records
}

function Get-PortProcesses([string] $Directory) {
    $results = @()
    foreach ($p in Get-CimInstance Win32_Process) {
        if ($p.Name -notmatch '^(node|chrome|chromium|python|pythonw|textgenhub)\.exe$') { continue }
        $command = $p.CommandLine
        $classification = if (!$command) { 'command-line unavailable' }
            elseif ($command -match '(?i)textgenhub|chatgpt|gemini|chromium-chatgpt-sessions' -or
                $command.Contains($Directory, [StringComparison]::OrdinalIgnoreCase)) { 'TextGenHub indicator' }
            else { 'no TextGenHub indicator' }
        $results += @{ pid=$p.ProcessId; executable=$p.ExecutablePath; classification=$classification
            resourceAccess='unknown'; blocks=$true }
    }
    return ,$results
}
