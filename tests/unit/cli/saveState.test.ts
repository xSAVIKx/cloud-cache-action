import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { State } from '../../../src/constants';
import type { CacheConfig } from '../../../src/core/config';
import type { SaveOutcome } from '../../../src/core/outcomes';
import type { S3Tier } from '../../../src/core/s3Tier';

// The real CLI and the real save run. Only the S3 calls and the tar check are mocked. A failed
// save resolves like the real one does, so these tests see what a user sees.
const buildS3Tier =
  jest.fn<(config: CacheConfig, env?: NodeJS.ProcessEnv, options?: object) => Promise<S3Tier>>();
const saveToS3 =
  jest.fn<
    (tier: S3Tier, key: string, paths: readonly string[], options?: object) => Promise<SaveOutcome>
  >();
// The restore side of the S3 tier is not used here. Its exports only have to exist.
jest.unstable_mockModule('../../../src/core/s3Tier', () => ({
  buildS3Tier,
  saveToS3,
  capUploadPartSize: jest.fn(),
  deleteRejectedObject: jest.fn(),
  findS3Match: jest.fn(),
  isTaggingUnsupported: jest.fn(),
  listCandidates: jest.fn(),
  restoreFromS3: jest.fn(),
  usableMemory: jest.fn(),
  windowMemory: jest.fn(),
}));
jest.unstable_mockModule('../../../src/cli/tarCheck', () => ({ checkTar: async () => {} }));

const { main } = await import('../../../src/cli/main');
const { setHost } = await import('../../../src/ci/host');

const dir = mkdtempSync(join(tmpdir(), 'save-state-'));
const stateFile = join(dir, 'state.json');
const tier = {
  storage: { providerConfig: { provider: 'seaweedfs', region: 'eu-west-1' } },
  compression: { method: 'gzip', archiveFilename: 'cache.tgz' },
} as unknown as S3Tier;
const saved: SaveOutcome = { kind: 'saved', s3: { objectKey: 'o/r/k', size: 1, etag: '"e"' } };
let stderr = '';
const savedEnv = { ...process.env };

/** Writes the state file that a restore of this job leaves. */
function writeRestoreState(extra: Record<string, string> = {}): void {
  writeFileSync(
    stateFile,
    JSON.stringify({
      [State.CliRepository]: 'o/r',
      [State.CachePrimaryKey]: 'k',
      [State.CachePaths]: '["data"]',
      ...extra,
    })
  );
}

beforeEach(() => {
  buildS3Tier.mockReset().mockResolvedValue(tier);
  saveToS3.mockReset().mockResolvedValue(saved);
  stderr = '';
  jest.spyOn(process.stdout, 'write').mockReturnValue(true);
  jest.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  process.env = {
    ...savedEnv,
    CLOUD_CACHE_REPOSITORY: 'o/r',
    CLOUD_CACHE_STATE_FILE: stateFile,
  };
  rmSync(stateFile, { force: true });
});
afterEach(() => {
  process.env = { ...savedEnv };
  process.exitCode = undefined;
  setHost(undefined);
  jest.restoreAllMocks();
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('cloud-cache save and the state file', () => {
  it('a successful save removes the state file', async () => {
    writeRestoreState();
    expect(await main(['save', '--key', 'k', '--path', 'data'])).toBe(0);
    expect(saveToS3).toHaveBeenCalledTimes(1);
    expect(existsSync(stateFile)).toBe(false);
  });

  it('a save that finds the cache already in S3 removes the state file', async () => {
    writeRestoreState({ [State.CacheS3ExactHit]: 'true' });
    expect(await main(['save', '--key', 'k', '--path', 'data'])).toBe(0);
    expect(saveToS3).not.toHaveBeenCalled();
    expect(existsSync(stateFile)).toBe(false);
  });

  it('a skipped save removes the state file', async () => {
    writeRestoreState();
    expect(await main(['save', '--key', 'k', '--path', 'data', '--read-only'])).toBe(0);
    expect(saveToS3).not.toHaveBeenCalled();
    expect(existsSync(stateFile)).toBe(false);
  });

  it('a save with an S3 error keeps the state file, and a retry then removes it', async () => {
    writeRestoreState();
    saveToS3.mockResolvedValueOnce({ kind: 'error', error: new Error('SlowDown') });
    expect(await main(['save', '--key', 'k', '--path', 'data'])).toBe(0);
    expect(stderr).toContain('Failed to save cache to S3: SlowDown');
    expect(existsSync(stateFile)).toBe(true);

    expect(await main(['save', '--key', 'k', '--path', 'data'])).toBe(0);
    expect(saveToS3).toHaveBeenCalledTimes(2);
    expect(existsSync(stateFile)).toBe(false);
  });

  it('a save that fails before the upload keeps the state file', async () => {
    writeRestoreState();
    buildS3Tier.mockRejectedValueOnce(new Error('no bucket'));
    expect(await main(['save', '--key', 'k', '--path', 'data'])).toBe(0);
    expect(stderr).toContain('Save cache encountered error: no bucket');
    expect(existsSync(stateFile)).toBe(true);
  });
});
