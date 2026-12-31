import { getHost } from '../ci/host';
import { log, setWarningTitle } from '../ci/log';
import { Outputs, State } from '../constants';
import { NullStateProvider, type IStateProvider } from '../state';
import { isWriteAccessDeniedError } from '../storage/errors';
import { isValidEvent } from '../utils/inputUtils';
import { GitHubCacheUnavailableError, getCacheMode, isCacheWritable } from './cacheMode';
import { readCacheConfig, type CacheConfig } from './config';
import { emitMetrics, hostMetricsFields, type StepMetrics } from './metrics';
import { formatTimings } from './timings';
import { toError, type RejectedObject, type S3ObjectInfo } from './outcomes';
import { applyPreset, readPreset } from './presets';
import { buildS3Tier, saveToS3, type S3Tier, type SaveToS3Options } from './s3Tier';
import { writeSaveSummary } from './summary';

/** What got saved where, so the caller can build the job summary and its own return value. */
interface SaveResult {
  size?: number;
  sources: Array<'s3' | 'github'>;
  /** The S3 object this step wrote or found, for the metrics line. */
  objectKey?: string;
  /** The S3 upload alone, when one happened. */
  transferMs?: number;
  /** The archive write and hash of a file-mode S3 save. */
  archiveMs?: number;
  /** How the step ended, as the metrics line reports it. */
  outcome: Extract<StepMetrics['outcome'], 'saved' | 'exists' | 'skipped' | 'error'>;
  /** A tier error that was warned away rather than thrown, when nothing was saved. */
  error?: string;
  /** True when the S3 upload replaced an object that failed the integrity check. */
  replaced?: boolean;
  /** Why a tier did not save, for a `skipped` outcome, for example `no paths matched`. */
  skipReason?: string;
}

/**
 * Reads the object that the restore rejected in the integrity check. A value that does not parse
 * gives undefined, and the save then keeps any object at its key as usual.
 */
function readRejected(stateProvider: IStateProvider): RejectedObject | undefined {
  const value = stateProvider.getState(State.CacheS3RejectedKey);
  if (!value) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(value) as Partial<RejectedObject> | null;
    if (typeof parsed?.objectKey === 'string' && typeof parsed.etag === 'string') {
      return { objectKey: parsed.objectKey, etag: parsed.etag };
    }
  } catch {
    // Falls through.
  }
  log.debug(`Ignoring the unreadable ${State.CacheS3RejectedKey} state.`);
  return undefined;
}

/** The annotation title of each save warning, so a job with several cache steps shows which one warned. */
const WARNING_TITLE = 'Cloud cache save';

/**
 * Tier errors that the current save warned about, for the job summary. `saveImpl` empties it at
 * the start of each step.
 */
let stepErrors: string[] = [];

/** Logs a tier error as a warning with the save title, and keeps its text for the job summary. */
function warnTierError(message: string): void {
  log.warning(message, WARNING_TITLE);
  stepErrors.push(message);
}

const ACCESS_DENIED_HINT =
  'The credentials may not be allowed to write to the bucket. Set read-only: true to skip the save.';

/**
 * The S3 save error message, with a hint about read-only when S3 denied a write call. A 403 on a
 * read call, such as the HeadObject existence check, gets no hint: it means wrong credentials or
 * a policy without s3:ListBucket, and read-only would only hide that.
 */
function s3SaveError(error: Error): Error {
  if (!isWriteAccessDeniedError(error)) {
    return error;
  }
  const message = error.message.replace(/\.$/, '');
  return new Error(`${message}. ${ACCESS_DENIED_HINT}`, { cause: error });
}

function reportS3(info: S3ObjectInfo | undefined): void {
  if (!info) {
    return;
  }
  getHost().setOutput(Outputs.CacheS3Key, info.objectKey);
  getHost().setOutput(Outputs.CacheSize, String(info.size));
  if (info.etag) {
    getHost().setOutput(Outputs.CacheETag, info.etag);
  }
}

