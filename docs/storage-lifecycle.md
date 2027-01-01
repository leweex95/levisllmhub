# Storage lifecycle and maintenance

Inspection and dry runs are read-only. Apply requires verified quiescence,
exclusive maintenance ownership and a complete inventory. Unknown profiles,
extensions, cookies, conversations, shared binaries and unverified temporary
files remain protected. See [the policy](storage-eligibility.json).

## Commands

```powershell
poetry run textgenhub storage inspect --json
poetry run textgenhub storage cleanup --dry-run --json
# Explicitly authorized local apply only
poetry run textgenhub storage cleanup --apply --json
poetry run textgenhub storage cleanup --apply --if-low-space --json
```

The last command skips successfully when free space is at or above the
threshold. Reports include estimated reclaimed bytes, observed free-space
delta, remaining free bytes, skipped targets and blockers. Disk delta can
include concurrent filesystem activity.

## Policy and controls

- `TEXTGENHUB_BROWSER_CACHE_BUDGET_BYTES` defaults to 512 MiB per profile.
  Known cache directories are selected oldest first when over budget.
- `TEXTGENHUB_DISABLE_ON_DEVICE_AI_MODELS` defaults to enabled for managed
  Chromium launches. It changes launch flags only.
- `TEXTGENHUB_STORAGE_MIN_FREE_BYTES` defaults to 20 GiB.
- `TEXTGENHUB_STORAGE_RETENTION_DAYS` defaults to seven days. Existing
  retirement deadlines are honored even if they are later.
- `TEXTGENHUB_IDLE_CLOSE_ENABLED=1` opts into detached idle workers.
  `TEXTGENHUB_IDLE_TIMEOUT_SECONDS` defaults to 600. Activity is recorded
  while holding the session lock. A detached worker observes a complete idle
  interval, including trusted input, focus, drafts and generation. It reacquires
  the lock and rechecks the process start time, PID, endpoint, profile and
  recovery evidence before closing. Missing evidence prevents shutdown.
  Only ChatGPT launches made by TextGenHub's controlled launcher with idle
  shutdown enabled and a verified spawned PID receive a receipt. Existing
  Chrome instances, externally launched browsers, Gemini and launches without
  a verifiable PID are never automatically closed. A focused window or an
  unknown tab prevents closure. Browser observation is conservative and may
  defer shutdown indefinitely during interactive use.

Retired profiles require a committed matching lifecycle journal, elapsed
retention, isolated identity and no durable conversation references. The
committed lifecycle journal must also bind the previous profile path and port.
Older journals without that evidence require review. Additional Chrome profiles
or declared authentication dependencies block deletion. Registry
records remain as tombstones after deletion to preserve identity and replay
protection. Exact model directories inside registered managed profiles may be
removed when quiescent. Duplicate atomic writes of a completed maintenance
journal are the only temporary files eligible for cleanup. Their contents and
filesystem identity are checked. Unknown temporary directories remain protected.

Retired profile deletion retains a token marker until the last step. A partial
deletion can resume only with that marker and the original filesystem identity.
A missing marker or replacement directory requires review.

Destructive operations write an intent to
`storage-maintenance-journal.json` before deletion. A subsequent apply
revalidates the target and filesystem identity before resuming. Changed
identities, unreadable evidence and partial targets that no longer qualify
require review. Never remove the journal to bypass a blocker.

## Windows workflow and qualification

Daily inspection remains read-only. The scheduled apply and 15-minute low-space
check require all three repository variables
`TEXTGENHUB_STORAGE_AUTO_ENABLED=true`,
`TEXTGENHUB_STORAGE_APPLY_ENABLED=true` and
`TEXTGENHUB_STORAGE_QUALIFIED_SHA` equal to the exact deployed commit.
Leave these unset until explicitly approved. Manual apply still requires the
approval environment. The workflow verifies the configured production runner
and roots before using them.

On Windows, from a clean checkout with Poetry, Node 24 and npm dependencies
installed, run the following offline qualification commands.

```powershell
poetry install
npm ci
# Synthetic storage assessment and full offline suites on an isolated Windows host
powershell -NoProfile -File .\tests\windows-production-qualification.ps1 -IsolatedStorage
# Read-only assessment on the intended runner, after verifying roots
powershell -NoProfile -File .\tests\windows-production-qualification.ps1 -StorageReadOnly
```

For a read-only assessment of the actual runner's access handles, ownership,
reclaimable bytes, skipped targets and blockers, run
`poetry run textgenhub storage qualify --json`. Keep its output private.
The assessment requests Windows access handles without deleting or writing
targets. It checks up to 10,000 entries per target and blocks on incomplete
permission inventories. ACL changes and sharing violations can still occur
after assessment. The `-StorageReadOnly` qualification saves the
assessment locally and fails if it reports blockers.

The isolated mode creates synthetic roots under the evidence directory and never qualifies actual production storage. The receipt records the commit and step outcomes under
`%LOCALAPPDATA%\textgenhub\qualification`. Review the receipt and verify
production roots, permissions, skipped targets and blockers before any opt-in.
The optional `-Live -DedicatedProfileConfirmed -ConversationUrl
https://chatgpt.com/c/<uuid> -Session 0` mode interrupts a dedicated browser
and requires separate authorization. Qualification does not enable automation.

