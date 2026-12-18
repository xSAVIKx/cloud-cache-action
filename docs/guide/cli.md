---
description: "The cloud-cache CLI runs the Cloud Cache Action engine in any CI system or on a local machine, with the same cache keys and S3 object keys as the action."
---

# The cloud-cache CLI

## What it is

`cloud-cache` is a command line tool. It runs the same cache engine as the GitHub Action. Use it in GitHub Actions, in Bitbucket Pipelines, or on a local machine. Other CI systems can use the generic mode, but the project did not test them. See [Other CI systems](#other-ci-systems-generic-mode-not-tested).

The CLI has four commands. They match the action and its sub-actions: `restore`, `save`, `inspect` and `prune`. The flags have the names of the action inputs. The cache keys and the S3 object keys are the same as the keys of the action.

## Requirements

- Node.js 24 or later.
- `tar` in the `PATH`.
- `zstd` in the `PATH`. If `zstd` is not available, the engine uses `gzip`.

BusyBox `tar` is not supported. The CLI stops with this message:

```text
BusyBox tar is not supported. Install GNU tar and zstd, for example: apk add tar zstd
```

On Alpine Linux, run `apk add tar zstd`.

## Install

Download the CLI from a GitHub release. The first release that includes the CLI, and each later release, has two files: `cloud-cache.mjs` and `SHA256SUMS`.

1. Set the version.
2. Download both files.
3. Check the checksum.
4. Run the file with Node.js.

```sh
VERSION=<version>
BASE="https://github.com/xSAVIKx/cloud-cache-action/releases/download/v${VERSION}"
curl -fsSLO "${BASE}/cloud-cache.mjs"
curl -fsSLO "${BASE}/SHA256SUMS"
sha256sum -c SHA256SUMS
node cloud-cache.mjs --version
```

Replace `<version>` with the version that you want. Use the version of a release that has the `cloud-cache.mjs` asset. The command `sha256sum -c` prints `cloud-cache.mjs: OK` when the file is correct. On macOS, use `shasum -a 256 -c SHA256SUMS`.

### Verify the build provenance

A new release also has a build provenance attestation for `cloud-cache.mjs`. The attestation shows that the release workflow of this repository built the file. To verify it, install the [GitHub CLI](https://cli.github.com/) and run this command in the directory that has the file:

```sh
gh attestation verify cloud-cache.mjs --repo xSAVIKx/cloud-cache-action
```

The command exits with code 0 when the attestation is correct. An older release has no attestation, and the command fails for it. For an older release, use the checksum only.

## Commands

```text
cloud-cache <command> [flags]
```

| Command   | What it does                                                | Matching action                          |
| --------- | ----------------------------------------------------------- | ---------------------------------------- |
| `restore` | Restores a cache. It saves its state for a later `save`.    | `xSAVIKx/cloud-cache-action/restore`     |
| `save`    | Saves a cache. After a `restore`, it reads the state of that restore. | `xSAVIKx/cloud-cache-action/save` |
| `inspect` | Shows which cache a restore would pick. It downloads nothing. | `xSAVIKx/cloud-cache-action/inspect`   |
| `prune`   | Deletes old caches.                                         | `xSAVIKx/cloud-cache-action/prune`       |

Run `cloud-cache --help` to see the commands and the flags of the CLI itself.

Run `cloud-cache <command> --help` to see the flags of one command. The help shows the flags in groups: required, storage, cache, transfer, advanced, and the CLI flags. Each flag has a short description, its default and its environment variable. The descriptions come from the action manifests. A note marks the flags that work only in GitHub Actions, and tells what some other flags do on the CLI.

```text
$ cloud-cache prune --help
Usage: cloud-cache prune [flags]

Delete old caches.
...
Required:
  --bucket <value>            The S3 bucket name where cache archives are stored. Env:
                              CLOUD_CACHE_BUCKET, then AWS_S3_BUCKET or S3_BUCKET.
...
```

An unknown flag gives a usage error. When a flag of the command has a near name, the error names it:

```text
error: unknown flag --buket. The nearest flag of restore is --bucket
```

The errors and warnings of a command use the names of the action inputs, for example `Input "upload-chunk-size"`. On the CLI, that input is the flag `--upload-chunk-size`.

## Inputs: flags and environment variables

Each flag has the name of an action input. For example, `--key`, `--path`, `--restore-keys` and `--bucket`.

Each input also has an environment variable. The name is `CLOUD_CACHE_` and the input name in upper case, with `-` as `_`. For example, `--restore-keys` reads `CLOUD_CACHE_RESTORE_KEYS`.

The CLI reads each input in this order:

1. The flag.
2. The environment variable.
3. The default value.

Three inputs also read standard AWS variables when the flag and the `CLOUD_CACHE_*` variable are not set. `bucket` reads `AWS_S3_BUCKET` or `S3_BUCKET`. `endpoint` reads `AWS_ENDPOINT_URL_S3`, then `AWS_ENDPOINT_URL`. `region` reads `AWS_REGION` or `AWS_DEFAULT_REGION`.

The default values are the same as the `default:` values in the action manifest of the command. For the meaning of each input, run `cloud-cache <command> --help` or read [Inputs and Outputs](./reference.md).

Follow these rules for flag values:

- A boolean flag takes `true`, `True`, `TRUE`, `false`, `False` or `FALSE`. Put the value after `=`, for example `--lookup-only=true`. A flag without a value means `true`.
- An input environment variable, such as `CLOUD_CACHE_LOOKUP_ONLY`, takes the same values as the flag. The action inputs also take these values. Another value gives a warning, and the CLI uses the default.
- The variable of a CLI flag, such as `CLOUD_CACHE_DEBUG`, takes `true`, `false`, `1` or `0`, in any case. Another value is a usage error.
- Some inputs take one value for each line: `path`, `restore-keys`, `metadata` and `tags`. Repeat the flag for each line. The CLI joins the values with a newline.
- Put secrets in environment variables, not in flags. A flag is visible in the process list.

```sh
export CLOUD_CACHE_BUCKET=my-cache-bucket
export CLOUD_CACHE_ACCESS_KEY=...
export CLOUD_CACHE_SECRET_KEY=...

node cloud-cache.mjs restore \
  --key "deps-$(sha256sum package-lock.json | cut -d' ' -f1)" \
  --restore-keys deps- \
  --path node_modules \
  --path ~/.npm
```

### Flags of the CLI itself

| Flag                   | Environment variable        | Meaning                                                          |
| ---------------------- | --------------------------- | ---------------------------------------------------------------- |
| `--state-file <path>`  | `CLOUD_CACHE_STATE_FILE`    | The state file. Default: `<tmpdir>/cloud-cache-state.json`.      |
| `--outputs-file <path>` | `CLOUD_CACHE_OUTPUTS_FILE` | The outputs file. Without it, the CLI only prints the outputs.   |
| `--debug`              | `CLOUD_CACHE_DEBUG`         | Prints debug messages. The variable accepts `true`, `1`, `false` or `0`, in any case. Other values stop the CLI with exit code 2. |
| `--help`               |                             | Prints the help text.                                            |
| `--version`            |                             | Prints the version.                                              |

## Bitbucket Pipelines

The CLI has an adapter for Bitbucket Pipelines. It reads the run from the `BITBUCKET_*` variables. See [Bitbucket Pipelines](./bitbucket.md).

These flags are for Bitbucket. Each flag has an environment variable.

| Flag                                | Environment variable             | Meaning                                                                                  |
| ----------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------- |
| `--platform <value>`                | `CLOUD_CACHE_PLATFORM`           | `auto`, `generic` or `bitbucket`. Default: `auto`. `auto` picks `bitbucket` when `BITBUCKET_BUILD_NUMBER` is set. |
| `--allow-ref-override[=true\|false]` | `CLOUD_CACHE_ALLOW_REF_OVERRIDE` | On `bitbucket`, use `CLOUD_CACHE_REF`, `CLOUD_CACHE_BASE_REF` and `CLOUD_CACHE_REPOSITORY`. |
| `--role-arn <arn>`                  | `CLOUD_CACHE_ROLE_ARN`           | The AWS role for the Bitbucket OIDC token.                                               |
| `--save-on-failure[=true\|false]`   | `CLOUD_CACHE_SAVE_ON_FAILURE`    | `save` only. On `bitbucket`, save also when the step failed.                             |

## Hash templates in keys

The values of `--key` and `--restore-keys` can contain `{hash:<glob>[,<glob>...]}`. The CLI replaces each template with the `hashFiles` hash of the matching files. The globs are relative to the workspace.

```sh
node cloud-cache.mjs restore --key "deps-{hash:package-lock.json}" --path node_modules
```

The template ends at the first `}`. A glob with braces, such as `**/*.{lock,json}`, does not work. Use two globs that a comma separates, for example `{hash:**/*.lock,**/*.json}`. For all rules, see [Key hashing with `{hash:}`](./bitbucket.md#key-hashing-with-hash).

## Context variables

A CI system sets the repository and the refs. The CLI cannot find them, so you set them with these environment variables.

| Variable                       | Meaning                                                                   | Default                       |
| ------------------------------ | ------------------------------------------------------------------------- | ----------------------------- |
| `CLOUD_CACHE_REPOSITORY`       | The repository name. It replaces `${GITHUB_REPOSITORY}` in the key pattern. | Empty                       |
| `CLOUD_CACHE_REF`              | The ref of this run. A branch name or a full ref.                         | None                          |
| `CLOUD_CACHE_BASE_REF`         | The base branch of a pull request.                                        | None                          |
| `CLOUD_CACHE_DEFAULT_BRANCH`   | The default branch of the repository.                                     | None                          |
| `CLOUD_CACHE_WORKSPACE`        | The directory that relative paths use.                                    | The current directory         |
| `CLOUD_CACHE_EVENT_NAME`       | The name of the event that started the run.                               | `cli`                         |

On Bitbucket, `CLOUD_CACHE_WORKSPACE` also sets the workspace when you set it. When you do not set it, the workspace is `BITBUCKET_CLONE_DIR`, not the current directory. The CLI ignores `CLOUD_CACHE_EVENT_NAME` on Bitbucket. See [Refs and cache scopes](./bitbucket.md#refs-and-cache-scopes).

These variables are not input values. An input with the same environment name reads only its flag. For example, the `prune` input `ref` reads only `--ref`, not `CLOUD_CACHE_REF`.

If `CLOUD_CACHE_REPOSITORY` is empty, the cache keys have no repository part. All repositories that use the same bucket and prefix then share their caches. The CLI prints a warning when the variable is empty. Set the variable in every job, or set `--scoped-to-repository=false` if you want to share the caches.

### How refs scope the keys

The key pattern contains `${ref}`. By default, a cache belongs to one ref. This is the same rule as in the action. See [S3 Key Templating](./s3-key-patterns.md).

- A bare branch name such as `main` and a full ref such as `refs/heads/main` give the same key.
- `save` writes under `CLOUD_CACHE_REF`.
- `restore` searches these refs in order: `CLOUD_CACHE_REF`, then `CLOUD_CACHE_BASE_REF`, then `CLOUD_CACHE_DEFAULT_BRANCH`.
- If you do not set `CLOUD_CACHE_REF`, the keys are not scoped to a ref. `save` and `restore` then use the same keys for all refs, and the CLI does not use `CLOUD_CACHE_BASE_REF` or `CLOUD_CACHE_DEFAULT_BRANCH`.

Set `CLOUD_CACHE_REF` in every job that uses a scoped cache.

## The state file

`restore` writes a JSON file. `save` reads it. This is how `save` knows which key a `restore` matched. After an exact hit, `save` skips the upload.

- The default path is `cloud-cache-state.json` in the temporary directory of the OS.
- The OS reads the temporary directory from `TMPDIR` on Linux and macOS, and from `TEMP` or `TMP` on Windows. Use the same `--state-file` for `restore` and `save` if the two commands run with different values of these variables.
- Each `restore` starts with an empty state file. It removes the state of the previous restore. This happens before the CLI expands `{hash:}` templates.
- `restore` records the repository in the state file. If `save` finds a state from another repository, it prints a warning, removes the file, and ignores that state. The check does not use the workspace. `restore` and `save` can run in different directories of one repository.
- `save` removes the state file after it succeeds. A second `save` does not use the state of the first job.
- If `save` fails, it keeps the state file. A retry of only the `save` step then still uses the state of the `restore`.
- If `save` is skipped, it keeps the state file. This happens on Bitbucket after a failed step. The next `restore` removes the file.
- After a `restore`, `save` takes the key and the paths from the state file, not from its flags. If `--key` or `--path` differ from the state, `save` prints a warning that names both values. The state from restore wins.
- For the other settings that `restore` writes to the state file, a flag on the `save` command line wins. Examples are `--read-only`, `--metadata`, `--tags`, `--prefix` and `--job-summary`. `save` prints one warning that names each flag with a value that differs from the state. A setting that you do not give as a flag comes from the state. An environment variable is not a flag. The state wins over it. The flags do not change the state file. If `save` fails, it keeps the file, and a retry of `save` reads the state of `restore` again.
- If a winning flag changes the object key (`--prefix`, `--s3-key-pattern`, `--scoped-to-repository` or `--scoped-to-ref`), `save` ignores the exact hit of `restore`. That hit was for another object.
- Use one state file for each cache, and for each job that runs at the same time on one machine.
- If the file does not exist, `save` works as if no restore ran.
- If the file is not valid JSON, the CLI prints a warning and ignores it.

## The outputs file

The action sets step outputs. The CLI prints each output to the standard output as `name=value`. For example, `cache-hit=true`.

With `--outputs-file`, the CLI also appends each output to that file. The directory of the file must exist. If the CLI cannot write the file, the command fails with this error: `Cannot write the outputs file <path>: <reason>`.

`save` checks the outputs file before it uploads the cache. On Bitbucket, it also checks the file in `BITBUCKET_PIPELINES_VARIABLES_PATH`. If the CLI cannot write one of these files, `save` stops with exit code 1 and uploads nothing. The error ends with `Save did not upload the cache.`

A line has the form `name=value`.

```text
cache-hit=true
cache-matched-key=deps-abc123
```

A value with a newline uses the `name<<delimiter` form. The delimiter is `CLOUD_CACHE_EOF_` and 16 random hex characters.

```text
cache-metadata<<CLOUD_CACHE_EOF_0123456789abcdef
first line
second line
CLOUD_CACHE_EOF_0123456789abcdef
```

This is the same format as the `GITHUB_OUTPUT` file of GitHub Actions.

## Exit codes

| Code | Meaning                                                                          |
| ---- | -------------------------------------------------------------------------------- |
| 0    | Success. A cache miss is also success.                                           |
| 1    | A failure. For example, a required input is missing, `--fail-on-cache-miss=true` with a miss, or a failure with `--dual-cache-strict=true`. |
| 2    | A usage error. For example, an unknown command or flag, or `--dual-cache` without the GitHub Actions cache service. |

The CLI fails in the same cases in which the action fails the step. A storage error during restore or save is a warning. The exit code is 0.

## Example: a generic CI job

This example uses shell commands. It fits any CI system. Restore the cache before the build. Save the cache after the build.

1. Set the context variables and the credentials.
2. Run `cloud-cache restore` before the build.
3. Run the build.
4. Run `cloud-cache save` after the build.

```sh
export CLOUD_CACHE_REPOSITORY="my-org/my-project"
export CLOUD_CACHE_REF="$CI_BRANCH"
export CLOUD_CACHE_DEFAULT_BRANCH="main"
export CLOUD_CACHE_BUCKET="my-cache-bucket"
export CLOUD_CACHE_ENDPOINT="https://s3.example.com"
# CLOUD_CACHE_ACCESS_KEY and CLOUD_CACHE_SECRET_KEY come from the secret store of the CI system.

KEY="deps-$(sha256sum package-lock.json | cut -d' ' -f1)"

node cloud-cache.mjs restore --key "$KEY" --restore-keys deps- --path node_modules --outputs-file outputs.env

npm ci
npm test

node cloud-cache.mjs save --key "$KEY" --path node_modules
```

`save` takes the key and the paths from the state file of the `restore` before it. `save` skips the upload when `restore` found an exact hit. Use one state file for each cache, and for each job that runs at the same time on one machine.

To save the cache when the build fails, run `cloud-cache save` in a step that always runs. The syntax depends on the CI system.

## Other CI systems (generic mode, not tested)

The project supports and tests two CI systems: GitHub Actions and Bitbucket Pipelines.

The CLI also has a generic mode. It reads the context from the `CLOUD_CACHE_*` variables. See [Context variables](#context-variables). The generic mode works on any system that runs Node.js 24 and a shell. The project did not test the generic mode on GitLab CI, Jenkins, CircleCI or Buildkite. These samples are not tested. Check them in your own CI system before you rely on them.

Each sample does these steps:

1. Download `cloud-cache.mjs` and `SHA256SUMS`, and check the checksum.
2. Run `cloud-cache restore` before the build.
3. Run the build.
4. Run `cloud-cache save` after the build.

In each sample, replace `<version>` with the version of a release that has the `cloud-cache.mjs` asset. Each sample reads the access key and the secret key from the secret store of the CI system, in the variables `CLOUD_CACHE_ACCESS_KEY` and `CLOUD_CACHE_SECRET_KEY`. The Node.js 24 runtime, `tar` and `zstd` must be available on the runner. See [Requirements](#requirements).

### GitLab CI

Add the two secrets as masked CI/CD variables in the project settings. Use the names `CLOUD_CACHE_ACCESS_KEY` and `CLOUD_CACHE_SECRET_KEY`. GitLab gives them to the job as environment variables.

```yaml
# .gitlab-ci.yml
build:
  image: node:24
  variables:
    VERSION: "<version>"
    CLOUD_CACHE_REPOSITORY: $CI_PROJECT_PATH
    CLOUD_CACHE_REF: $CI_COMMIT_REF_NAME
    CLOUD_CACHE_DEFAULT_BRANCH: $CI_DEFAULT_BRANCH
    CLOUD_CACHE_BUCKET: my-cache-bucket
    CLOUD_CACHE_ENDPOINT: https://s3.example.com
  script:
    - BASE="https://github.com/xSAVIKx/cloud-cache-action/releases/download/v${VERSION}"
    - curl -fsSLO "${BASE}/cloud-cache.mjs"
    - curl -fsSLO "${BASE}/SHA256SUMS"
    - sha256sum -c SHA256SUMS
    - node cloud-cache.mjs restore --key "deps-{hash:package-lock.json}" --restore-keys deps- --path node_modules
    - npm ci
    - npm test
    - node cloud-cache.mjs save
```

### Jenkins

Add the keys as one "Username with password" credential. The sample uses the credential ID `cloud-cache-s3`. The username is the access key, and the password is the secret key. `BRANCH_NAME` is set in a multibranch pipeline. Node.js 24 must be on the agent.

```groovy
// Jenkinsfile
pipeline {
  agent any
  environment {
    VERSION = '<version>'
    CLOUD_CACHE_REPOSITORY = 'my-org/my-project'
    CLOUD_CACHE_REF = "${env.BRANCH_NAME}"
    CLOUD_CACHE_DEFAULT_BRANCH = 'main'
    CLOUD_CACHE_BUCKET = 'my-cache-bucket'
    CLOUD_CACHE_ENDPOINT = 'https://s3.example.com'
  }
  stages {
    stage('Build') {
      steps {
        withCredentials([usernamePassword(credentialsId: 'cloud-cache-s3',
                                          usernameVariable: 'CLOUD_CACHE_ACCESS_KEY',
                                          passwordVariable: 'CLOUD_CACHE_SECRET_KEY')]) {
          sh '''
            BASE="https://github.com/xSAVIKx/cloud-cache-action/releases/download/v${VERSION}"
            curl -fsSLO "${BASE}/cloud-cache.mjs"
            curl -fsSLO "${BASE}/SHA256SUMS"
            sha256sum -c SHA256SUMS
            node cloud-cache.mjs restore --key "deps-{hash:package-lock.json}" --restore-keys deps- --path node_modules
            npm ci
            npm test
            node cloud-cache.mjs save
          '''
        }
      }
    }
  }
}
```

### CircleCI

Add the two secrets as environment variables of the project, or of a context. Use the names `CLOUD_CACHE_ACCESS_KEY` and `CLOUD_CACHE_SECRET_KEY`. CircleCI does not expand variables in the `environment` key. The sample sets the context variables in a shell step instead.

```yaml
# .circleci/config.yml
version: 2.1
jobs:
  build:
    docker:
      - image: cimg/node:24.0
    steps:
      - checkout
      - run:
          name: Set the cache context
          command: |
            {
              echo 'export CLOUD_CACHE_REPOSITORY="$CIRCLE_PROJECT_USERNAME/$CIRCLE_PROJECT_REPONAME"'
              echo 'export CLOUD_CACHE_REF="$CIRCLE_BRANCH"'
              echo 'export CLOUD_CACHE_DEFAULT_BRANCH=main'
              echo 'export CLOUD_CACHE_BUCKET=my-cache-bucket'
              echo 'export CLOUD_CACHE_ENDPOINT=https://s3.example.com'
            } >> "$BASH_ENV"
      - run:
          name: Install cloud-cache
          command: |
            VERSION="<version>"
            BASE="https://github.com/xSAVIKx/cloud-cache-action/releases/download/v${VERSION}"
            curl -fsSLO "${BASE}/cloud-cache.mjs"
            curl -fsSLO "${BASE}/SHA256SUMS"
            sha256sum -c SHA256SUMS
      - run:
          name: Restore the cache
          command: node cloud-cache.mjs restore --key "deps-{hash:package-lock.json}" --restore-keys deps- --path node_modules
      - run: npm ci
      - run: npm test
      - run:
          name: Save the cache
          command: node cloud-cache.mjs save
workflows:
  main:
    jobs:
      - build:
          context: cloud-cache
```

### Buildkite

The sample reads the two secrets with `buildkite-agent secret get`. Store them as Buildkite secrets with the names `CLOUD_CACHE_ACCESS_KEY` and `CLOUD_CACHE_SECRET_KEY`. You can also set them in an agent environment hook. Node.js 24 must be on the agent. In `pipeline.yml`, `$$` stops Buildkite from replacing the variable when it uploads the pipeline.

```yaml
# .buildkite/pipeline.yml
steps:
  - label: "Build"
    env:
      VERSION: "<version>"
      CLOUD_CACHE_DEFAULT_BRANCH: main
      CLOUD_CACHE_BUCKET: my-cache-bucket
      CLOUD_CACHE_ENDPOINT: https://s3.example.com
    command: |
      export CLOUD_CACHE_REPOSITORY="$$BUILDKITE_ORGANIZATION_SLUG/$$BUILDKITE_PIPELINE_SLUG"
      export CLOUD_CACHE_REF="$$BUILDKITE_BRANCH"
      export CLOUD_CACHE_ACCESS_KEY="$$(buildkite-agent secret get CLOUD_CACHE_ACCESS_KEY)"
      export CLOUD_CACHE_SECRET_KEY="$$(buildkite-agent secret get CLOUD_CACHE_SECRET_KEY)"
      BASE="https://github.com/xSAVIKx/cloud-cache-action/releases/download/v$${VERSION}"
      curl -fsSLO "$${BASE}/cloud-cache.mjs"
      curl -fsSLO "$${BASE}/SHA256SUMS"
      sha256sum -c SHA256SUMS
      node cloud-cache.mjs restore --key "deps-{hash:package-lock.json}" --restore-keys deps- --path node_modules
      npm ci
      npm test
      node cloud-cache.mjs save
```

## Limits

- `--use-fallback` and `--dual-cache` need the GitHub Actions cache service. The runner gives this service only to JavaScript and container actions. Outside such an action, the service is not available. This is also true for a `run:` step in GitHub Actions.
  - The CLI reads the same variables as `@actions/cache` to find out if the service is available: `ACTIONS_CACHE_SERVICE_V2`, `ACTIONS_RESULTS_URL`, `ACTIONS_CACHE_URL` and `GITHUB_SERVER_URL`.
  - When the service is not available, `restore`, `save` and `inspect` stop with exit code 2 if one of these flags, or its `CLOUD_CACHE_*` env var, is `true`. The value `false` is accepted.
  - A `save` that the CLI skips after a failed Bitbucket step does not do this check.
  - CLI versions 1.11.0 and earlier accepted the flags. Each call to the service waited about 10 seconds and then failed with a warning.
- `--job-summary` has no effect on the generic platform. The CLI does not write a job summary there. On Bitbucket, the CLI prints a plain-text summary.
- The CLI reads the repository and the refs from the `CLOUD_CACHE_*` context variables. On Bitbucket, it reads the `BITBUCKET_*` variables. See [Bitbucket Pipelines](./bitbucket.md).
