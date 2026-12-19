---
title: How It Works
description: "What a restore and a save of Cloud Cache Action do, step by step: the phases, symlinks, the metrics outputs and file, the job summary and the action.yml files."
---

# How It Works

This page is the reference for what a restore and a save do. To set up the action, read
[Getting Started](./getting-started.md) first.

## Restore and save phases

1. **Restore Phase (Pre/Main)**:
   - Connects to your S3 bucket using modern `@aws-sdk/client-s3`.
   - Looks for the `key`, then for each `restore-keys` entry in order, in the current ref, the pull request base branch and the default branch. The first match wins. [How a restore finds a cache](./s3-key-patterns.md#how-a-restore-finds-a-cache) shows the order in a diagram.
   - Downloads an archive larger than `download-chunk-size` (default 8 MiB) as concurrent `Range` requests, `download-concurrency` (default `8`) at a time, each retried on its own; set `download-concurrency: 1` for a single request. A provider that ignores `Range` gets the single request automatically. With `transfer-tuning: auto`, the action selects these settings from the archive size (see [Automatic tuning](./performance.md#automatic-tuning)).
   - Verifies the archive's sha256 checksum, when the object carries one, before extracting it; a mismatch is logged as a warning and counts as a cache miss (with `dual-cache: true` and `dual-cache-strict: true`, it fails the step).
   - With `streaming: true`, extracts the archive as it downloads instead, verifying the checksum at the end: a network or `tar` failure mid-stream, or a checksum mismatch, becomes a cache miss with the workspace possibly partly extracted, and there is no whole-download retry as there is in the default file mode.
   - Decompresses the archive using `zstd` (or `gzip` fallback) directly into your workspace.
   - Sets outputs (`cache-hit`, `cache-primary-key`, `cache-matched-key`, `cache-size`, `cache-storage-provider`, `cache-s3-key`, `cache-etag`, `cache-metadata`, `cache-hit-source`) plus the timings described in [Metrics and timings](#metrics-and-timings).
   - Writes a job summary table with the result, the key, source, size and duration, unless `job-summary: false`.

2. **Save Phase (Post)**:
   - If `read-only: true` or if an exact key match occurred during restore, saving is automatically skipped.
   - Checks whether another job already saved the same object first; if so, keeps that job's cache instead of overwriting it. The upload itself is a conditional create, so two saves racing for the same key cannot overwrite each other on providers that enforce `If-None-Match` (verified on AWS S3, MinIO, SeaweedFS and RustFS); providers that ignore it (verified: Garage; reportedly Google Cloud Storage's S3 interoperability) keep last-writer-wins.
   - Otherwise, archives the specified `path` directories using multi-threaded `zstd` compression.
   - Streams the compressed archive to your S3 bucket using multipart uploads via `@aws-sdk/lib-storage`, `upload-concurrency` (default `8`) parts of `upload-chunk-size` (default 64 MiB) at a time, tagged with a sha256 checksum for later integrity verification.
   - Stores any `metadata` as `x-amz-meta-*` user metadata on the saved object and any `tags` as object tags, and the metadata comes back on the next restore as the `cache-metadata` output. Providers without object tagging log one warning and save without tags (verified: SeaweedFS and MinIO store tags; Garage accepts the upload but implements no tagging API, so its tags cannot be read back).
   - Emits diagnostics and completes cleanly without breaking the build on non-fatal network interruptions.
   - Writes a job summary table with the result, the key, saved-to tiers, size and duration, unless `job-summary: false`.

The action does not expire cache archives. See [Pruning Caches](./pruning.md) for a scheduled
cleanup sub-action. A restore deletes an archive only when you set `delete-corrupt-cache: true` and
the archive fails the integrity check. See
[How Caches Are Stored](./storage.md#deleting-an-object-that-failed-the-check).

## Symlinks

Symlinks are archived as links, never followed and re-created as copies. On Windows, `windows-latest` runners use Git's bundled GNU `tar`, which this action runs with `MSYS=winsymlinks:nativestrict` (the same setting `actions/cache` uses) so that restored links come back as native NTFS symlinks rather than plain-text stand-ins. GitHub-hosted Windows runners allow creating these without extra privileges.

On a self-hosted Windows runner, the account can lack the `SeCreateSymbolicLinkPrivilege` privilege, and Developer Mode can be off. Then Git's GNU `tar` cannot create native symlinks, and the extract fails with `Cannot create symlink to ...: Operation not permitted`. When symlinks are the only failure, the action logs a warning and extracts the archive one more time with `MSYS=winsymlinks:deepcopy`. Each symlink is then restored as a copy of its target, not as a link. A symlink whose target is not in the archive still fails the restore. BSD `tar` (`C:\Windows\System32\tar.exe`) does not read `MSYS`, so the action does not retry with it. This retry applies only to the S3 tier in file mode. With `streaming: true`, or for the GitHub tier with `dual-cache: true` (`@actions/cache` runs its own `tar`), the restore still fails. The retry also fails for a symlink whose target is another symlink later in the archive. A copied directory symlink can make the restored tree much larger than the archive.

## Metrics and timings

Restore and save set four timing and size outputs on every path, so they are always defined: `cache-restore-duration-ms` and `cache-save-duration-ms` (wall-clock milliseconds of the step, `0` when it did not complete), `cache-transfer-duration-ms` (the S3 download or upload alone) and `cache-bytes` (the archive that was restored or saved, `0` when none was).

On the unified action the save runs as a post step, and it sets `cache-save-duration-ms`, `cache-transfer-duration-ms` and `cache-bytes` for itself — including zeroing them when there is nothing to save. After the post step those three therefore describe the save, while `cache-size` and `cache-restore-duration-ms` still hold the restore's values. Read a restore's byte count in a step that runs before the post step, or use the standalone `restore` and `save` actions, where each step owns its outputs.

Every step — restore, save, `prune` and `inspect` — also writes one `cloud-cache-metrics <json>` debug line. Set `metrics-file` to append that same JSON as one line to a file, resolved relative to `GITHUB_WORKSPACE`:

```yaml
- uses: xSAVIKx/cloud-cache-action@v1
  with:
    bucket: my-ci-cache-bucket
    path: ~/.npm
    key: ${{ runner.os }}-node-${{ hashFiles('**/package-lock.json') }}
    metrics-file: cache-metrics.jsonl
```

```json
{"step":"restore","timestamp":"2026-09-17T06:02:41.912Z","provider":"r2","key":"Linux-node-9f2c1a","matchedKey":"Linux-node-9f2c1a","objectKey":"octo/app/refs%2Fheads%2Fmain/Linux-node-9f2c1a/4d0f1b2c9a7e35f1/cache.tar.zst","source":"s3","bytes":199687424,"durationMs":8123,"transferDurationMs":5310,"lookupDurationMs":240,"extractDurationMs":2410,"streaming":false,"downloadParts":24,"outcome":"hit"}
```

- `step` is `restore`, `save`, `prune` or `inspect`, and `outcome` is one of `hit`, `miss`, `saved`, `exists`, `skipped`, `error`, `pruned`, `would-hit` or `would-miss`.
- `transferDurationMs` measures the S3 transfer alone in the default file mode. With `streaming: true` the archive is extracted (or compressed) as it moves, so the same field covers download-plus-extract; the `streaming` field on the line tells the two apart.
- `downloadParts` on a restore is how many ranged requests fetched the archive: `1` for a single request and `0` when nothing was downloaded.
- `lookupDurationMs` on a restore is the time to find the S3 object. In file mode, `archiveDurationMs` on a save is the time to write and hash the archive, and `extractDurationMs` on a restore is the time to unpack it. Streaming mode does these phases during the transfer, so it does not report them. A streaming step that falls back to file mode reports them.
- After an S3 download or upload, the step also logs the phases in one line, for example `Timings: lookup 0.24 s, download 5.31 s (35.9 MiB/s), extract 2.41 s, total 8.12 s`. This line is not a debug line, so it shows in every log. `total` is the whole step, including the GitHub tier in dual-cache mode. The transfer time and the rate include retries.
- `prune` and `inspect` write their line once the step has finished its work, so a step that fails earlier writes none. `prune` reports its tallies in `extra` (`prunedCount`, `prunedBytes`, `keptCount`, `dryRun`) and `inspect` reports `candidateCount`.
- Writing the file is best-effort by design: a machine-readable timing record must never fail a cache step, so a write error only logs `Could not write metrics to <path>: <reason>`.

## Job summary

After both restore and save, a step summary table is written via `core.summary` — a "Cloud cache
restore" table with the result, the primary/matched key, source, size and duration, and a
"Cloud cache save" table with the result, the key, tiers saved to, size and duration. This is on by
default; set `job-summary: false` to turn it off. No summary is written when `GITHUB_STEP_SUMMARY` is
not set. A step that fails before it reads its inputs (for example on a bad boolean input or an
unknown preset) writes no summary, and a save that skips for `read-only: true` or for a missing key
or path writes no summary. The step log and the annotation then tell the reason.

The **Result** column tells the real result of the step. A storage error does not fail the job, so
this column and the error lines are the places that show it:

| Step | Result | When |
| --- | --- | --- |
| restore | `exact hit` | The primary key matched. |
| restore | `partial hit (restore key)` | A restore key matched. |
| restore | `found (lookup only)` | `lookup-only: true` is set and a key matched. |
| restore | `miss` | No key matched, and no tier failed. |
| restore | `error (no cache)` | No tier gave a cache, and a tier failed or the step failed. |
| restore | `skipped` | `ACTIONS_CACHE_MODE` does not permit reads. |
| save | `saved` | The step wrote the archive. |
| save | `already saved` | The object was in the bucket already, for example from another job. |
| save | `not necessary (exact hit)` | The restore had an exact hit. |
| save | `no files` | The paths matched no file. |
| save | `error (not saved)` | No tier saved, because of an error, or the step failed. |
| save | `skipped` | `ACTIONS_CACHE_MODE` does not permit writes, or a tier did not save for the reason under the table. |

Each tier error that the step logged as a warning, and the error that failed the step, goes on an
`Error:` line under the table. A hit from the GitHub fallback after an S3 error shows `exact hit` or
`partial hit (restore key)`, and the S3 error stays under the table. In the same way, a dual-cache
save that writes to one tier while the other tier fails shows `saved`, with the error under the
table. An `Error:` line shows at most 1000 characters; the step log has the full text. When the
summary has at least one `Error:` line, one link to the [Troubleshooting](./troubleshooting.md) page
follows the last `Error:` line. The
`cache-hit` output still gives `true` for an exact hit only. Each table has a level-3 heading. A
restore with a wrong secret key gives this table:

```text
Cloud cache restore
| Result           | Primary key   | Matched key | Source | Size | Duration |
| error (no cache) | Linux-npm-9f2 | —           | none   | —    | 0.41 s   |

Error: Restoring from s3 failed, so it counts as a cache miss: HeadObject s3://my-ci-cache-bucket/...
returned HTTP 403 Forbidden. Check access-key, secret-key and region, ...
Troubleshooting: <URL of the Troubleshooting page>
```

The warnings of the restore step have the annotation title `Cloud cache restore`, and the warnings of
the save step have the title `Cloud cache save`. After a normal miss, the restore logs one more line
after `Cache not found for input keys: ...`. The line names the bucket, the provider and the refs
that the step searched, for example `Searched s3://my-ci-cache-bucket (provider r2) under
refs/heads/feature-x, then refs/heads/main. Set explain: true to list each candidate.`
When a tier failed and no tier gave a cache (also when the S3 client setup failed), the last line
is `No cache restored: the s3 tier failed (see the warning above). Keys searched: ...` instead, and
the Result is `error (no cache)`.

The action removes secrets from its own warning, error, failure and debug lines, from each
`Error:` line of the summary, and from each error that the CLI prints. It removes the user info of
an HTTP URL (`https://user:password@host` becomes `https://host`), the query string of an HTTP URL
(`?[query removed]`, also in a JSON-escaped URL), a signature or credential parameter in a
percent-encoded URL query (`sig`, `Signature`, `Credential`, `AWSAccessKeyId`, `X-Amz-Signature`,
`X-Amz-Credential`, `X-Amz-Security-Token`, `X-Goog-Signature`, `X-Goog-Credential`), the value of
an `X-Amz-Security-Token`, `X-Amz-Credential`, `X-Amz-Signature`, `X-Goog-Credential` or
`X-Goog-Signature` header, the credential and the signature of a SigV4 `Authorization` value, and
the text of an `Authorization:` header. Other text stays: an `s3://` path, a file path and normal
text do not change, also when they contain `@`, `?` or `sig=`. Info lines do not change.

The action does not redact lines that other code prints directly: the messages of
`@actions/cache` (the GitHub Actions Cache tier), lines of the AWS SDK, and the raw `tar` stderr
that the action passes through to the log.

## Action metadata definitions

You can inspect the full action specification files directly in the repository:

- **Unified Action**: [`action.yml`](https://github.com/xSAVIKx/cloud-cache-action/blob/main/action.yml)
- **Dedicated Restore Action**: [`restore/action.yml`](https://github.com/xSAVIKx/cloud-cache-action/blob/main/restore/action.yml)
- **Dedicated Save Action**: [`save/action.yml`](https://github.com/xSAVIKx/cloud-cache-action/blob/main/save/action.yml)
- **Inspect Action**: [`inspect/action.yml`](https://github.com/xSAVIKx/cloud-cache-action/blob/main/inspect/action.yml)

::: details `action.yml` (Click to view unified action definition)
<<< ../../action.yml{yaml}
:::

::: details `restore/action.yml` (Click to view restore action definition)
<<< ../../restore/action.yml{yaml}
:::

::: details `save/action.yml` (Click to view save action definition)
<<< ../../save/action.yml{yaml}
:::

::: details `inspect/action.yml` (Click to view inspect action definition)
<<< ../../inspect/action.yml{yaml}
:::