Set the runner label `textgenhub-production` and repository variables
`TEXTGENHUB_PRODUCTION_RUNNER_NAME`,
`TEXTGENHUB_PRODUCTION_SESSIONS_FILE` and
`TEXTGENHUB_PRODUCTION_PROFILE_ROOT` to the exact runner name and absolute
Windows default paths. Configure reviewers for
`storage-maintenance-approval` before enabling manual apply.

## Coordination and limitations

Generation and session locks coordinate cooperating processes. Maintenance
publishes its marker before checking locks, and generation checks the marker
after publishing its lock. Every deletion rechecks inventory and ownership.
External programs can still race filesystem checks. Stop non-cooperating
clients before apply. Never publish full inventories containing local paths.

## Legacy Windows qualification

Non-contiguous integer indices are valid. A null index is not selectable by
numeric index. A unique stable identity can address a legacy record only when
its endpoint is uniquely owned. Duplicate debug ports block attachment to
those records, even when pinned by identity. Storage cleanup remains blocked
for an invalid registry. Inspection never rewrites the registry.

Master selects the first matching index and connects to its configured port
(with a 9222 fallback). A port identifies a listener, so duplicate assignments
can attach to the wrong profile. The PR rejects ambiguous endpoints. Do not
renumber live records automatically. For remediation, inventory each profile,
its running browser command line and pinned conversation identities, back up
the registry privately, and stop affected clients. Allocate distinct unused
ports per profile and verify each browser's user-data directory before an
operator-controlled change. Preserve stable IDs and conversation bindings.
Keep the null-index translation record intact until its owning application
confirms its semantics. Reinspect read-only before restarting clients.

Run `powershell -NoProfile -File .\tests\windows-requalification.ps1`
from a clean checkout with Poetry, Python 3.13, Node 24 and npm dependencies
installed. Supply `-PreviousReceipt <path>` to reuse passing checks for the
same commit. The script creates an isolated locked Poetry environment and
writes local evidence. It leaves authenticated browser checks unverified.

Configure the repository Actions runner with labels `self-hosted`, `windows`,
`textgenhub-production`. Under Settings → Secrets and variables → Actions →
Variables set `TEXTGENHUB_PRODUCTION_RUNNER_NAME` to the exact runner name,
`TEXTGENHUB_PRODUCTION_SESSIONS_FILE` to the runner account's
`%LOCALAPPDATA%\textgenhub\sessions.json` expanded to an absolute path, and
`TEXTGENHUB_PRODUCTION_PROFILE_ROOT` to its absolute
`%LOCALAPPDATA%\chromium-chatgpt-sessions` path. Leave
`TEXTGENHUB_STORAGE_APPLY_ENABLED` unset. Verify the runner account owns the
intended roots. Repository settings require administrative access to inspect.

## Windows debug-port remediation

Use PowerShell 7.2+ on Windows. Stop all TextGenHub clients and managed browsers
first. The utility checks profile paths, command lines, ancestry and debug
listeners. Unrelated executable names alone do not block it. It does not stop
processes or alter recovery records.

```powershell
$tool = '.\scripts\Repair-TextGenHubDebugPorts.ps1'
& $tool
# Independently review every archived recovery record and its bound requests.
# Supply a private JSON object mapping each reviewed archive filename to SHA256.
& $tool -ReviewedEvidence 'C:\private\reviewed-archives.json' -ClientsStopped
# Copy the registryHash from the fresh dry run. Apply only with no blockers.
& $tool -Mode Apply -ReviewedEvidence 'C:\private\reviewed-archives.json' -ClientsStopped -ExpectedHash '<SHA256>'
# Use the returned manifest and the current registry hash for rollback.
& $tool -Mode Rollback -BackupManifest '<backup-directory>\manifest.json' -ReviewedEvidence 'C:\private\reviewed-archives.json' -ClientsStopped -ExpectedHash '<current SHA256>'
```

Archive acknowledgement requires independent verification of request disposition
and conversation ownership. Never acknowledge active locks or unresolved
submissions. Index-only bindings for affected sessions block migration.
Inspect both provider registries, managed tabs, stable session IDs and request
journals. Port changes leave those records untouched. The utility checks
listeners and process snapshots again before replacement. Stop non-cooperating
clients throughout the operation. These checks cannot prevent external processes
from starting between checks. Rollback restores the exact backup and reintroduces
the original port conflicts. Keep clients stopped until conflicts are resolved.

The backup and manifest contain private local information. Retain them securely.
Hardcoded 9222 defaults exist in browser launch and legacy routing code.
The migration changes explicit registry ports only. Do not start a client
that ignores configured ports. Review `session-routing.js`,
`session-lifecycle.js`, both provider conversation CLIs and
`attempt-lock.js` before restarting. No authentication files are copied or edited.

Run the read-only classifier first:

```powershell
& .\scripts\Repair-TextGenHubDebugPorts.ps1 -Mode Classify
```

Optionally add `-ReviewManifestOutput 'C:\private\review.json'` to create a
new hash-bound manifest of validated, unreferenced historical archives.
Review the report and independently verify disposition before supplying this
manifest as `-ReviewedEvidence`. Only archives for affected ports need review.
Live locks, malformed affected evidence and referenced owners block migration.
Historical inconclusive outcomes remain uncertain and never authorize replay.
Process diagnostics expose PID, executable and command-line classification.
CIM indicates resource use from paths and ancestry and cannot prove file-handle
access. Ambiguous debug listeners or inaccessible candidate command lines block
apply. Stop clients before migration.
