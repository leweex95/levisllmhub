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
