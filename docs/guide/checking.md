---
description: "The check sub-action of Cloud Cache Action and the cloud-cache check command test the bucket, the endpoint, the region and the key pair in one run, with one table of results."
---

# Checking the Setup

The `check` sub-action tests the storage setup in one run. It lists the bucket, writes a small
object, reads the object, starts and stops a multipart upload, and deletes the object. The log
and the job summary show one table with one row for each check.

Use it in the first run of a new setup, or after a change to the bucket, the key or the policy.
The cache steps do not fail the job on a storage error. They log a warning, and the job stays
green. The `check` step fails when a required check fails. This is its purpose.

## Usage

Add the step to a workflow, with the storage inputs of your cache step:

```yaml
- uses: xSAVIKx/cloud-cache-action/check@v1
  with:
    bucket: my-ci-cache-bucket
    endpoint: https://<account-id>.r2.cloudflarestorage.com
    access-key: ${{ secrets.S3_ACCESS_KEY }}
    secret-key: ${{ secrets.S3_SECRET_KEY }}
```

You can also put the step in a workflow with `on: workflow_dispatch`, and start it by hand.

The step needs no checkout and no cache key. It takes only the storage inputs.

## The checks

The step runs the checks in this order. A check that needs the object of an earlier check does
not run when that check failed.

| Check | S3 calls | Policy action | Needed by |
| --- | --- | --- | --- |
| List the bucket | `ListObjectsV2` with `max-keys` 1 | `s3:ListBucket` | Restore with `restore-keys`, `inspect`, `prune` |
| Write an object | `PutObject` of 1 byte | `s3:PutObject` | Save |
| Read the object | `HeadObject`, and `GetObject` of byte 0 | `s3:GetObject` | Restore |
| Start and stop a multipart upload | `CreateMultipartUpload`, `AbortMultipartUpload` | `s3:PutObject`, `s3:AbortMultipartUpload` | Save of a large cache |
| Delete the object (for prune) | `DeleteObject` | `s3:DeleteObject` | `prune` |

The delete check is not required. When the storage refuses the delete, the row shows `info`, and
the step does not fail. Only `prune` needs `s3:DeleteObject`.

When the list fails because of the credentials, the bucket name, the region or the network, each
later call fails in the same way. The step then does not run the later checks. When the list
fails because the policy has no `s3:ListBucket`, the step runs the other checks.