async function setUpS3(
  config: CacheConfig,
  stateProvider: IStateProvider
): Promise<S3Tier | undefined> {
  try {
    const tier = await buildS3Tier(config, process.env, {
      compression: stateProvider.getState(State.CacheCompression),
      uploads: true,
    });
    getHost().setOutput(Outputs.CacheStorageProvider, tier.storage.providerConfig.provider);
    return tier;
  } catch (err) {
    const otherTierMayServe = config.dualCache ? !config.dualCacheStrict : config.useFallback;
    if (!otherTierMayServe) {
      throw err;
    }
    warnTierError(`S3 client initialization failed during save: ${toError(err).message}`);
    return undefined;
  }
}

async function saveSingleTier(
  config: CacheConfig,
  s3: S3Tier | undefined,
  s3ExactHit: boolean,
  s3Options: SaveToS3Options
): Promise<SaveResult> {
  if (s3ExactHit) {
    log.info(`Cache hit occurred on the primary key ${config.primaryKey}, not saving cache.`);
    getHost().setOutput(Outputs.CacheSavedSources, 'none');
    return { sources: [], outcome: 'exists' };
  }

  // A tier error the step only warned about still makes the outcome an error, not a plain skip.
  let warnedError: string | undefined;
  let skipReason: string | undefined;
  if (s3) {
    const outcome = await saveToS3(s3, config.primaryKey, config.paths, s3Options);
    switch (outcome.kind) {
      case 'saved':
      case 'exists':
        reportS3(outcome.s3);
        getHost().setOutput(Outputs.CacheSavedSources, 's3');
        return {
          size: outcome.s3?.size,
          sources: ['s3'],
          objectKey: outcome.s3?.objectKey,
          transferMs: outcome.transferMs,
          archiveMs: outcome.archiveMs,
          outcome: outcome.kind,
          replaced: outcome.kind === 'saved' && outcome.replaced === true ? true : undefined,
        };
      case 'skipped':
        getHost().setOutput(Outputs.CacheSavedSources, 'none');
        return { sources: [], outcome: 'skipped', skipReason: outcome.reason };
      case 'error': {
        const error = s3SaveError(outcome.error);
        warnTierError(`Failed to save cache to S3: ${error.message}`);
        warnedError = error.message;
        break;
      }
      default: {
        const unreachable: never = outcome;
        throw new Error(`Unhandled save outcome: ${JSON.stringify(unreachable)}`);
      }
    }
  }

  if (config.useFallback) {
    log.info('Saving to GitHub Actions Cache instead (use-fallback).');
    // Load the GitHub tier only when a run uses it. S3-only runs skip its start-up cost.
    const { saveToGitHub } = await import('./githubTier');
    const outcome = await saveToGitHub(
      config.paths,
      config.primaryKey,
      config.uploadChunkSize,
      config.enableCrossOsArchive
    );
    switch (outcome.kind) {
      case 'saved':
        getHost().setOutput(Outputs.CacheSavedSources, 'github');
        return { sources: ['github'], outcome: 'saved' };
      case 'error':
        warnTierError(`Failed to save cache to GitHub Actions Cache: ${outcome.error.message}`);
        warnedError = outcome.error.message;
        break;
      case 'exists':
        break;
      case 'skipped':
        skipReason = outcome.reason;
        break;
      default: {
        const unreachable: never = outcome;
        throw new Error(`Unhandled save outcome: ${JSON.stringify(unreachable)}`);
      }
    }
  }
  getHost().setOutput(Outputs.CacheSavedSources, 'none');
  return warnedError
    ? { sources: [], outcome: 'error', error: warnedError }
    : { sources: [], outcome: 'skipped', skipReason };
}

