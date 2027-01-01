#Requires -Version 7.2
[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateSet('DryRun','Classify','Apply','Rollback')] [string] $Mode = 'DryRun',
    [string] $RegistryPath = (Join-Path $env:LOCALAPPDATA 'textgenhub/sessions.json'),
    [string] $ExpectedHash,
    [string] $BackupManifest,
    [string] $ReviewedEvidence,
    [string] $ReviewManifestOutput,
    [switch] $ClientsStopped
)
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'Windows required.' }
$path = [IO.Path]::GetFullPath($RegistryPath)
$dir = [IO.Path]::GetDirectoryName($path)
function Assert-PlainPath([string] $p) {
    $item = Get-Item -LiteralPath $p -Force
    while ($item) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Reparse path rejected.' }
        $item = if ($item -is [IO.FileInfo]) { $item.Directory } else { $item.Parent }
    }
}
Assert-PlainPath $path
function Hash-File([string] $p) { (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash }
function Read-Registry([string] $p) {
    # JsonNode preserves date strings and unknown fields.
    return ,([System.Text.Json.Nodes.JsonNode]::Parse([IO.File]::ReadAllText($p)))
}
 . (Join-Path $PSScriptRoot 'DebugPortEvidence.ps1')
if ($Mode -eq 'Classify') {
    $records = @(Get-PortEvidence $dir)
    $counts = @{}
    foreach ($record in $records) { $counts[$record.category] = 1 + [int]$counts[$record.category] }
    $eligible = @{}
    foreach ($record in $records) {
        if ($record.category -eq 'safe-to-acknowledge historical archive') { $eligible[$record.name] = $record.sha256 }
    }
    if ($ReviewManifestOutput) {
        # CreateNew prevents overwriting any existing file or evidence.
        $output = [IO.Path]::GetFullPath($ReviewManifestOutput)
        if ([IO.Path]::GetDirectoryName($output) -eq $dir) { throw 'Write manifest outside the registry directory.' }
        $stream = [IO.File]::Open($output,'CreateNew','Write','None')
        try {
            $bytes = [Text.Encoding]::UTF8.GetBytes(($eligible | ConvertTo-Json))
            $stream.Write($bytes,0,$bytes.Length)
        } finally { $stream.Dispose() }
    }
    $classifyRoot = Read-Registry $path
    $classifyProfiles = @($classifyRoot['sessions'].AsArray() | ForEach-Object { if ($_['userDataDir']) { [string]$_['userDataDir'] } })
    @{ mode='Classify'; counts=$counts; evidence=$records; processes=@(Get-PortProcesses $dir $classifyProfiles) } | ConvertTo-Json -Depth 10
    return
}
$hash = Hash-File $path
$root = Read-Registry $path
if ($root['sessions'] -isnot [System.Text.Json.Nodes.JsonArray]) { throw 'Invalid session registry.' }
$mapping = @{ 1 = @(9222,9231); 7 = @(9222,9232); 10 = @(9223,9233) }
$rows = @($root['sessions'].AsArray())
$all = @($rows)
if ($root['metadata'] -and $root['metadata']['retiredSessions']) {
    foreach ($r in $root['metadata']['retiredSessions'].AsArray()) {
        if (!$r['session']) { throw 'Invalid retired session.' }
        $all += $r['session']
    }
}
$plan = @()
foreach ($index in @(1,7,10)) {
    $matches = @($rows | Where-Object { $null -ne $_['index'] -and [string]$_['index'] -eq "$index" })
    if ($matches.Count -ne 1) { throw "Ambiguous index $index." }
    $s = $matches[0]
    if ([string]$s['id'] -match '(?i)translation') { throw 'Translation session cannot be changed.' }
    $from, $to = $mapping[$index]
    if ($Mode -eq 'Rollback') { $from, $to = $to, $from }
    if ([int]([string]$s['debugPort']) -ne $from -or !$s['id'] -or !$s['userDataDir']) {
        throw "Unexpected source record for $index."
    }
    $owners = @($all | Where-Object { [string]$_['id'] -eq [string]$s['id'] })
    if ($owners.Count -ne 1) { throw 'Duplicate session identity.' }
    if ($Mode -ne 'Rollback' -and @($all | Where-Object { [int]([string]$_['debugPort']) -eq $to }).Count) { throw "Target port $to registered." }
    $plan += @{ index=$index; id=[string]$s['id']; from=$from; to=$to }
}
foreach ($override in @($env:TEXTGENHUB_CONVERSATIONS,$env:TEXTGENHUB_GEMINI_CONVERSATIONS)) {
    if ($override) { throw 'Remove conversation path overrides before remediation.' }
}
$bindingHashes = @{}
# Audit both provider registries. Index-only bindings cannot establish ownership.
foreach ($name in @('conversations.json','gemini-conversations.json')) {
    $file = Join-Path $dir $name
    if (!(Test-Path -LiteralPath $file)) { continue }
    Assert-PlainPath $file
    $bindingHashes[$file] = Hash-File $file
    $registry = Read-Registry $file
    if (!$registry['conversations']) { throw "Invalid $name." }
    foreach ($section in @('conversations','managedTabs')) {
        if (!$registry[$section]) { continue }
        foreach ($entry in $registry[$section].AsObject()) {
            $c = $entry.Value
            if ($null -eq $c['session']) { continue }
            if ($mapping.ContainsKey([int]$c['session'])) {
                $idx = [int]$c['session']
                $expected = ($plan | Where-Object index -eq $idx).id
                if (!$c['sessionId'] -or [string]$c['sessionId'] -ne $expected) {
                    throw "Unresolved $section binding in $name."
                }
                if ($c['requests']) {
                    foreach ($request in $c['requests'].AsObject()) {
                        if ([string]$request.Value['status'] -notin @('complete','completed','failed','cancelled')) {
                            throw 'Outstanding conversation request.'
                        }
                    }
                }
            }
        }
    }
}
# Historical archives remain untouched. Only live dependencies on the ports
# being moved or assigned block this migration.
$affectedPorts = @(9222,9223,9231,9232,9233)
$classified = @(Get-PortEvidence $dir)
$review = @{}
if ($ReviewedEvidence) {
    Assert-PlainPath $ReviewedEvidence
    $review = Get-Content -LiteralPath $ReviewedEvidence -Raw | ConvertFrom-Json -AsHashtable
    if ($review -isnot [System.Collections.IDictionary]) { throw 'Invalid review manifest.' }
}
$blockers = @()
$evidenceHashes = @{}
foreach ($record in $classified) {
    $file = Join-Path $dir $record.name
    if ($record.sha256) { $evidenceHashes[$record.name] = $record.sha256 }
    else { $evidenceHashes[$record.name] = Hash-File $file }
    if ($null -ne $record.port -and $record.port -notin $affectedPorts) { continue }
    if ($record.category -ne 'safe-to-acknowledge historical archive') {
        $blockers += "Recovery dependency: $($record.name) ($($record.category))."
    } elseif (!$review.Contains($record.name) -or $review[$record.name] -ne $record.sha256) {
        $blockers += "Review required: $($record.name)."
    }
}
if (!$ClientsStopped) { $blockers += 'Client shutdown not confirmed.' }
$profiles = @($all | ForEach-Object { if ($_['userDataDir']) { [string]$_['userDataDir'] } })
$processes = @(Get-PortProcesses $dir $profiles $affectedPorts)
if (@($processes | Where-Object blocks).Count) { $blockers += 'TextGenHub clients or ambiguous debug endpoints require shutdown.' }
$ports = @(Get-NetTCPConnection -ErrorAction Stop | Where-Object State -eq Listen | Select-Object -ExpandProperty LocalPort)
if (@($plan | Where-Object { $ports -contains $_.to }).Count) { $blockers += 'Target port has a listener.' }
$result = @{ mode=$Mode; registryHash=$hash; plan=$plan; blockers=@($blockers | Select-Object -Unique)
    evidence=$classified; processes=$processes }
if ($Mode -eq 'DryRun') { $result | ConvertTo-Json -Depth 8; return }
if (!$ExpectedHash -or $ExpectedHash -ne $hash) { throw 'Supply the current dry-run hash.' }
if ($blockers.Count) { throw ($blockers -join ' ') }
if (!$PSCmdlet.ShouldProcess($path, $Mode)) { return }
# Cooperating generation checks this marker. Non-cooperating clients must remain stopped.
$marker = Join-Path $dir '.textgenhub-storage-maintenance.lock'
$lock = [IO.File]::Open($marker, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
try {
    if ((Hash-File $path) -ne $hash) { throw 'Registry changed.' }
    if ($Mode -eq 'Apply') {
        $backupDir = Join-Path $dir ('port-backup-' + [guid]::NewGuid())
        New-Item -ItemType Directory -Path $backupDir | Out-Null
        $acl = Get-Acl -LiteralPath $backupDir
        $acl.SetAccessRuleProtection($true, $false)
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $rule = [Security.AccessControl.FileSystemAccessRule]::new($identity,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
        $acl.AddAccessRule($rule)
        Set-Acl -LiteralPath $backupDir -AclObject $acl
        $backup = Join-Path $backupDir 'sessions.json'
        [IO.File]::Copy($path,$backup)
        if ((Hash-File $backup) -ne $hash) { throw 'Backup verification failed.' }
        foreach ($p in $plan) {
            $s = $rows | Where-Object { [string]$_['index'] -eq [string]$p.index }
            $s['debugPort'] = [System.Text.Json.Nodes.JsonValue]::Create([int]$p.to)
        }
        $content = $root.ToJsonString([System.Text.Json.JsonSerializerOptions]@{ WriteIndented=$true })
        $manifest = Join-Path $backupDir 'manifest.json'
    } else {
        if (!$BackupManifest) { throw 'Rollback requires a backup manifest.' }
        Assert-PlainPath $BackupManifest
        $m = Get-Content -LiteralPath $BackupManifest -Raw | ConvertFrom-Json
        $backup = Join-Path ([IO.Path]::GetDirectoryName($BackupManifest)) 'sessions.json'
        Assert-PlainPath $backup
        if ($m.registryPath -ne $path -or $m.afterHash -ne $hash -or (Hash-File $backup) -ne $m.beforeHash) {
            throw 'Rollback identity or hash mismatch.'
        }
        $content = [IO.File]::ReadAllText($backup)
    }
    $temp = Join-Path $dir ([guid]::NewGuid().ToString() + '.tmp')
    try {
        $bytes = [Text.UTF8Encoding]::new($false).GetBytes($content)
        $f = [IO.File]::Open($temp,'CreateNew','Write','None')
        try { $f.Write($bytes,0,$bytes.Length); $f.Flush($true) } finally { $f.Dispose() }
        $newHash = Hash-File $temp
        if ($Mode -eq 'Apply') {
            # Persist rollback metadata before replacement.
            @{ registryPath=$path; beforeHash=$hash; afterHash=$newHash } |
                ConvertTo-Json | Set-Content -LiteralPath $manifest -Encoding utf8
        }
        if ((Hash-File $path) -ne $hash) { throw 'Registry changed before replacement.' }
        if (@(Get-PortProcesses $dir $profiles $affectedPorts | Where-Object blocks).Count) {
            throw 'TextGenHub client or ambiguous endpoint appeared during migration.'
        }
        foreach ($file in $bindingHashes.Keys) {
            if ((Hash-File $file) -ne $bindingHashes[$file]) { throw 'Conversation registry changed.' }
        }
        foreach ($name in @('conversations.json','gemini-conversations.json')) {
            $file = Join-Path $dir $name
            if ((Test-Path -LiteralPath $file) -and !$bindingHashes.ContainsKey($file)) {
                throw 'Conversation registry appeared during migration.'
            }
        }
        $newEvidence = @(Get-PortEvidence $dir | Where-Object { $_.name -ne [IO.Path]::GetFileName($marker) })
        if ($newEvidence.Count -ne $evidenceHashes.Count) { throw 'Recovery inventory changed.' }
        foreach ($record in $newEvidence) {
            if (!$evidenceHashes.ContainsKey($record.name) -or
                (Hash-File (Join-Path $dir $record.name)) -ne $evidenceHashes[$record.name]) { throw 'Archive changed.' }
            $previous = $classified | Where-Object name -eq $record.name
            if ($record.category -ne $previous.category) { throw 'Recovery dependency changed.' }
        }
        $listeners = @(Get-NetTCPConnection -ErrorAction Stop | Where-Object State -eq Listen | Select-Object -ExpandProperty LocalPort)
        if (@($plan | Where-Object { $listeners -contains $_.to }).Count) { throw 'Target listener appeared.' }
        [IO.File]::Replace($temp,$path,[NullString]::Value)
        if ((Hash-File $path) -ne $newHash) { throw 'Post-replacement hash mismatch. Stop clients and review backup.' }
        @{ mode=$Mode; registryHash=$newHash; backupManifest=$BackupManifest; manifest=$manifest } | ConvertTo-Json
    } finally { if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp } }
} finally {
    $lock.Dispose()
    Remove-Item -LiteralPath $marker
}