The [Security guide](./security.md#which-s3-calls-the-action-makes) lists every S3 call of the
action and its policy action.

## Sample output

A key that can read and cannot write:

```text
Cloud cache check
Storage: s3://my-ci-cache-bucket, provider r2 (from the endpoint), region auto, path-style false
Credentials: from access-key and secret-key
Check object: octo/app/.cloud-cache-check-0f5c2a9e-7d41-4b8e-9a3c-2e6b1f0d8c47
| Check | Result | Detail |
| List the bucket | ok | ListObjectsV2, 0.21 s |
| Write an object | FAILED | PutObject returned HTTP 403 Forbidden (AccessDenied) |
| Read the object | not run | The write failed. |
| Start and stop a multipart upload | not run | The write failed. |
| Delete the object (for prune) | not run | The write failed. |
1 check failed.
The key cannot write to the bucket. Give it s3:PutObject, or use it only with read-only: true.
The Security guide lists the permission for each S3 call.
Error: Cloud cache check failed: 1 of 5 checks.
```

The first lines tell what the step used:

- **Storage** gives the bucket, the provider, the region and the addressing style. The text in
  parentheses tells why the step selected the provider: `from the provider input`,
  `from the endpoint`, `no endpoint` (AWS S3), or
  `the endpoint matches no known provider, so the generic defaults`. A custom domain in front of
  R2 or MinIO gets the generic defaults. Set `provider` when this is not correct.
- **Credentials** gives the source of the key pair: `from access-key and secret-key`, from the
  `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` environment variables, or from the default AWS
  credential chain (for example OIDC). The step never prints a key value.
- **Check object** gives the key of the object that the step writes.

## Results

| Result | Meaning |
| --- | --- |
| `ok` | The call worked. The detail gives the S3 calls and the time. |
| `FAILED` | The call failed. The detail gives the S3 call, the HTTP status and the S3 error code. A line under the table tells what to do. |
| `not run` | An earlier check failed, so this check cannot run. The detail tells which check. |
| `info` | The call failed, but the cache steps do not need it. The step does not fail. |
| `not supported by <provider>` | The provider answered `501 Not Implemented`. The step does not fail. |

Each failed check adds one line under the table. The line tells the cause and the fix. For
example: a wrong key pair, a bucket that does not exist, a bucket in another region, an endpoint
that does not answer, or a missing policy action.

## The check object

The step writes a 1-byte object at `<repository>/<prefix>/.cloud-cache-check-<id>`. The step
adds the `/` after the prefix as the cache steps do, so `prefix: ci-cache` and `prefix: /ci-cache/`
both give `<repository>/ci-cache/`. With no prefix, the object is at
`<repository>/.cloud-cache-check-<id>`. This is the location of the cache archives of the default
`s3-key-pattern`. A policy that allows the cache keys thus also allows the check object.

`<id>` is a random value that is new in each run. Two check steps at the same time, for example in
the legs of a matrix job, thus use different objects. One step does not delete or read the object
of another step.

The step deletes its object at the end. When the policy does not allow the delete, the object
stays in the bucket. It has 1 byte. A next run does not replace it, because the next run has a
different `<id>`. The objects that stay start with `<repository>/<prefix>/.cloud-cache-check-`.

The multipart upload uses the key `<repository>/<prefix>/.cloud-cache-check-<id>-multipart`. The
step stops the upload, so no object gets this key. When the stop fails, the upload stays until a
lifecycle rule or [`prune`](./pruning.md) with `abort-uploads-older-than-hours` removes it.

::: warning Object Lock
A bucket with an Object Lock default retention refuses a write without a checksum. The write check
then fails, and the detail names the error of the storage. See
[Object Lock](../providers/aws-s3.md#_4-object-lock).
:::

## Read-only keys

A key that only restores cannot write. Set `read-only: true` for such a key:

```yaml
- uses: xSAVIKx/cloud-cache-action/check@v1
  with:
    bucket: my-ci-cache-bucket
    access-key: ${{ secrets.S3_READ_ONLY_KEY }}
    secret-key: ${{ secrets.S3_READ_ONLY_SECRET }}
    read-only: true
```

With `read-only: true`, the step runs two checks and writes nothing:

| Check | S3 calls | Result |
| --- | --- | --- |
| List the bucket | `ListObjectsV2` with `max-keys` 1 | As above |
| Read an object | `HeadObject` of `<repository>/<prefix>/.cloud-cache-check-<id>-missing` | `ok` for `404 Not Found` or `200 OK`. `FAILED` for `403 Forbidden` |

A `404` is the expected answer: no object has this key. A key without `s3:GetObject` gets `403`.
On AWS S3, a key without `s3:ListBucket` also gets `403`, not `404`, for a key with no object. When
the list check and the read check both fail, the step thus names `s3:ListBucket` and
`s3:GetObject`.

## Inputs

| Input | Required | Default | Description |
| --- | :---: | :---: | --- |
| `bucket` | Yes | | The bucket of the cache |
| `endpoint` | No | | The endpoint URL of an S3-compatible provider |
| `region` | No | | The region of the bucket |
| `provider` | No | | The provider preset: `aws`, `r2`, `gcs`, `b2`, `fastly`, `garage`, `seaweedfs`, `minio`, `rustfs`, `aws-emulator` |
| `access-key` | No | | The access key ID. Without it, the step uses `AWS_ACCESS_KEY_ID` or the default AWS credential chain |
| `secret-key` | No | | The secret access key. Without it, the step uses `AWS_SECRET_ACCESS_KEY` |
| `session-token` | No | | The session token. Without it, the step uses `AWS_SESSION_TOKEN` |
| `force-path-style` | No | | Put the bucket name in the path, not in the host name |
| `prefix` | No | `''` | The prefix of the cache step. The check object goes under it |
| `read-only` | No | `false` | Check only the list and the read. Write nothing |
| `job-summary` | No | `true` | Write a "Cloud cache check" section with the table to the job summary |

The aliases `accessKey`, `secretKey` and `sessionToken` also work.

The step does not take `s3-key-pattern`, `scoped-to-repository` or the cache inputs. With a
custom `s3-key-pattern`, the check object can be outside the location of your cache archives.

## Outputs

| Output | Description |
| --- | --- |
| `check-result` | `ok` when each required check passed. `failed` when a required check failed, or when the step could not start the checks |

## On other CI systems

The [`cloud-cache` CLI](./cli.md) has the same check:

```sh
node cloud-cache.mjs check --bucket my-ci-cache-bucket
```

The command reads the same environment variables as the other commands, for example
`CLOUD_CACHE_BUCKET`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. It exits with code `0` when
each required check passed, `1` when a check failed, and `2` for a usage error. The command
prints the table in the log, so a CI system without a job summary page shows the same result.

## What the check does not prove

- It does not prove the path of a pull request from a fork. A fork gets no secrets. See
  [Troubleshooting](./troubleshooting.md#a-pull-request-from-a-fork-or-from-dependabot-has-no-cache).
- It does not prove the OIDC trust policy for other branches or other events. The check runs
  with the token of its own run.
- It does not test object tagging (`s3:PutObjectTagging`, `s3:GetObjectTagging`). A save with
  `tags`, and a streamed save, need it.
- It does not prove that a restore finds a cache. To see the lookup of a restore, use
  [Inspecting Lookups](./inspecting.md). To prove a full round trip, run the workflow two times,
  as [Getting Started](./getting-started.md#check-that-it-works) tells.