async function saveBothTiers(
  config: CacheConfig,
  s3: S3Tier | undefined,
  s3ExactHit: boolean,
  githubExactHit: boolean,
  s3Options: SaveToS3Options
): Promise<SaveResult> {
  const present = new Set<'s3' | 'github'>();
  let size: number | undefined;
  let objectKey: string | undefined;
  let transferMs: number | undefined;
  let archiveMs: number | undefined;
  // Only an upload this step actually performed makes the outcome "saved"; tiers that already
  // held the key report "exists".
  let uploaded = false;
  let replaced = false;
  // A tier error the step only warned about still makes the outcome an error, not a plain skip.
  let warnedError: string | undefined;
  let skipReason: string | undefined;
  const tierFailed = (tier: string, error: Error): void => {
    if (config.dualCacheStrict) {
      throw new Error(`Saving to ${tier} failed: ${error.message}`, { cause: error });
    }
    warnTierError(`Dual-cache ${tier} save error: ${error.message}`);
    warnedError = error.message;
  };

  log.info(`Dual-cache save (strategy: ${config.dualCacheStrategy})`);
  const skipBoth = config.dualCacheStrategy === 'skip-on-hit' && (s3ExactHit || githubExactHit);
  if (skipBoth) {
    log.info(
      'An exact hit occurred on one tier and dual-cache-strategy is skip-on-hit; not saving.'
    );
  }

  if (s3ExactHit) {
    present.add('s3');
  } else if (!skipBoth && s3) {
    const outcome = await saveToS3(s3, config.primaryKey, config.paths, s3Options);
    switch (outcome.kind) {
      case 'saved':
      case 'exists':
        present.add('s3');
        reportS3(outcome.s3);
        size = outcome.s3?.size;
        objectKey = outcome.s3?.objectKey;
        transferMs = outcome.transferMs;
        archiveMs = outcome.archiveMs;
        uploaded ||= outcome.kind === 'saved';
        replaced = outcome.kind === 'saved' && outcome.replaced === true;
        break;
      case 'skipped':
        skipReason = outcome.reason;
        break;
      case 'error':
        tierFailed('S3', s3SaveError(outcome.error));
        break;
      default: {
        const unreachable: never = outcome;
        throw new Error(`Unhandled save outcome: ${JSON.stringify(unreachable)}`);
      }
    }
  }

  if (githubExactHit) {
    present.add('github');
  } else if (!skipBoth) {
    let alreadyThere = false;
    let githubTier: typeof import('./githubTier') | undefined;
    try {
      // Load the GitHub tier only when a run uses it. S3-only runs skip its start-up cost. A
      // failure to load the chunk is a GitHub tier failure, as is a failed existence check.
      githubTier = await import('./githubTier');
      alreadyThere = await githubTier.existsInGitHub(
        config.paths,
        config.primaryKey,
        config.enableCrossOsArchive
      );
    } catch (err) {
      tierFailed('GitHub Actions Cache', toError(err));
      if (err instanceof GitHubCacheUnavailableError) {
        // A save attempt would only give the same error a second time.
        githubTier = undefined;
      }
    }
    if (githubTier === undefined) {
      // The tier did not load or has no service, and tierFailed has warned. Nothing to save with.
    } else if (alreadyThere) {
      log.info(
        `GitHub Actions Cache already has key "${config.primaryKey}"; not uploading it again.`
      );
      present.add('github');
    } else {
      const outcome = await githubTier.saveToGitHub(
        config.paths,
        config.primaryKey,
        config.uploadChunkSize,
        config.enableCrossOsArchive
      );
      switch (outcome.kind) {
        case 'saved':
          present.add('github');
          uploaded = true;
          break;
        case 'error':
          tierFailed('GitHub Actions Cache', outcome.error);
          break;
        case 'exists':
          break;
        case 'skipped':
          skipReason ??= outcome.reason;
          break;
        default: {
          const unreachable: never = outcome;
          throw new Error(`Unhandled save outcome: ${JSON.stringify(unreachable)}`);
        }
      }
    }
  }

  const sources = (['s3', 'github'] as const).filter((source) => present.has(source));
  getHost().setOutput(Outputs.CacheSavedSources, sources.join(',') || 'none');
  log.info(`Dual-cache save complete. Cache present in: ${sources.join(', ') || 'none'}`);
  if (sources.length === 0) {
    return warnedError
      ? { sources: [], objectKey, transferMs, outcome: 'error', error: warnedError }
      : { sources: [], objectKey, transferMs, outcome: 'skipped', skipReason };
  }
  return {
    size,
    sources: [...sources],
    objectKey,
    transferMs,
    archiveMs,
    outcome: uploaded ? 'saved' : 'exists',
    replaced: replaced ? true : undefined,
  };
}

