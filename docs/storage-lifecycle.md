# Storage lifecycle and maintenance

TextGenHub storage inspection is read-only. Cleanup is opt-in and limited to
exact Chromium cache directories inside registered, managed profiles. It never
deletes a whole profile, authentication/session data, conversations, extensions,
recovery evidence, model assets, shared browser binaries, or temporary data
whose owner cannot be verified. See
[`storage-eligibility.json`](storage-eligibility.json) for the machine-readable
allowlist and protected-data policy.

## CLI

```powershell
poetry run textgenhub storage inspect
poetry run textgenhub storage inspect --json
poetry run textgenhub storage cleanup --dry-run
poetry run textgenhub storage cleanup --dry-run --json
poetry run textgenhub storage cleanup --apply
```

`inspect` and `cleanup --dry-run` do not modify storage. `--apply` acquires an
exclusive maintenance marker, checks registry integrity and quiescence, then
revalidates each exact allowlisted target immediately before deletion. If
inventory is incomplete, ownership is ambiguous, a session/browser/recovery
lock is present, or a managed browser may be active, apply fails closed.
The result reports estimated reclaimed bytes and the observed free-space delta;
the latter can differ because of compression, concurrent disk use, or filesystem
behavior.

The scanner distinguishes logical file length from allocated size. On Windows,
allocated-size measurement uses the filesystem-reported compressed size. A scan
with access-denied paths, reparse points, or unsupported size queries is marked
incomplete; incomplete registered-profile data is not cleanup-eligible.

## Runtime controls

- `TEXTGENHUB_BROWSER_CACHE_BUDGET_BYTES` defaults to 512 MiB per profile.
  Controlled Chromium launch paths pass this value as the disk and media cache
  limits; the offline cleanup budget is also evaluated per registered profile.
- `TEXTGENHUB_DISABLE_ON_DEVICE_AI_MODELS` defaults to enabled (anything except
  the value `0`). TextGenHub adds launch-scoped Chromium feature flags to prevent
  managed launches from downloading on-device model assets. It does not set
  Chrome's machine-wide `GenAILocalFoundationalModelSettings` policy.
- `TEXTGENHUB_STORAGE_MIN_FREE_BYTES` defaults to 5 GiB and adds an inspection
  warning when free space is below the configured threshold; it does not block
  generation or authorize deletion.
- `TEXTGENHUB_STORAGE_RETENTION_DAYS` defaults to 30 days for retirement
  metadata. Retired profiles are still protected and are never automatically
  removed.

## Windows scheduled workflow

`.github/workflows/storage-maintenance.yml` runs daily on a Windows self-hosted
runner and performs **inspection only**. Manual dispatch defaults to `inspect`;
`cleanup-dry-run` is also read-only. Apply requires a manual
`cleanup-apply` dispatch, the repository variable
`TEXTGENHUB_STORAGE_APPLY_ENABLED=true`, and the
`storage-maintenance-approval` environment. Configure required reviewers on
that environment before enabling the variable. No scheduled operation applies
cleanup.

Do not upload or publish the full JSON inventory from a production machine
without reviewing it: it can contain local paths and storage metadata. The
workflow prints only the concise summary.

## Windows qualification

From a clean checkout with Node dependencies and the Poetry environment already
installed, run `powershell -NoProfile -File .\tests\windows-production-qualification.ps1`.
The default run executes offline regression and packaging checks and read-only
session inspection. It writes a JSON receipt and local test logs under
`%LOCALAPPDATA%\textgenhub\qualification`. Review logs before sharing.

For authenticated recovery and browser failover, explicitly authorize a
dedicated test profile and a conversation suitable for an added test turn:
`-Live -DedicatedProfileConfirmed -ConversationUrl https://chatgpt.com/c/<uuid> -Session 0`.
This optional mode interrupts the dedicated browser. Keep the receipt private.
The script does not invoke storage cleanup or enable scheduled deletion.

## Coordination and limitations

Generation publishes an operation lock before rechecking the maintenance marker.
Maintenance publishes its marker before checking all operation locks, and
rechecks ownership and eligibility for each target immediately before removal.
A crashed generator can leave a lock behind. Treat it as unresolved evidence
and investigate the owning process before an operator removes anything.

These checks coordinate cooperating TextGenHub processes using the same state
directory. External Chrome instances, older versions, and other programs may
ignore the protocol. Process and listener inventories are snapshots, and
filesystem paths can change between checks and removal. Stop unrelated browser
processes and writers before maintenance. The checks do not provide an atomic
filesystem transaction against hostile or non-cooperating writers.

The scheduled workflow requires the `textgenhub-production` runner label and
repository variables `TEXTGENHUB_PRODUCTION_RUNNER_NAME`,
`TEXTGENHUB_PRODUCTION_SESSIONS_FILE` and
`TEXTGENHUB_PRODUCTION_PROFILE_ROOT`. The latter two must match the Windows
production defaults for the runner account. Missing configuration, mismatched
roots, or reparse points block the workflow. Scheduled runs remain read-only.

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
