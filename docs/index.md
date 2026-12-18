---
layout: home
title: 'Cloud Cache Action: actions/cache for S3, R2, GCS and MinIO'
titleTemplate: false
description: 'Cloud Cache Action is a drop-in replacement for actions/cache that stores GitHub Actions caches in your own S3-compatible bucket: AWS S3, Cloudflare R2, GCS, MinIO.'

hero:
  name: 'Cloud Cache Action'
  text: 'A drop-in replacement for actions/cache'
  tagline: 'Store your CI caches in your own S3-compatible bucket: AWS S3, Cloudflare R2, GCS, Backblaze B2, Fastly, Garage, SeaweedFS, MinIO or RustFS.'
  image:
    src: /logo.svg
    # The h1 next to the image has the name, so the image is decorative.
    alt: ''
  actions:
    - theme: brand
      text: Get Started
      link: /guide/getting-started
    - theme: alt
      text: Storage Providers
      link: /providers/

features:
  - title: Your bucket, your limits
    details: The GitHub Actions cache gives each repository 10 GB and removes entries that no job used for 7 days. Your bucket has the limits and the prices of your storage provider.
    link: /guide/comparison
    linkText: Compare with actions/cache
  - title: Same inputs as actions/cache
    details: The inputs, outputs, key matching and branch isolation of actions/cache v4 to v6, on the Node 24 runtime. Change the uses line, add a bucket, and keep your keys.
    link: /guide/migration
    linkText: Migrate from actions/cache
  - title: Any S3-compatible storage
    details: AWS S3 with static keys or OIDC, Cloudflare R2, Google Cloud Storage, Backblaze B2, Fastly, Garage, SeaweedFS, MinIO and RustFS.
    link: /providers/
    linkText: Compare the providers
  - title: Fast transfers
    details: Multi-threaded zstd compression, parallel ranged downloads, parallel multipart uploads, and automatic tuning from the archive size.
    link: /guide/performance
    linkText: Performance guide
  - title: Safe caches
    details: A sha256 checksum on every save, verified on restore. Conditional writes stop two concurrent saves of one key from overwriting each other.
    link: /guide/storage
    linkText: How caches are stored
  - title: CLI for other CI systems
    details: The cloud-cache command runs the same cache engine outside GitHub Actions, with the same flags as the action inputs.
    link: /guide/cli
    linkText: The cloud-cache CLI
---

## What is Cloud Cache Action?

Cloud Cache Action (`xSAVIKx/cloud-cache-action`) is a GitHub Action that restores and saves CI caches in your own S3-compatible bucket, with the same inputs and outputs as `actions/cache` v4 to v6, except `save-always`. Its command line interface, `cloud-cache`, runs the same cache engine in Bitbucket Pipelines. Other CI systems can use the generic mode, but the project did not test them.

```yaml
- uses: xSAVIKx/cloud-cache-action@v1
  with:
    bucket: my-ci-cache-bucket
    # AWS S3: remove the endpoint line and set region.
    endpoint: https://<account-id>.r2.cloudflarestorage.com
    access-key: ${{ secrets.S3_ACCESS_KEY }}
    secret-key: ${{ secrets.S3_SECRET_KEY }}
    path: ~/.npm
    key: ${{ runner.os }}-node-${{ hashFiles('**/package-lock.json') }}
    restore-keys: |
      ${{ runner.os }}-node-
```

The step restores the cache. A post step saves it when the job succeeds, as `actions/cache` does. The [Getting Started](./guide/getting-started.md) guide gives the set-up in four steps and tells how to check the first cache hit. To move an existing workflow, read [Migrate from actions/cache](./guide/migration.md).

**Works with:** [AWS S3](./providers/aws-s3.md), [Cloudflare R2](./providers/cloudflare-r2.md), [Google Cloud Storage](./providers/google-cloud-storage.md), [Backblaze B2](./providers/backblaze-b2.md), [Fastly Object Storage](./providers/fastly-storage.md), [Garage](./providers/garage.md), [SeaweedFS](./providers/seaweedfs.md), [MinIO](./providers/minio.md), [RustFS](./providers/rustfs.md), the [AWS Emulator](./providers/aws-emulator.md) for tests, and [Bitbucket Pipelines](./guide/bitbucket.md) through the CLI.