/** How a save step ended, for a caller that must know whether the save failed. */
export interface SaveStepResult {
  /**
   * True when the step reports the outcome `error`: a thrown error, or a tier error that the
   * step only warned about while no tier holds the cache. A skip or an existing cache is not
   * a failure.
   */
  failed: boolean;
  /** The size of the saved archive, as saveImpl returns it. */
  size?: number;
}

/** Runs the save step like saveImpl, and also tells the caller whether the save failed. */
export async function saveStep(stateProvider: IStateProvider): Promise<SaveStepResult> {
  let strict = false;
  const start = Date.now();
  let config: CacheConfig | undefined;
  let provider: string | undefined;
  let compression: 'zstd' | 'gzip' | undefined;
  let region: string | undefined;
  // One line per step: a throw after the save has already reported must not report twice.
  let reported = false;
  const report = (metrics: Omit<StepMetrics, 'timestamp' | 'durationMs'>): void => {
    if (reported) {
      return;
    }
    reported = true;
    const full = {
      ...metrics,
      ...hostMetricsFields(compression, region, 'save'),
      timestamp: new Date().toISOString(),
      durationMs: Date.now() - start,
    };
    const timings = formatTimings(full);
    if (timings) {
      log.info(timings);
    }
    emitMetrics(full, config?.metricsFile ?? '', getHost().context().workspace);
  };
  stepErrors = [];
  // One summary per step: a throw after the summary must not write a second one.
  let summarized = false;
  // Warnings from shared code (the config, the S3 tier) also get the title of this step.
  setWarningTitle(WARNING_TITLE);
  try {
    if (!isValidEvent()) {
      log.warning(
        `Event Validation Warning: The event type ${getHost().context().eventName} may not be tied to a branch or tag ref.`,
        WARNING_TITLE
      );
    }

    // In the post step the key and the paths come from state, so the preset does not hash again.
    config = await applyPreset(readCacheConfig(stateProvider), readPreset());
    strict = config.dualCache && config.dualCacheStrict;
    // Set up front and overwritten on success, so every path — an early skip or an error
    // handled as a warning included — leaves the timing and size outputs defined.
    getHost().setOutput(Outputs.CacheSaveDurationMs, '0');
    getHost().setOutput(Outputs.CacheTransferDurationMs, '0');
    getHost().setOutput(Outputs.CacheBytes, '0');
    /** Records a save that never reached the tiers, so the metrics file still gets its line. */
    const skip = (reason: string): void => {
      report({
        step: 'save',
        key: config?.primaryKey,
        savedTo: [],
        bytes: 0,
        outcome: 'skipped',
        extra: { reason },
      });
    };
    if (config.readOnly) {
      log.info('Read-only mode enabled. Skipping cache save.');
      skip('read-only');
      return { failed: false };
    }
    if (!config.primaryKey) {
      log.warning(
        'Key is not specified. Set key and path, or set preset. Skipping cache save.',
        WARNING_TITLE
      );
      skip('no key');
      return { failed: false };
    }
    if (config.paths.length === 0) {
      log.warning(
        'No paths specified to cache. Set path, or set preset. Skipping save.',
        WARNING_TITLE
      );
      skip('no paths');
      return { failed: false };
    }
    // @actions/cache skips the GitHub tier itself in these modes. Skip both tiers here, so the
    // S3 tier obeys the same mode and the step reports one skip. A skip never fails the step.
    const cacheMode = getCacheMode();
    if (!isCacheWritable(cacheMode)) {
      log.info(
        `Cache save skipped: ACTIONS_CACHE_MODE is '${cacheMode}', which does not permit writes.`
      );
      getHost().setOutput(Outputs.CacheSavedSources, 'none');
      getHost().setOutput(Outputs.CacheSaveDurationMs, String(Date.now() - start));
      skip(`ACTIONS_CACHE_MODE=${cacheMode}`);
      summarized = true;
      await writeSaveSummary({
        jobSummary: config.jobSummary,
        key: config.primaryKey,
        savedTo: [],
        durationMs: Date.now() - start,
        preset: config.preset,
        paths: config.paths,
        skipped: `ACTIONS_CACHE_MODE is ${cacheMode}`,
      });
      return { failed: false };
    }

    const s3ExactHit = stateProvider.getState(State.CacheS3ExactHit) === 'true';
    const githubExactHit = stateProvider.getState(State.CacheGithubExactHit) === 'true';
    // Set by the restore when the object of the primary key failed the integrity check.
    const rejected = readRejected(stateProvider);
    const s3Options: SaveToS3Options = { rejected };
    const s3 = await setUpS3(config, stateProvider);
    provider = s3?.storage.providerConfig.provider;
    compression = s3?.compression.method;
    region = s3?.storage.providerConfig.region;

    const result = config.dualCache
      ? await saveBothTiers(config, s3, s3ExactHit, githubExactHit, s3Options)
      : await saveSingleTier(config, s3, s3ExactHit, s3Options);
    if (stateProvider.getState(State.CacheS3RejectedKey) && result.sources.includes('s3')) {
      // S3 now holds a replacement or another object of the key. A second save with the same
      // state (a CLI state file) must not replace that object again.
      stateProvider.setState(State.CacheS3RejectedKey, '');
    }
    getHost().setOutput(Outputs.CacheSaveDurationMs, String(Date.now() - start));
    getHost().setOutput(Outputs.CacheTransferDurationMs, String(result.transferMs ?? 0));
    getHost().setOutput(Outputs.CacheBytes, String(result.size ?? 0));
    report({
      step: 'save',
      provider,
      key: config.primaryKey,
      objectKey: result.objectKey,
      savedTo: result.sources,
      bytes: result.size ?? 0,
      transferDurationMs: result.transferMs ?? 0,
      archiveDurationMs: result.archiveMs,
      streaming: config.streaming,
      outcome: result.outcome,
      extra:
        result.error || result.replaced
          ? {
              ...(result.error ? { error: result.error } : {}),
              ...(result.replaced ? { replaced: true } : {}),
            }
          : undefined,
    });
    summarized = true;
    await writeSaveSummary({
      jobSummary: config.jobSummary,
      key: config.primaryKey,
      savedTo: result.sources,
      size: result.size,
      durationMs: Date.now() - start,
      preset: config.preset,
      paths: config.paths,
      outcome: result.outcome,
      // An "exists" outcome after an exact restore hit means that no save was necessary.
      exactHit: s3ExactHit || (config.dualCache && githubExactHit),
      skipReason: result.skipReason,
      errors: stepErrors,
    });
    return {
      failed: result.outcome === 'error',
      size: config.dualCache ? undefined : result.size,
    };
  } catch (err) {
    const message = toError(err).message;
    report({
      step: 'save',
      provider,
      key: config?.primaryKey,
      savedTo: [],
      bytes: 0,
      outcome: 'error',
      extra: { error: message },
    });
    if (strict) {
      getHost().setFailed(message);
    } else {
      log.warning(`Save cache encountered error: ${message}`, WARNING_TITLE);
    }
    // A save that throws (a strict tier error, no bucket) still writes its row and the error.
    if (config !== undefined && !summarized) {
      await writeSaveSummary({
        jobSummary: config.jobSummary,
        key: config.primaryKey,
        savedTo: [],
        durationMs: Date.now() - start,
        preset: config.preset,
        paths: config.paths,
        outcome: 'error',
        errors: [...stepErrors, message],
      });
    }
    return { failed: true };
  } finally {
    setWarningTitle(undefined);
  }
}

/** Runs the save step. It returns the size of the saved archive for a single-tier save. */
export async function saveImpl(stateProvider: IStateProvider): Promise<number | void> {
  return (await saveStep(stateProvider)).size;
}

export async function runSave(earlyExit = true): Promise<void> {
  await saveImpl(getHost().state);
  if (earlyExit) {
    // An explicit exit code overrides process.exitCode, so keep the one core.setFailed set.
    process.exit(process.exitCode ?? 0);
  }
}

export async function runSaveOnly(earlyExit = true): Promise<void> {
  await saveImpl(new NullStateProvider());
  if (earlyExit) {
    // An explicit exit code overrides process.exitCode, so keep the one core.setFailed set.
    process.exit(process.exitCode ?? 0);
  }
}
