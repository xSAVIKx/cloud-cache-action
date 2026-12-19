import { jest } from '@jest/globals';
import type { S3Client } from '@aws-sdk/client-s3';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PassThrough, Readable, Transform } from 'node:stream';
import type { CompressionConfig } from '../../../src/archive/compression';
import type { ResolvedCachePaths } from '../../../src/archive/paths';
import type { ArchiveCommand, ArchivePlan, TarTool } from '../../../src/archive/tar';
import type { CacheConfig } from '../../../src/core/config';
import { compileKeyTemplate } from '../../../src/core/keyTemplate';
import { computeCacheVersion } from '../../../src/core/version';
import type { StorageContext } from '../../../src/storage/client';
import type { CacheObjectMetadata, ObjectStreamResult } from '../../../src/storage/operations';
import type { PartDownloadOptions } from '../../../src/storage/parallelDownload';
import { makeTempDir, removeDir, setEnv } from '../../support/tempTree';

const mockWarning = jest.fn<(message: string) => void>();
const mockCreateStorageContext = jest.fn<(options: { maxAttempts: number }) => StorageContext>();
const mockGetCompressionConfig = jest.fn<() => Promise<CompressionConfig>>();
const mockResolveCachePaths =
  jest.fn<(patterns: readonly string[], workspace?: string) => Promise<ResolvedCachePaths>>();
const mockCreateArchive =
  jest.fn<
    (
      archivePath: string,
      entries: readonly string[],
      compression: CompressionConfig,
      workspace: string,
      level?: number,
      windowLog?: number
    ) => Promise<{ sha256: string }>
  >();
const mockExtractArchive =
  jest.fn<
    (archivePath: string, compression: CompressionConfig, workspace: string) => Promise<void>
  >();
const mockGetArchiveSize = jest.fn<(archivePath: string) => number>();
const mockCheckObjectExists =
  jest.fn<(client: S3Client, bucket: string, key: string) => Promise<CacheObjectMetadata | null>>();
const mockFindNewestObject =
  jest.fn<
    (
      client: S3Client,
      bucket: string,
      prefix: string,
      accept: (key: string) => boolean
    ) => Promise<CacheObjectMetadata | undefined>
  >();
const mockListObjects =
  jest.fn<(client: S3Client, bucket: string, prefix: string) => Promise<CacheObjectMetadata[]>>();
const mockDownloadFile =
  jest.fn<
    (
      client: S3Client,
      bucket: string,
      key: string,
      destination: string,
      options?: { hash?: boolean }
    ) => Promise<{ metadata?: Record<string, string>; tagCount?: number; sha256?: string }>
  >();
const mockUploadFile =
  jest.fn<
    (
      client: S3Client,
      bucket: string,
      key: string,
      source: string,
      chunkSize?: number,
      options?: { metadata?: Record<string, string>; ifNoneMatch?: string; tagging?: string }
    ) => Promise<{ size: number; etag?: string }>
  >();
const mockSha256File = jest.fn<(filePath: string) => Promise<string>>();
const mockDeleteObject =
  jest.fn<(client: S3Client, bucket: string, key: string, ifMatch?: string) => Promise<void>>();
const mockReplaceObjectMetadata =
  jest.fn<
    (
      client: S3Client,
      bucket: string,
      key: string,
      metadata: Record<string, string>,
      guard?: { ifMatch?: string; versionId?: string }
    ) => Promise<{ etag?: string }>
  >();
const mockPutObjectTags =
  jest.fn<
    (
      client: S3Client,
      bucket: string,
      key: string,
      tags: { Key: string; Value: string }[]
    ) => Promise<void>
  >();
const mockGetObjectTags =
  jest.fn<(client: S3Client, bucket: string, key: string) => Promise<Record<string, string>>>();
const realSha256Tap = () => {
  const hash = crypto.createHash('sha256');
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  return { stream, digest: () => hash.digest('hex') };
};
const mockCreateSha256Tap = jest.fn(realSha256Tap);
const realByteCounter = () => {
  let total = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      callback(null, chunk);
    },
  });
  return { stream, count: () => total };
};
const mockCreateByteCounter = jest.fn(realByteCounter);

const mockInfo = jest.fn<(message: string) => void>();
const mockDebug = jest.fn<(message: string) => void>();

// Streaming (Task 8) mocks.
const mockFindTar = jest.fn<() => Promise<TarTool>>();
const mockUsesSeparateZstd =
  jest.fn<(plan: Pick<ArchivePlan, 'tar' | 'platform' | 'compression'>) => boolean>();
const mockBuildCreateCommands = jest.fn<(plan: Record<string, unknown>) => ArchiveCommand[]>();
const mockBuildExtractCommands = jest.fn<(plan: Record<string, unknown>) => ArchiveCommand[]>();
const mockFormatManifest = jest.fn<(entries: readonly string[]) => string>();

interface FakeChild {
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: PassThrough;
  kill: (signal?: string) => void;
  exitCode: number | null;
  signalCode: string | null;
}
const makeFakeChild = (): FakeChild => ({
  stdout: new PassThrough(),
  stderr: new PassThrough(),
  stdin: new PassThrough(),
  kill: jest.fn(),
  exitCode: null,
  signalCode: null,
});
const mockSpawnArchiveCommand = jest.fn<(command: ArchiveCommand, stdio: unknown) => FakeChild>();
const mockWaitForExit = jest.fn<(child: FakeChild) => Promise<number>>();
const mockKillIfRunning = jest.fn<(child: FakeChild) => void>();
const mockWaitForExitAfterKill =
  jest.fn<(child: FakeChild, settle: Promise<unknown>) => Promise<void>>();
const mockCaptureStderrTail =
  jest.fn<(stream: unknown, maxLines?: number) => { lines(): string[] }>();

const mockGetObjectStream =
  jest.fn<(client: S3Client, bucket: string, key: string) => Promise<ObjectStreamResult>>();
interface FakeUpload {
  done: () => Promise<{ ETag?: string; VersionId?: string }>;
  abort: () => Promise<unknown>;
}
const mockCreateStreamUpload =
  jest.fn<
    (
      client: S3Client,
      bucket: string,
      key: string,
      body: Readable,
      chunkSize?: number,
      options?: { ifNoneMatch?: string; tagging?: string; metadata?: Record<string, string> }
    ) => FakeUpload
  >();

jest.unstable_mockModule('@actions/core', () => ({
  debug: mockDebug,
  info: mockInfo,
  warning: mockWarning,
}));
jest.unstable_mockModule('../../../src/storage/client', () => ({
  createStorageContext: mockCreateStorageContext,
}));
jest.unstable_mockModule('../../../src/archive/compression', () => ({
  getCompressionConfig: mockGetCompressionConfig,
}));
jest.unstable_mockModule('../../../src/archive/paths', () => ({
  resolveCachePaths: mockResolveCachePaths,
  getWorkspace: (env: NodeJS.ProcessEnv = process.env) => env.GITHUB_WORKSPACE || '/ws',
}));
jest.unstable_mockModule('../../../src/archive/tar', () => ({
  createArchive: mockCreateArchive,
  extractArchive: mockExtractArchive,
  getArchiveSize: mockGetArchiveSize,
  findTar: mockFindTar,
  usesSeparateZstd: mockUsesSeparateZstd,
  buildCreateCommands: mockBuildCreateCommands,
  buildExtractCommands: mockBuildExtractCommands,
  formatManifest: mockFormatManifest,
}));
jest.unstable_mockModule('../../../src/archive/stream', () => ({
  spawnArchiveCommand: mockSpawnArchiveCommand,
  waitForExit: mockWaitForExit,
  killIfRunning: mockKillIfRunning,
  waitForExitAfterKill: mockWaitForExitAfterKill,
  captureStderrTail: mockCaptureStderrTail,
  createByteCounter: () => mockCreateByteCounter(),
}));
jest.unstable_mockModule('../../../src/storage/operations', () => ({
  checkObjectExists: mockCheckObjectExists,
  findNewestObject: mockFindNewestObject,
  listObjects: mockListObjects,
  downloadFile: mockDownloadFile,
  uploadFile: mockUploadFile,
  getObjectStream: mockGetObjectStream,
  createStreamUpload: mockCreateStreamUpload,
  replaceObjectMetadata: mockReplaceObjectMetadata,
  putObjectTags: mockPutObjectTags,
  getObjectTags: mockGetObjectTags,
  deleteObject: mockDeleteObject,
}));
const mockDownloadFileInParts =
  jest.fn<
    (
      client: S3Client,
      bucket: string,
      key: string,
      destination: string,
      options: PartDownloadOptions,
      fileOptions?: { hash?: boolean }
    ) => Promise<{ metadata?: Record<string, string>; parts: number; sha256?: string }>
  >();
const mockOpenObjectPartsStream =
  jest.fn<
    (
      client: S3Client,
      bucket: string,
      key: string,
      options: PartDownloadOptions
    ) => Promise<{ body: Readable; metadata?: Record<string, string>; parts: number }>
  >();
const realParallelDownload = await import('../../../src/storage/parallelDownload');
jest.unstable_mockModule('../../../src/storage/parallelDownload', () => ({
  ...realParallelDownload,
  downloadFileInParts: mockDownloadFileInParts,
  openObjectPartsStream: mockOpenObjectPartsStream,
}));
const { RangeNotSupportedError } = realParallelDownload;

jest.unstable_mockModule('../../../src/archive/checksum', () => ({
  sha256File: mockSha256File,
  createSha256Tap: () => mockCreateSha256Tap(),
}));

const {
  buildS3Tier,
  capUploadPartSize,
  deleteRejectedObject,
  findS3Match,
  listCandidates,
  restoreFromS3,
  saveToS3,
  usableMemory,
  windowMemory,
} = await import('../../../src/core/s3Tier');
const { buildExplainReport } = await import('../../../src/core/explain');
type S3Tier = Awaited<ReturnType<typeof buildS3Tier>>;

const FEATURE = 'refs/heads/feature';
const MAIN = 'refs/heads/main';
const PATTERN = '${GITHUB_REPOSITORY}/${prefix}${ref}/${key}/${version}/${archive_filename}';
const zstd: CompressionConfig = { method: 'zstd', archiveFilename: 'cache.tar.zst' };
const gzip: CompressionConfig = { method: 'gzip', archiveFilename: 'cache.tar.gz' };
const VERSION = computeCacheVersion(['~/.npm'], 'zstd', false);
const storage = {
  client: {} as S3Client,
  bucket: 'bucket',
  providerConfig: { provider: 'seaweedfs', region: 'us-east-1', forcePathStyle: true },
} as StorageContext;
const templateFor = (scopedToRef: boolean) =>
  compileKeyTemplate({
    pattern: PATTERN,
    repository: 'octo/app',
    prefix: '',
    scopedToRepository: true,
    scopedToRef,
    version: VERSION,
    archiveFilename: 'cache.tar.zst',
    env: {},
  });
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
/** The info lines about a zstd window fallback. */
const windowLines = () =>
  mockInfo.mock.calls.filter(([line]) => String(line).includes('zstd --long=27'));
const tier = (overrides: Partial<S3Tier> = {}): S3Tier => ({
  storage,
  template: templateFor(true),
  restoreRefs: [FEATURE, MAIN],
  saveRef: FEATURE,
  compression: zstd,
  workspace: '/ws',
  streamRetries: 0,
  streaming: false,
  download: { concurrency: 8, partSize: 8 * 1024 * 1024 },
  upload: { concurrency: 8, partSize: 64 * 1024 * 1024 },
  metadata: {},
  tags: [],
  // A fixed budget, so that the auto tuning tests do not depend on the memory of the host.
  memory: () => 16 * 1024 * 1024 * 1024,
  windowMemory: () => 16 * 1024 * 1024 * 1024,
  ...overrides,
});

// A tiny in-memory bucket behind the mocked HEAD and paginated-list operations.
const objects = new Map<string, { size: number; lastModified: Date; etag: string }>();
const put = (ref: string, key: string, minute: number, version = VERSION): string => {
  const objectKey = `octo/app/${encodeURIComponent(ref)}/${key}/${version}/cache.tar.zst`;
  objects.set(objectKey, {
    size: 100 + minute,
    lastModified: new Date(Date.UTC(2026, 8, 13, 10, minute)),
    etag: `"${key}"`,
  });
  return objectKey;
};

beforeEach(() => {
  objects.clear();
  jest.clearAllMocks();
  delete storage.conditionalWriteUnsupported;
  delete storage.objectTaggingUnsupported;
  mockCheckObjectExists.mockImplementation(async (_client, _bucket, key) => {
    const found = objects.get(key);
    return found ? { key, ...found } : null;
  });
  mockFindNewestObject.mockImplementation(async (_client, _bucket, prefix, accept) => {
    let newest: CacheObjectMetadata | undefined;
    for (const [key, found] of [...objects.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (
        key.startsWith(prefix) &&
        accept(key) &&
        (!newest || found.lastModified > (newest.lastModified as Date))
      ) {
        newest = { key, size: found.size, lastModified: found.lastModified, etag: found.etag };
      }
    }
    return newest;
  });
  mockListObjects.mockImplementation(async (_client, _bucket, prefix) =>
    [...objects.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, found]) => ({
        key,
        size: found.size,
        lastModified: found.lastModified,
        etag: found.etag,
      }))
  );
  mockDownloadFile.mockResolvedValue({});
  mockDownloadFileInParts.mockResolvedValue({ parts: 3 });
  mockExtractArchive.mockResolvedValue();
  mockCreateArchive.mockResolvedValue({ sha256: 'archive-sha256' });
  mockGetArchiveSize.mockReturnValue(2048);
  mockUploadFile.mockResolvedValue({ size: 2048, etag: '"new"' });
  mockResolveCachePaths.mockResolvedValue({ entries: ['node_modules'], skipped: [] });
  mockSha256File.mockResolvedValue('archive-sha256');
  mockReplaceObjectMetadata.mockResolvedValue({});
  mockPutObjectTags.mockResolvedValue(undefined);
  mockGetObjectTags.mockResolvedValue({});
  mockCreateSha256Tap.mockImplementation(realSha256Tap);
  mockCreateByteCounter.mockImplementation(realByteCounter);

  // Streaming (Task 8) defaults: GNU tar on Linux, a single-command plan, no fallback.
  mockFindTar.mockResolvedValue({ path: '/usr/bin/tar', flavor: 'gnu' });
  mockUsesSeparateZstd.mockReturnValue(false);
  mockBuildCreateCommands.mockImplementation((plan) => [
    { tool: (plan.tar as TarTool).path, args: ['-cf', plan.archivePath as string] },
  ]);
  mockBuildExtractCommands.mockImplementation((plan) => [
    { tool: (plan.tar as TarTool).path, args: ['-xf', plan.archivePath as string] },
  ]);
  mockFormatManifest.mockImplementation((entries) => `${entries.join('\n')}\n`);
  mockCaptureStderrTail.mockReturnValue({ lines: () => [] });
  mockKillIfRunning.mockImplementation(() => undefined);
  // Delegates to killIfRunning so existing assertions on it still see the call, and awaits the
  // given `settle` promise (swallowing its outcome) so tests see the same "kill, then wait for
  // it to actually settle" ordering production code relies on, without a real 5s timeout race.
  mockWaitForExitAfterKill.mockImplementation(async (child, settle) => {
    mockKillIfRunning(child);
    await settle.then(
      () => undefined,
      () => undefined
    );
  });
  mockCreateStreamUpload.mockImplementation(() => ({
    done: jest.fn(async () => ({ ETag: '"streamed"' })),
    abort: jest.fn(async () => undefined),
  }));
});

describe('findS3Match', () => {
  it('prefers the exact key on the current ref over newer prefix matches', async () => {
    const exact = put(FEATURE, 'k', 1);
    put(FEATURE, 'k-newer', 9);
    await expect(findS3Match(tier(), 'k', ['k-'])).resolves.toEqual({
      matchedKey: 'k',
      exact: true,
      objectKey: exact,
      size: 101,
      etag: '"k"',
      ref: FEATURE,
    });
  });

  it('tries the primary key as a prefix before any restore key', async () => {
    put(FEATURE, 'k-2', 1);
    put(FEATURE, 'npm-x', 9);
    await expect(findS3Match(tier(), 'k', ['npm-'])).resolves.toMatchObject({
      matchedKey: 'k-2',
      exact: false,
    });
  });

  it('tries restore keys in input order', async () => {
    put(FEATURE, 'b-1', 9);
    put(FEATURE, 'a-1', 1);
    await expect(findS3Match(tier(), 'k', ['a-', 'b-'])).resolves.toMatchObject({
      matchedKey: 'a-1',
    });
  });

  it('takes the newest object for a prefix', async () => {
    put(FEATURE, 'npm-1', 1);
    put(FEATURE, 'npm-2', 5);
    await expect(findS3Match(tier(), 'k', ['npm-'])).resolves.toMatchObject({
      matchedKey: 'npm-2',
    });
  });

  it('searches the whole current ref before the default branch', async () => {
    put(MAIN, 'k', 9);
    put(FEATURE, 'npm-old', 1);
    await expect(findS3Match(tier(), 'k', ['npm-'])).resolves.toMatchObject({
      matchedKey: 'npm-old',
      ref: FEATURE,
    });
  });

  it("falls back to the default branch's cache", async () => {
    put(MAIN, 'k', 1);
    await expect(findS3Match(tier(), 'k', [])).resolves.toMatchObject({
      matchedKey: 'k',
      exact: true,
      ref: MAIN,
    });
  });

  it("never lets the default branch restore a feature branch's cache", async () => {
    put(FEATURE, 'k', 1);
    await expect(
      findS3Match(tier({ restoreRefs: [MAIN], saveRef: MAIN }), 'k', ['k'])
    ).resolves.toBeUndefined();
  });

  it('ignores objects saved with another version', async () => {
    put(FEATURE, 'k', 1, 'ffffffffffffffff');
    await expect(findS3Match(tier(), 'k', ['k'])).resolves.toBeUndefined();
  });

  it('matches keys that contain slashes by prefix', async () => {
    put(FEATURE, 'Linux/node-20/abc', 1);
    await expect(
      findS3Match(tier(), 'Linux/node-20/xyz', ['Linux/node-20/'])
    ).resolves.toMatchObject({
      matchedKey: 'Linux/node-20/abc',
    });
  });

  it('ignores refs when caches are not scoped to a ref', async () => {
    objects.set(`octo/app/k/${VERSION}/cache.tar.zst`, {
      size: 7,
      lastModified: new Date(),
      etag: '"unscoped"',
    });
    const unscoped = tier({ template: templateFor(false), restoreRefs: [''], saveRef: '' });
    await expect(findS3Match(unscoped, 'k', [])).resolves.toMatchObject({
      matchedKey: 'k',
      exact: true,
      ref: '',
    });
  });

  it("sends one ref's prefix listings together instead of one after another", async () => {
    put(MAIN, 'k-old', 1);
    let inFlight = 0;
    let peak = 0;
    const realFindNewest = mockFindNewestObject.getMockImplementation();
    mockFindNewestObject.mockImplementation(async (...args) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return realFindNewest ? realFindNewest(...args) : undefined;
    });
    await findS3Match(tier(), 'k', ['k-']);
    expect(peak).toBeGreaterThan(1);
  });

  it('does not list at all when the exact key hits', async () => {
    put(FEATURE, 'k', 1);
    await findS3Match(tier(), 'k', ['k-']);
    expect(mockFindNewestObject).not.toHaveBeenCalled();
  });

  it('keeps a prefix match on the current ref ahead of an exact match on the base ref', async () => {
    const onFeature = put(FEATURE, 'k-partial', 1);
    put(MAIN, 'k', 5);
    const match = await findS3Match(tier(), 'k', ['k-']);
    expect(match?.objectKey).toBe(onFeature);
    expect(match?.ref).toBe(FEATURE);
  });
});

describe('restoreFromS3', () => {
  it('reports a lookup-only hit without downloading', async () => {
    const objectKey = put(FEATURE, 'k', 1);
    await expect(restoreFromS3(tier(), 'k', [], true)).resolves.toEqual({
      kind: 'hit',
      matchedKey: 'k',
      exact: true,
      s3: { objectKey, size: 101, etag: '"k"' },
      lookupMs: expect.any(Number) as unknown as number,
    });
    expect(mockDownloadFile).not.toHaveBeenCalled();
  });

  it('reports no transferMs on a lookup-only hit, since nothing was transferred', async () => {
    put(FEATURE, 'k', 1);
    const outcome = await restoreFromS3(tier(), 'k', [], true);
    expect(outcome.kind === 'hit' && outcome.transferMs).toBeUndefined();
  });

  it('measures the download alone as transferMs, not the extraction that follows it', async () => {
    put(FEATURE, 'k', 1);
    // A clock that only the mocked download advances: a measurement taken after extractArchive
    // would read 5250, so this pins the timer to the download itself.
    let now = 1_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockDownloadFile.mockImplementation(async () => {
      now += 250;
      return {};
    });
    mockExtractArchive.mockImplementation(async () => {
      now += 5_000;
    });
    try {
      const outcome = await restoreFromS3(tier(), 'k', [], false);
      expect(outcome).toMatchObject({ kind: 'hit', matchedKey: 'k', transferMs: 250 });
    } finally {
      nowSpy.mockRestore();
    }
    expect(mockExtractArchive).toHaveBeenCalled();
  });

  it('measures the lookup and the extraction apart from the download', async () => {
    put(FEATURE, 'k', 1);
    // A clock that only the mocked phases advance, each by a different amount.
    let now = 1_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockDownloadFile.mockImplementation(async () => {
      now += 250;
      return {};
    });
    mockExtractArchive.mockImplementation(async () => {
      now += 5_000;
    });
    try {
      const outcome = await restoreFromS3(tier(), 'k', [], false);
      expect(outcome).toMatchObject({
        kind: 'hit',
        lookupMs: 0,
        transferMs: 250,
        extractMs: 5_000,
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not log its own info line on a lookup-only hit, since restoreImpl already reports it', async () => {
    put(FEATURE, 'k', 1);
    await restoreFromS3(tier(), 'k', [], true);
    expect(mockInfo).not.toHaveBeenCalled();
  });

  it('logs an info line on a real restore', async () => {
    put(FEATURE, 'k', 1);
    await restoreFromS3(tier(), 'k', [], false);
    expect(mockInfo).toHaveBeenCalledWith(expect.stringContaining('S3 cache hit'));
  });

  it('downloads to a temporary directory, extracts into the workspace and cleans up', async () => {
    const objectKey = put(FEATURE, 'k', 1);
    await expect(restoreFromS3(tier(), 'k', [], false)).resolves.toMatchObject({
      kind: 'hit',
      matchedKey: 'k',
    });
    const [, bucket, key, target] = mockDownloadFile.mock.calls[0];
    expect([bucket, key, path.basename(target)]).toEqual(['bucket', objectKey, 'cache.tar.zst']);
    expect(mockExtractArchive).toHaveBeenCalledWith(target, zstd, '/ws');
    expect(fs.existsSync(path.dirname(target))).toBe(false);
  });

  it('returns an error when the temporary directory cannot be created', async () => {
    put(FEATURE, 'k', 1);
    const root = makeTempDir('restore-missing-tmp');
    const restoreEnv = setEnv({ RUNNER_TEMP: path.join(root, 'missing') });
    try {
      const outcome = await restoreFromS3(tier(), 'k', [], false);
      expect(outcome.kind === 'error' && outcome.error.message).toContain('ENOENT');
      expect(mockDownloadFile).not.toHaveBeenCalled();
    } finally {
      restoreEnv();
      removeDir(root);
    }
  });

  it('downloads under RUNNER_TEMP on GitHub when it is set', async () => {
    put(FEATURE, 'k', 1);
    const root = makeTempDir('restore-runner-temp');
    const restoreEnv = setEnv({ RUNNER_TEMP: root });
    try {
      await restoreFromS3(tier(), 'k', [], false);
      const target = mockDownloadFile.mock.calls[0][3];
      expect(path.dirname(path.dirname(target))).toBe(root);
    } finally {
      restoreEnv();
      removeDir(root);
    }
  });

  it('returns a download failure as an error without extracting', async () => {
    put(FEATURE, 'k', 1);
    mockDownloadFile.mockRejectedValue(new Error('connection reset by peer'));
    const outcome = await restoreFromS3(tier(), 'k', [], false);
    expect(outcome.kind === 'error' && outcome.error.message).toBe('connection reset by peer');
    expect(mockExtractArchive).not.toHaveBeenCalled();
    expect(fs.existsSync(path.dirname(mockDownloadFile.mock.calls[0][3]))).toBe(false);
  });

  it('does not repeat a download the SDK already retried', async () => {
    put(FEATURE, 'k', 1);
    mockDownloadFile.mockRejectedValue(
      Object.assign(new Error('Service Unavailable'), {
        $metadata: { httpStatusCode: 503, attempts: 4 },
      })
    );
    const outcome = await restoreFromS3(tier({ streamRetries: 3 }), 'k', [], false);
    expect(outcome.kind === 'error' && outcome.error.message).toBe('Service Unavailable');
    expect(mockDownloadFile).toHaveBeenCalledTimes(1);
  });

  it('returns a listing failure as an error', async () => {
    mockFindNewestObject.mockRejectedValue(
      Object.assign(new Error('Access Denied'), { name: 'AccessDenied' })
    );
    await expect(restoreFromS3(tier(), 'k', ['k-'], false)).resolves.toMatchObject({
      kind: 'error',
    });
  });

  it('reports a miss', async () => {
    await expect(restoreFromS3(tier(), 'k', ['k-'], false)).resolves.toEqual({ kind: 'miss' });
  });

  describe('integrity check', () => {
    it('extracts when the downloaded archive matches the sha256 in the object metadata', async () => {
      put(FEATURE, 'k', 1);
      mockDownloadFile.mockResolvedValue({ metadata: { 'cloud-cache-sha256': 'good-hash' } });
      mockSha256File.mockResolvedValue('good-hash');
      const outcome = await restoreFromS3(tier(), 'k', [], false);
      expect(outcome.kind).toBe('hit');
      expect(mockExtractArchive).toHaveBeenCalled();
    });

    it('returns an integrity error without extracting on a sha256 mismatch', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      mockDownloadFile.mockResolvedValue({ metadata: { 'cloud-cache-sha256': 'expected-hash' } });
      mockSha256File.mockResolvedValue('actual-hash');
      const outcome = await restoreFromS3(tier(), 'k', [], false);
      expect(outcome).toEqual({
        kind: 'error',
        error: new Error(
          `Integrity check failed for s3://bucket/${objectKey}: expected sha256 expected-hash, got actual-hash`
        ),
        rejected: { objectKey, etag: '"k"' },
      });
      expect(mockExtractArchive).not.toHaveBeenCalled();
    });

    it('names no object to replace when a restore-key match fails the check', async () => {
      // The object belongs to another key. This job saves only its primary key, so it never
      // replaces that object.
      put(FEATURE, 'k-old', 1);
      mockDownloadFile.mockResolvedValue({ metadata: { 'cloud-cache-sha256': 'expected-hash' } });
      mockSha256File.mockResolvedValue('actual-hash');
      const outcome = await restoreFromS3(tier(), 'k-new', ['k-'], false);
      expect(outcome.kind === 'error' && outcome.error.message).toContain('Integrity check failed');
      expect(outcome).not.toHaveProperty('rejected');
    });

    it('names no object to replace when the lookup gave no ETag to pin it', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      mockCheckObjectExists.mockResolvedValueOnce({ key: objectKey, size: 101 });
      mockDownloadFile.mockResolvedValue({ metadata: { 'cloud-cache-sha256': 'expected-hash' } });
      mockSha256File.mockResolvedValue('actual-hash');
      const outcome = await restoreFromS3(tier(), 'k', [], false);
      expect(outcome.kind).toBe('error');
      expect(outcome).not.toHaveProperty('rejected');
    });

    it('names no object to replace for an error that is not an integrity failure', async () => {
      put(FEATURE, 'k', 1);
      mockDownloadFile.mockRejectedValue(new Error('socket hang up'));
      const outcome = await restoreFromS3(tier(), 'k', [], false);
      expect(outcome).toEqual({ kind: 'error', error: new Error('socket hang up') });
    });

    it('skips verification and logs a debug line when the object carries no checksum metadata', async () => {
      put(FEATURE, 'k', 1);
      mockDownloadFile.mockResolvedValue({});
      const outcome = await restoreFromS3(tier(), 'k', [], false);
      expect(outcome.kind).toBe('hit');
      expect(mockSha256File).not.toHaveBeenCalled();
      expect(mockExtractArchive).toHaveBeenCalled();
      expect(mockDebug).toHaveBeenCalledWith(expect.stringContaining('sha256'));
    });

    it('verifies against the checksum tag when the object carries no metadata', async () => {
      put(FEATURE, 'k', 1);
      mockDownloadFile.mockResolvedValue({ tagCount: 1 });
      mockGetObjectTags.mockResolvedValue({ 'cloud-cache-sha256': 'good-hash' });
      mockSha256File.mockResolvedValue('good-hash');
      await expect(restoreFromS3(tier(), 'k', [], false)).resolves.toMatchObject({ kind: 'hit' });
      expect(mockExtractArchive).toHaveBeenCalled();
    });

    it('verifies against the checksum tag when the server does not report the tag count', async () => {
      // Regression test: some providers (RustFS observed) never set TagCount on GetObject, even
      // when the object has tags. `tagCount: undefined` must not be treated like `0`.
      put(FEATURE, 'k', 1);
      mockDownloadFile.mockResolvedValue({ tagCount: undefined });
      mockGetObjectTags.mockResolvedValue({ 'cloud-cache-sha256': 'good-hash' });
      mockSha256File.mockResolvedValue('good-hash');
      await expect(restoreFromS3(tier(), 'k', [], false)).resolves.toMatchObject({ kind: 'hit' });
      expect(mockGetObjectTags).toHaveBeenCalled();
      expect(mockExtractArchive).toHaveBeenCalled();
    });

    it('rejects a mismatch found through the checksum tag', async () => {
      put(FEATURE, 'k', 1);
      mockDownloadFile.mockResolvedValue({ tagCount: 1 });
      mockGetObjectTags.mockResolvedValue({ 'cloud-cache-sha256': 'expected-hash' });
      mockSha256File.mockResolvedValue('actual-hash');
      const outcome = await restoreFromS3(tier(), 'k', [], false);
      expect(outcome.kind === 'error' && outcome.error.message).toContain('Integrity check failed');
      expect(mockExtractArchive).not.toHaveBeenCalled();
    });

    it('prefers metadata over tags, and asks for no tags when metadata carries the checksum', async () => {
      put(FEATURE, 'k', 1);
      mockDownloadFile.mockResolvedValue({
        metadata: { 'cloud-cache-sha256': 'good-hash' },
        tagCount: 1,
      });
      mockSha256File.mockResolvedValue('good-hash');
      await restoreFromS3(tier(), 'k', [], false);
      expect(mockGetObjectTags).not.toHaveBeenCalled();
    });

    it('skips verification, with a warning, when the tag read fails', async () => {
      // The usual cause is an IAM policy without `s3:GetObjectTagging`. The restore must still
      // succeed, but the user has to be told the integrity check did not run.
      put(FEATURE, 'k', 1);
      mockDownloadFile.mockResolvedValue({ tagCount: 1 });
      mockGetObjectTags.mockRejectedValue(
        Object.assign(new Error('Access Denied'), { name: 'AccessDenied' })
      );
      const outcome = await restoreFromS3(tier(), 'k', [], false);
      expect(outcome.kind).toBe('hit');
      expect(mockSha256File).not.toHaveBeenCalled();
      expect(mockExtractArchive).toHaveBeenCalled();
      expect(mockWarning).toHaveBeenCalledWith(
        expect.stringContaining('skips the integrity check') as unknown as string
      );
    });

    it('asks for no tags when the object reports none', async () => {
      put(FEATURE, 'k', 1);
      mockDownloadFile.mockResolvedValue({ tagCount: 0 });
      await restoreFromS3(tier(), 'k', [], false);
      expect(mockGetObjectTags).not.toHaveBeenCalled();
      expect(mockDebug).toHaveBeenCalledWith(expect.stringContaining('skipping integrity check'));
    });
  });
});

const conditionalConflict = () =>
  Object.assign(
    new Error('A conflicting operation occurred. If using PutObject you can retry the request.'),
    { name: 'ConditionalRequestConflict', $metadata: { httpStatusCode: 409 } }
  );
const preconditionFailed = () =>
  Object.assign(new Error('At least one of the pre-conditions you specified did not hold'), {
    name: 'PreconditionFailed',
    $metadata: { httpStatusCode: 412 },
  });

describe('deleteRejectedObject', () => {
  // The delete removes the object from the in-memory bucket, and honours If-Match as AWS does.
  beforeEach(() => {
    mockDeleteObject.mockImplementation(async (_client, _bucket, key, ifMatch) => {
      const found = objects.get(key);
      if (ifMatch !== undefined && found?.etag !== ifMatch) {
        throw preconditionFailed();
      }
      objects.delete(key);
    });
  });
  const providerTier = (provider: string, endpoint?: string) =>
    tier({
      storage: {
        ...storage,
        providerConfig: { provider, region: 'us-east-1', forcePathStyle: false, endpoint },
      } as StorageContext,
    });
  const awsTier = () => providerTier('aws');
  const accessDenied = () =>
    Object.assign(new Error('Access Denied'), {
      name: 'AccessDenied',
      $metadata: { httpStatusCode: 403 },
    });
  /** Changes the object after the HEAD of the delete step: the next HEAD answers, then a write. */
  const writeAfterHead = (objectKey: string): void => {
    mockCheckObjectExists.mockImplementationOnce(async (_client, _bucket, key) => {
      const found = objects.get(key)!;
      const head = { key, ...found };
      objects.set(objectKey, { ...found, etag: '"written-after-head"' });
      return head;
    });
  };

  describe('on AWS S3 and RustFS, with a HEAD compare and If-Match on the delete', () => {
    it.each(['aws', 'rustfs'])(
      '%s: deletes the object while it has the rejected ETag',
      async (provider) => {
        const objectKey = put(FEATURE, 'k', 1);
        await expect(
          deleteRejectedObject(providerTier(provider), { objectKey, etag: '"k"' }, 'k')
        ).resolves.toBe('deleted');
        expect(objects.has(objectKey)).toBe(false);
        expect(mockCheckObjectExists).toHaveBeenCalledWith(storage.client, 'bucket', objectKey);
        expect(mockDeleteObject).toHaveBeenCalledWith(storage.client, 'bucket', objectKey, '"k"');
        expect(mockInfo).toHaveBeenCalledWith(
          `Deleted s3://bucket/${objectKey}, because it failed the integrity check (delete-corrupt-cache).`
        );
      }
    );

    it('keeps an object that changed before the HEAD, and sends no delete', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      objects.set(objectKey, { ...objects.get(objectKey)!, etag: '"good"' });
      await expect(deleteRejectedObject(awsTier(), { objectKey, etag: '"k"' }, 'k')).resolves.toBe(
        'changed'
      );
      expect(objects.get(objectKey)?.etag).toBe('"good"');
      expect(mockDeleteObject).not.toHaveBeenCalled();
      expect(mockWarning).not.toHaveBeenCalled();
    });

    it('keeps an object written after the HEAD, on the 412, without a warning', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      writeAfterHead(objectKey);
      await expect(deleteRejectedObject(awsTier(), { objectKey, etag: '"k"' }, 'k')).resolves.toBe(
        'changed'
      );
      expect(objects.get(objectKey)?.etag).toBe('"written-after-head"');
      expect(mockWarning).not.toHaveBeenCalled();
    });

    it('does the HEAD compare also for provider aws with a custom endpoint', async () => {
      // A server that ignores If-Match must still not delete a changed object.
      const objectKey = put(FEATURE, 'k', 1);
      objects.set(objectKey, { ...objects.get(objectKey)!, etag: '"good"' });
      mockDeleteObject.mockImplementation(async (_client, _bucket, key) => {
        objects.delete(key);
      });
      await expect(
        deleteRejectedObject(
          providerTier('aws', 'https://s3.example.test'),
          { objectKey, etag: '"k"' },
          'k'
        )
      ).resolves.toBe('changed');
      expect(objects.get(objectKey)?.etag).toBe('"good"');
      expect(mockDeleteObject).not.toHaveBeenCalled();
    });

    it('only warns, and names the permission, when the delete is denied', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      mockDeleteObject.mockRejectedValue(accessDenied());
      await expect(deleteRejectedObject(awsTier(), { objectKey, etag: '"k"' }, 'k')).resolves.toBe(
        'failed'
      );
      expect(objects.has(objectKey)).toBe(true);
      expect(mockWarning).toHaveBeenCalledWith(
        `Could not delete s3://bucket/${objectKey}, which failed the integrity check: Access Denied. Grant s3:DeleteObject on the cache keys, or set delete-corrupt-cache: false.`
      );
    });

    it('only warns when the server refuses the conditional delete with a 501', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      mockDeleteObject.mockRejectedValue(
        Object.assign(new Error('Not Implemented'), {
          name: 'NotImplemented',
          $metadata: { httpStatusCode: 501 },
        })
      );
      await expect(deleteRejectedObject(awsTier(), { objectKey, etag: '"k"' }, 'k')).resolves.toBe(
        'failed'
      );
      expect(objects.has(objectKey)).toBe(true);
      expect(mockWarning).toHaveBeenCalledWith(
        `Could not delete s3://bucket/${objectKey}, which failed the integrity check: Not Implemented. The object stays.`
      );
    });

    it('logs an info line, not a warning, when the delete answers 404', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      mockDeleteObject.mockRejectedValue(
        Object.assign(new Error('The specified key does not exist.'), {
          name: 'NoSuchKey',
          $metadata: { httpStatusCode: 404 },
        })
      );
      await expect(deleteRejectedObject(awsTier(), { objectKey, etag: '"k"' }, 'k')).resolves.toBe(
        'gone'
      );
      expect(mockWarning).not.toHaveBeenCalled();
      expect(mockInfo).toHaveBeenCalledWith(
        `s3://bucket/${objectKey} is already gone, so delete-corrupt-cache has nothing to delete.`
      );
    });
  });

  describe('on other providers, with the HEAD compare only', () => {
    it('deletes the object without If-Match when the HEAD shows the rejected ETag', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      await expect(deleteRejectedObject(tier(), { objectKey, etag: '"k"' }, 'k')).resolves.toBe(
        'deleted'
      );
      expect(objects.has(objectKey)).toBe(false);
      expect(mockCheckObjectExists).toHaveBeenCalledWith(storage.client, 'bucket', objectKey);
      expect(mockDeleteObject).toHaveBeenCalledWith(storage.client, 'bucket', objectKey, undefined);
    });

    it('keeps an object with another ETag, and sends no delete', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      objects.set(objectKey, { ...objects.get(objectKey)!, etag: '"good"' });
      await expect(deleteRejectedObject(tier(), { objectKey, etag: '"k"' }, 'k')).resolves.toBe(
        'changed'
      );
      expect(objects.get(objectKey)?.etag).toBe('"good"');
      expect(mockDeleteObject).not.toHaveBeenCalled();
    });

    it('keeps an object whose HEAD gives no ETag, and sends no delete', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      mockCheckObjectExists.mockResolvedValueOnce({ key: objectKey, size: 101 });
      await expect(deleteRejectedObject(tier(), { objectKey, etag: '"k"' }, 'k')).resolves.toBe(
        'changed'
      );
      expect(mockDeleteObject).not.toHaveBeenCalled();
    });

    it('logs an info line, not a warning, and sends no delete when the object is gone', async () => {
      const objectKey = `octo/app/refs%2Fheads%2Ffeature/k/${VERSION}/cache.tar.zst`;
      await expect(deleteRejectedObject(tier(), { objectKey, etag: '"k"' }, 'k')).resolves.toBe(
        'gone'
      );
      expect(mockDeleteObject).not.toHaveBeenCalled();
      expect(mockWarning).not.toHaveBeenCalled();
    });

    it('only warns, and names the permission, when the delete is denied', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      mockDeleteObject.mockRejectedValue(accessDenied());
      await expect(deleteRejectedObject(tier(), { objectKey, etag: '"k"' }, 'k')).resolves.toBe(
        'failed'
      );
      expect(objects.has(objectKey)).toBe(true);
      expect(mockWarning).toHaveBeenCalledWith(expect.stringContaining('Grant s3:DeleteObject'));
    });

    it('only warns when the HEAD fails', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      mockCheckObjectExists.mockRejectedValueOnce(new Error('socket hang up'));
      await expect(deleteRejectedObject(tier(), { objectKey, etag: '"k"' }, 'k')).resolves.toBe(
        'failed'
      );
      expect(objects.has(objectKey)).toBe(true);
      expect(mockDeleteObject).not.toHaveBeenCalled();
      expect(mockWarning).toHaveBeenCalledWith(expect.stringContaining('socket hang up'));
    });
  });

  describe('the ref scope', () => {
    it.each(['aws', 'seaweedfs'])(
      '%s: never deletes an exact match on a fallback ref, and says why',
      async (provider) => {
        const objectKey = put(MAIN, 'k', 1);
        await expect(
          deleteRejectedObject(providerTier(provider), { objectKey, etag: '"k"' }, 'k')
        ).resolves.toBe('other-ref');
        expect(objects.has(objectKey)).toBe(true);
        expect(mockCheckObjectExists).not.toHaveBeenCalled();
        expect(mockDeleteObject).not.toHaveBeenCalled();
        expect(mockInfo).toHaveBeenCalledWith(
          `delete-corrupt-cache keeps s3://bucket/${objectKey}: it is not the object of the primary key under the ref of this job, for example a match on a fallback ref.`
        );
      }
    );

    it('never deletes the object of another key under the same ref', async () => {
      const objectKey = put(FEATURE, 'other', 1);
      await expect(deleteRejectedObject(tier(), { objectKey, etag: '"other"' }, 'k')).resolves.toBe(
        'other-ref'
      );
      expect(objects.has(objectKey)).toBe(true);
    });
  });
});

describe('saveToS3', () => {
  describe('replacing an object that failed the integrity check', () => {
    // The upload writes to the in-memory bucket, so a test can read what the bucket holds.
    const uploadsToBucket = (etag = '"new"'): void => {
      mockUploadFile.mockImplementation(async (_client, _bucket, key) => {
        objects.set(key, { size: 2048, lastModified: new Date(), etag });
        return { size: 2048, etag };
      });
    };
    const rejectedAt = (objectKey: string, etag = '"k"') => ({ rejected: { objectKey, etag } });

    it('replaces the rejected object when it still has the rejected ETag', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      uploadsToBucket();
      const outcome = await saveToS3(tier(), 'k', ['node_modules'], rejectedAt(objectKey));
      expect(outcome).toMatchObject({
        kind: 'saved',
        s3: { objectKey, etag: '"new"' },
        replaced: true,
      });
      expect(objects.get(objectKey)?.etag).toBe('"new"');
      const [, , , , , options] = mockUploadFile.mock.calls[0];
      expect(options).toMatchObject({ metadata: { 'cloud-cache-sha256': 'archive-sha256' } });
      expect(options?.ifNoneMatch).toBeUndefined();
      expect(mockInfo).toHaveBeenCalledWith(
        `Replacing s3://bucket/${objectKey}, because it failed the integrity check in the restore of this job.`
      );
    });

    it('keeps the object, and uploads nothing, when another job replaced it after the restore', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      objects.set(objectKey, { ...objects.get(objectKey)!, etag: '"good"' });
      const outcome = await saveToS3(tier(), 'k', ['node_modules'], rejectedAt(objectKey));
      expect(outcome).toEqual({
        kind: 'exists',
        s3: { objectKey, size: 101, etag: '"good"' },
      });
      expect(objects.get(objectKey)?.etag).toBe('"good"');
      expect(mockUploadFile).not.toHaveBeenCalled();
    });

    it('does not replace again on a second save with the same rejected object', async () => {
      // The CLI case: two saves read one state file.
      const objectKey = put(FEATURE, 'k', 1);
      uploadsToBucket('"first"');
      await saveToS3(tier(), 'k', ['node_modules'], rejectedAt(objectKey));
      uploadsToBucket('"second"');
      const outcome = await saveToS3(tier(), 'k', ['node_modules'], rejectedAt(objectKey));
      expect(outcome.kind).toBe('exists');
      expect(objects.get(objectKey)?.etag).toBe('"first"');
      expect(mockUploadFile).toHaveBeenCalledTimes(1);
    });

    it('uses the normal conditional create when the rejected object is gone', async () => {
      const objectKey = `octo/app/refs%2Fheads%2Ffeature/k/${VERSION}/cache.tar.zst`;
      uploadsToBucket();
      const outcome = await saveToS3(tier(), 'k', ['node_modules'], rejectedAt(objectKey));
      expect(outcome.kind).toBe('saved');
      expect(outcome).not.toHaveProperty('replaced');
      const [, , , , , options] = mockUploadFile.mock.calls[0];
      expect(options?.ifNoneMatch).toBe('*');
    });

    it('keeps a good object when the rejected object has another key', async () => {
      const goodKey = put(FEATURE, 'k', 1);
      const otherKey = put(MAIN, 'k', 1);
      const outcome = await saveToS3(tier(), 'k', ['node_modules'], rejectedAt(otherKey));
      expect(outcome).toEqual({
        kind: 'exists',
        s3: { objectKey: goodKey, size: 101, etag: '"k"' },
      });
      expect(objects.get(otherKey)?.etag).toBe('"k"');
      expect(mockUploadFile).not.toHaveBeenCalled();
    });

    it('keeps a good object when no object was rejected', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      const outcome = await saveToS3(tier(), 'k', ['node_modules'], {});
      expect(outcome.kind).toBe('exists');
      expect(objects.get(objectKey)?.etag).toBe('"k"');
      expect(mockCreateArchive).not.toHaveBeenCalled();
      expect(mockUploadFile).not.toHaveBeenCalled();
    });

    it('keeps the object when the server reports no ETag, because nothing can prove it is the rejected one', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      mockCheckObjectExists.mockResolvedValueOnce({ key: objectKey, size: 101 });
      const outcome = await saveToS3(tier(), 'k', ['node_modules'], rejectedAt(objectKey));
      expect(outcome.kind).toBe('exists');
      expect(mockUploadFile).not.toHaveBeenCalled();
    });

    it('replaces without a condition on a server that does not support conditional writes', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      storage.conditionalWriteUnsupported = true;
      uploadsToBucket();
      const outcome = await saveToS3(tier(), 'k', ['node_modules'], rejectedAt(objectKey));
      expect(outcome).toMatchObject({ kind: 'saved', replaced: true });
      expect(objects.get(objectKey)?.etag).toBe('"new"');
      expect(mockUploadFile).toHaveBeenCalledTimes(1);
      expect(mockUploadFile.mock.calls[0][5]?.ifNoneMatch).toBeUndefined();
    });

    it('returns a failed replacement upload as an error outcome, and the object stays', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      mockUploadFile.mockRejectedValue(new Error('Access Denied'));
      const outcome = await saveToS3(tier(), 'k', ['node_modules'], rejectedAt(objectKey));
      expect(outcome).toEqual({ kind: 'error', error: new Error('Access Denied') });
      expect(objects.get(objectKey)?.etag).toBe('"k"');
    });

    it('streams over the rejected object without If-None-Match, and attaches the checksum by a guarded copy', async () => {
      const objectKey = put(FEATURE, 'k', 1);
      mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
      mockWaitForExit.mockImplementation(async (c) => {
        c.stdout.end(Buffer.from('streamed-archive-bytes'));
        return 0;
      });
      mockCreateStreamUpload.mockImplementation((_client, _bucket, _key, body) => ({
        done: jest.fn(async () => {
          for await (const _chunk of body as Readable) {
            // Drain the body, as the real upload does.
          }
          return { ETag: '"streamed"' };
        }),
        abort: jest.fn(async () => undefined),
      }));
      const outcome = await saveToS3(
        tier({ streaming: true }),
        'k',
        ['node_modules'],
        rejectedAt(objectKey)
      );
      expect(outcome).toMatchObject({ kind: 'saved', s3: { objectKey }, replaced: true });
      const options = mockCreateStreamUpload.mock.calls[0][5];
      expect(options?.ifNoneMatch).toBeUndefined();
      expect(mockPutObjectTags).not.toHaveBeenCalled();
      expect(mockReplaceObjectMetadata).toHaveBeenCalledWith(
        storage.client,
        'bucket',
        objectKey,
        {
          'cloud-cache-sha256': crypto
            .createHash('sha256')
            .update('streamed-archive-bytes')
            .digest('hex'),
        },
        { ifMatch: '"streamed"' }
      );
    });

    it('streams over the rejected object, and keeps no checksum, when the upload reports no ETag', async () => {
      // Without an ETag, nothing guards the copy. Another job can write the key after this
      // upload, and an unguarded copy then puts the checksum of this save on its bytes.
      const objectKey = put(FEATURE, 'k', 1);
      mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
      mockWaitForExit.mockImplementation(async (c) => {
        c.stdout.end(Buffer.from('streamed-archive-bytes'));
        return 0;
      });
      mockCreateStreamUpload.mockImplementation(() => ({
        done: jest.fn(async () => ({})),
        abort: jest.fn(async () => undefined),
      }));
      const outcome = await saveToS3(
        tier({ streaming: true }),
        'k',
        ['node_modules'],
        rejectedAt(objectKey)
      );
      expect(outcome).toMatchObject({ kind: 'saved', s3: { objectKey }, replaced: true });
      expect(mockPutObjectTags).not.toHaveBeenCalled();
      expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
      expect(mockWarning).toHaveBeenCalledWith(
        expect.stringContaining(
          'without a checksum: the upload reported no ETag'
        ) as unknown as string
      );
    });

    it('keeps the replace in the file-mode retry after a streamed upload rejects tagging', async () => {
      // Without the replace in that retry, the retry sends If-None-Match, gets 412 and keeps the
      // bad object.
      const objectKey = put(FEATURE, 'k', 1);
      mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
      mockWaitForExit.mockImplementation(async (c) => {
        c.stdout.end(Buffer.from('archive-body'));
        return 0;
      });
      mockCreateStreamUpload.mockReturnValue({
        done: jest.fn(async () => {
          throw Object.assign(new Error('NotImplemented'), {
            name: 'NotImplemented',
            $metadata: { httpStatusCode: 501 },
          });
        }),
        abort: jest.fn(async () => undefined),
      });
      mockUploadFile.mockImplementation(async (_client, _bucket, key, _source, _transfer, opts) => {
        if (opts?.ifNoneMatch === '*' && objects.has(key)) {
          throw preconditionFailed();
        }
        objects.set(key, { size: 2048, lastModified: new Date(), etag: '"new"' });
        return { size: 2048, etag: '"new"' };
      });

      const outcome = await saveToS3(
        tier({ streaming: true, tags: [{ Key: 'a', Value: 'b' }] }),
        'k',
        ['node_modules'],
        rejectedAt(objectKey)
      );

      expect(outcome).toMatchObject({ kind: 'saved', replaced: true });
      expect(objects.get(objectKey)?.etag).toBe('"new"');
      expect(mockUploadFile.mock.calls[0][5]?.ifNoneMatch).toBeUndefined();
    });
  });

  it('does not archive when the object already exists', async () => {
    const objectKey = put(FEATURE, 'k', 1);
    await expect(saveToS3(tier(), 'k', ['node_modules'])).resolves.toEqual({
      kind: 'exists',
      s3: { objectKey, size: 101, etag: '"k"' },
    });
    expect(mockCreateArchive).not.toHaveBeenCalled();
  });

  it('skips with a path validation warning when nothing matches', async () => {
    mockResolveCachePaths.mockResolvedValue({ entries: [], skipped: [] });
    await expect(saveToS3(tier(), 'k', ['missing'])).resolves.toEqual({
      kind: 'skipped',
      reason: 'no paths matched',
    });
    expect(mockWarning).toHaveBeenCalledWith(expect.stringContaining('Path Validation Error'));
    expect(mockUploadFile).not.toHaveBeenCalled();
  });

  it('measures the archive apart from the upload', async () => {
    let now = 1_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockCreateArchive.mockImplementation(async () => {
      now += 1_500;
      return { sha256: 'archive-sha256' };
    });
    mockUploadFile.mockImplementation(async () => {
      now += 400;
      return { size: 2048, etag: '"new"' };
    });
    try {
      const outcome = await saveToS3(tier(), 'k', ['node_modules']);
      expect(outcome).toMatchObject({ kind: 'saved', archiveMs: 1_500, transferMs: 400 });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('archives the resolved entries and uploads them under the current ref', async () => {
    const outcome = await saveToS3(tier({ upload: { concurrency: 8, partSize: 5_242_880 } }), 'k', [
      'node_modules',
      '!node_modules/.cache',
    ]);
    const objectKey = `octo/app/refs%2Fheads%2Ffeature/k/${VERSION}/cache.tar.zst`;
    expect(outcome).toEqual({
      kind: 'saved',
      s3: { objectKey, size: 2048, etag: '"new"' },
      transferMs: expect.any(Number) as unknown as number,
      archiveMs: expect.any(Number) as unknown as number,
    });
    expect(mockResolveCachePaths).toHaveBeenCalledWith(
      ['node_modules', '!node_modules/.cache'],
      '/ws'
    );
    const [archivePath, entries, compression, workspace] = mockCreateArchive.mock.calls[0];
    expect([path.basename(archivePath), entries, compression, workspace]).toEqual([
      'cache.tar.zst',
      ['node_modules'],
      zstd,
      '/ws',
    ]);
    expect(mockUploadFile).toHaveBeenCalledWith(
      storage.client,
      'bucket',
      objectKey,
      archivePath,
      { concurrency: 8, partSize: 5_242_880 },
      { metadata: { 'cloud-cache-sha256': 'archive-sha256' }, ifNoneMatch: '*' }
    );
    expect(fs.existsSync(path.dirname(archivePath))).toBe(false);
  });

  it('uploads the sha256 that createArchive computed as object metadata', async () => {
    mockCreateArchive.mockResolvedValue({
      sha256: 'c0ffee0000000000000000000000000000000000000000000000000000ffee',
    });
    await saveToS3(tier(), 'k', ['node_modules']);
    // createArchive hashes the archive while tar writes it, so the save does not read it again.
    expect(mockSha256File).not.toHaveBeenCalled();
    const [, , , , , options] = mockUploadFile.mock.calls[0];
    expect(options).toEqual({
      metadata: {
        'cloud-cache-sha256': 'c0ffee0000000000000000000000000000000000000000000000000000ffee',
      },
      ifNoneMatch: '*',
    });
  });

  it('compresses with the 1 GiB zstd window when the memory is enough, without a log line', async () => {
    await saveToS3(tier({ windowMemory: () => 16 * GiB }), 'k', ['node_modules']);
    expect(mockCreateArchive.mock.calls[0][5]).toBe(30);
    expect(mockInfo).not.toHaveBeenCalledWith(expect.stringContaining('--long=27'));
  });

  it('falls back to the 128 MiB zstd window when the memory is too low, with one log line', async () => {
    await saveToS3(tier({ windowMemory: () => 1 * GiB }), 'k', ['node_modules']);
    expect(mockCreateArchive.mock.calls[0][5]).toBe(27);
    expect(windowLines()).toEqual([
      [
        'Memory is 1.00 GB, less than the 1.50 GB that zstd --long=30 needs. This save uses zstd --long=27. The archive can be larger, and it restores in the same way.',
      ],
    ]);
  });

  // macOS: os.freemem() counts only the free pages, so a 7 GiB runner can report 300 MiB free.
  // The window follows the total memory, so the low free memory does not change it.
  it('keeps the 1 GiB window on a darwin runner with low free memory and normal total memory', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      await saveToS3(
        tier({ memory: () => 300 * MiB, windowMemory: () => windowMemory(7 * GiB, 0) }),
        'k',
        ['node_modules']
      );
    } finally {
      if (platform) {
        Object.defineProperty(process, 'platform', platform);
      }
    }
    expect(mockCreateArchive.mock.calls[0][5]).toBe(30);
    expect(windowLines()).toEqual([]);
  });

  it('does not take the zstd window from the free memory that transfer tuning reads', async () => {
    // No windowMemory: the default reads the total memory of this host, which is above 1.5 GiB.
    await saveToS3(tier({ memory: () => 300 * MiB, windowMemory: undefined }), 'k', [
      'node_modules',
    ]);
    expect(mockCreateArchive.mock.calls[0][5]).toBe(30);
  });

  it('sets no zstd window for a gzip save', async () => {
    await saveToS3(tier({ compression: gzip, windowMemory: () => 1024 * 1024 }), 'k', [
      'node_modules',
    ]);
    expect(mockCreateArchive.mock.calls[0][5]).toBeUndefined();
    expect(mockInfo).not.toHaveBeenCalledWith(expect.stringContaining('--long'));
  });

  it('sends the If-None-Match condition on the first upload of a tier', async () => {
    await saveToS3(tier(), 'k', ['node_modules']);
    const [, , , , , options] = mockUploadFile.mock.calls[0];
    expect(options).toMatchObject({ ifNoneMatch: '*' });
  });

  it('returns exists and logs when the server reports a 412 precondition failure', async () => {
    mockUploadFile.mockRejectedValue(
      Object.assign(new Error('At least one of the pre-conditions you specified did not hold'), {
        name: 'PreconditionFailed',
        $metadata: { httpStatusCode: 412 },
      })
    );
    const outcome = await saveToS3(tier(), 'k', ['node_modules']);
    const objectKey = `octo/app/refs%2Fheads%2Ffeature/k/${VERSION}/cache.tar.zst`;
    expect(outcome).toEqual({
      kind: 'exists',
      s3: { objectKey, size: 2048, etag: undefined },
      transferMs: expect.any(Number) as unknown as number,
      archiveMs: expect.any(Number) as unknown as number,
    });
    expect(mockInfo).toHaveBeenCalledWith(
      `Another job saved s3://bucket/${objectKey} first; keeping its cache.`
    );
  });

  it('recognizes a precondition failure identified only by name, without a 412 status', async () => {
    mockUploadFile.mockRejectedValue(
      Object.assign(new Error('Precondition Failed'), {
        name: 'PreconditionFailed',
      })
    );
    const outcome = await saveToS3(tier(), 'k', ['node_modules']);
    expect(outcome.kind).toBe('exists');
  });

  it('retries once without the condition when the server rejects If-None-Match with a 501', async () => {
    mockUploadFile
      .mockRejectedValueOnce(
        Object.assign(new Error('Not Implemented'), {
          name: 'NotImplemented',
          $metadata: { httpStatusCode: 501 },
        })
      )
      .mockResolvedValueOnce({ size: 2048, etag: '"fallback"' });
    const outcome = await saveToS3(tier(), 'k', ['node_modules']);
    const objectKey = `octo/app/refs%2Fheads%2Ffeature/k/${VERSION}/cache.tar.zst`;
    expect(outcome).toEqual({
      kind: 'saved',
      s3: { objectKey, size: 2048, etag: '"fallback"' },
      transferMs: expect.any(Number) as unknown as number,
      archiveMs: expect.any(Number) as unknown as number,
    });
    expect(mockUploadFile).toHaveBeenCalledTimes(2);
    const [, , , , , firstOptions] = mockUploadFile.mock.calls[0];
    const [, , , , , secondOptions] = mockUploadFile.mock.calls[1];
    expect(firstOptions).toMatchObject({ ifNoneMatch: '*' });
    expect(secondOptions).toEqual({ metadata: { 'cloud-cache-sha256': 'archive-sha256' } });
    expect(mockDebug).toHaveBeenCalledWith(expect.stringContaining('If-None-Match'));
  });

  it('retries once without the condition when the server rejects it as InvalidArgument mentioning If-None-Match', async () => {
    mockUploadFile
      .mockRejectedValueOnce(
        Object.assign(new Error('Header "If-None-Match" is not supported for this operation'), {
          name: 'InvalidArgument',
        })
      )
      .mockResolvedValueOnce({ size: 2048, etag: '"fallback"' });
    const outcome = await saveToS3(tier(), 'k', ['node_modules']);
    expect(outcome.kind).toBe('saved');
  });

  it('does not treat an unrelated InvalidArgument as an unsupported condition', async () => {
    mockUploadFile.mockRejectedValue(
      Object.assign(new Error('Some other invalid argument'), { name: 'InvalidArgument' })
    );
    const outcome = await saveToS3(tier(), 'k', ['node_modules']);
    expect(outcome.kind).toBe('error');
    expect(mockUploadFile).toHaveBeenCalledTimes(1);
  });

  it('remembers a server that rejects the condition, so a later save in the same tier skips it', async () => {
    mockUploadFile
      .mockRejectedValueOnce(
        Object.assign(new Error('Not Implemented'), {
          name: 'NotImplemented',
          $metadata: { httpStatusCode: 501 },
        })
      )
      .mockResolvedValueOnce({ size: 2048, etag: '"first"' })
      .mockResolvedValueOnce({ size: 2048, etag: '"second"' });

    const first = await saveToS3(tier(), 'k', ['node_modules']);
    expect(first.kind).toBe('saved');
    expect(mockUploadFile).toHaveBeenCalledTimes(2);

    mockUploadFile.mockClear();
    const second = await saveToS3(tier(), 'k2', ['node_modules']);
    expect(second.kind).toBe('saved');
    expect(mockUploadFile).toHaveBeenCalledTimes(1);
    expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
    const [, , , , , options] = mockUploadFile.mock.calls[0];
    expect(options).toEqual({ metadata: { 'cloud-cache-sha256': 'archive-sha256' } });
  });

  it('sends user metadata next to the sha256 and the encoded tags', async () => {
    const tierWithTags = tier({
      metadata: { team: 'x' },
      tags: [{ Key: 'repo', Value: 'acme/app' }],
    });
    await saveToS3(tierWithTags, 'k', ['node_modules']);
    const options = mockUploadFile.mock.calls[0][5];
    expect(options?.metadata).toEqual({ team: 'x', 'cloud-cache-sha256': expect.any(String) });
    expect(options?.tagging).toBe('repo=acme%2Fapp');
  });

  it('sends no Tagging header when no tags are configured', async () => {
    await saveToS3(tier(), 'k', ['node_modules']);
    expect(mockUploadFile.mock.calls[0][5]?.tagging).toBeUndefined();
  });

  it('retries once without tags when the server does not support tagging, warns, and remembers it', async () => {
    const tierWithTags = tier({ tags: [{ Key: 'a', Value: 'b' }] });
    const unsupported = Object.assign(new Error('NotImplemented'), {
      name: 'NotImplemented',
      $metadata: { httpStatusCode: 501 },
    });
    mockUploadFile.mockRejectedValueOnce(unsupported).mockResolvedValueOnce({ size: 3, etag: 'e' });
    const outcome = await saveToS3(tierWithTags, 'k', ['node_modules']);
    expect(outcome.kind).toBe('saved');
    expect(mockUploadFile).toHaveBeenCalledTimes(2);
    expect(mockUploadFile.mock.calls[0][5]?.tagging).toBe('a=b');
    expect(mockUploadFile.mock.calls[1][5]?.tagging).toBeUndefined();
    expect(mockUploadFile.mock.calls[1][5]?.ifNoneMatch).toBe('*');
    expect(tierWithTags.storage.objectTaggingUnsupported).toBe(true);
    expect(mockWarning).toHaveBeenCalledWith(
      's3://bucket could not store object tags (NotImplemented); saved without them.'
    );
  });

  it('names the error message in the warning when the error carries no distinct name', async () => {
    const tierWithTags = tier({ tags: [{ Key: 'a', Value: 'b' }] });
    mockUploadFile
      .mockRejectedValueOnce(new Error('x-amz-tagging is not supported'))
      .mockResolvedValueOnce({ size: 3, etag: 'e' });

    await saveToS3(tierWithTags, 'k', ['node_modules']);

    expect(mockWarning).toHaveBeenCalledWith(
      's3://bucket could not store object tags (x-amz-tagging is not supported); saved without them.'
    );
  });

  it('keeps the tags when the untagged retry hits the same 501, which was about the condition', async () => {
    const tierWithTags = tier({ tags: [{ Key: 'a', Value: 'b' }] });
    const notImplemented = () =>
      Object.assign(new Error('Not Implemented'), {
        name: 'NotImplemented',
        $metadata: { httpStatusCode: 501 },
      });
    mockUploadFile
      .mockRejectedValueOnce(notImplemented())
      .mockRejectedValueOnce(notImplemented())
      .mockResolvedValueOnce({ size: 2048, etag: '"fallback"' });

    const outcome = await saveToS3(tierWithTags, 'k', ['node_modules']);

    expect(outcome).toMatchObject({ kind: 'saved', s3: { etag: '"fallback"' } });
    expect(mockUploadFile).toHaveBeenCalledTimes(3);
    // The unconditional retry sends the tags again: nothing proved the server rejects them.
    expect(mockUploadFile.mock.calls[2][5]?.tagging).toBe('a=b');
    expect(mockUploadFile.mock.calls[2][5]?.ifNoneMatch).toBeUndefined();
    expect(tierWithTags.storage.objectTaggingUnsupported).toBeUndefined();
    expect(storage.conditionalWriteUnsupported).toBe(true);
    expect(mockWarning).not.toHaveBeenCalled();
  });

  it('returns exists, and leaves the tagging flag alone, when a tagged save gets a 412', async () => {
    const tierWithTags = tier({ tags: [{ Key: 'a', Value: 'b' }] });
    mockUploadFile.mockRejectedValue(preconditionFailed());

    const outcome = await saveToS3(tierWithTags, 'k', ['node_modules']);

    expect(outcome.kind).toBe('exists');
    expect(mockUploadFile).toHaveBeenCalledTimes(1);
    expect(tierWithTags.storage.objectTaggingUnsupported).toBeUndefined();
    expect(mockWarning).not.toHaveBeenCalled();
  });

  it('warns once, and omits tags upfront, for a later save through the same tier', async () => {
    const tierWithTags = tier({ tags: [{ Key: 'a', Value: 'b' }] });
    mockUploadFile
      .mockRejectedValueOnce(
        Object.assign(new Error('NotImplemented'), {
          name: 'NotImplemented',
          $metadata: { httpStatusCode: 501 },
        })
      )
      .mockResolvedValue({ size: 3, etag: 'e' });
    await saveToS3(tierWithTags, 'k', ['node_modules']);
    mockUploadFile.mockClear();

    const second = await saveToS3(tierWithTags, 'k2', ['node_modules']);

    expect(second.kind).toBe('saved');
    expect(mockUploadFile).toHaveBeenCalledTimes(1);
    expect(mockUploadFile.mock.calls[0][5]?.tagging).toBeUndefined();
    expect(mockWarning).toHaveBeenCalledTimes(1);
  });

  it('does not mistake a 501 for the If-None-Match condition for a tagging failure when no tags are set', async () => {
    mockUploadFile
      .mockRejectedValueOnce(
        Object.assign(new Error('Not Implemented'), {
          name: 'NotImplemented',
          $metadata: { httpStatusCode: 501 },
        })
      )
      .mockResolvedValueOnce({ size: 2048, etag: '"fallback"' });

    const outcome = await saveToS3(tier(), 'k', ['node_modules']);

    expect(outcome.kind).toBe('saved');
    expect(storage.conditionalWriteUnsupported).toBe(true);
    expect(storage.objectTaggingUnsupported).toBeUndefined();
    expect(mockUploadFile.mock.calls[1][5]?.ifNoneMatch).toBeUndefined();
    expect(mockWarning).not.toHaveBeenCalled();
  });

  describe('a 409 ConditionalRequestConflict during the conditional write', () => {
    it('retries the conditional upload once and reports saved when the retry succeeds', async () => {
      mockUploadFile
        .mockRejectedValueOnce(conditionalConflict())
        .mockResolvedValueOnce({ size: 2048, etag: '"retried"' });

      const outcome = await saveToS3(tier(), 'k', ['node_modules']);

      expect(outcome).toMatchObject({ kind: 'saved', s3: { etag: '"retried"' } });
      expect(mockUploadFile).toHaveBeenCalledTimes(2);
      for (const [, , , , , options] of mockUploadFile.mock.calls) {
        expect(options).toMatchObject({ ifNoneMatch: '*' });
      }
      expect(storage.conditionalWriteUnsupported).toBeUndefined();
    });

    it('recognizes the conflict by its name alone', async () => {
      mockUploadFile
        .mockRejectedValueOnce(
          Object.assign(new Error('conflict'), { name: 'ConditionalRequestConflict' })
        )
        .mockResolvedValueOnce({ size: 2048, etag: '"retried"' });
      await expect(saveToS3(tier(), 'k', ['node_modules'])).resolves.toMatchObject({
        kind: 'saved',
      });
      expect(mockUploadFile).toHaveBeenCalledTimes(2);
    });

    it('reports exists when the retry gets a 412', async () => {
      mockUploadFile
        .mockRejectedValueOnce(conditionalConflict())
        .mockRejectedValueOnce(preconditionFailed());

      const outcome = await saveToS3(tier(), 'k', ['node_modules']);

      expect(outcome.kind).toBe('exists');
      expect(mockUploadFile).toHaveBeenCalledTimes(2);
    });

    it('returns an error, without a third attempt, when the retry conflicts again', async () => {
      mockUploadFile.mockRejectedValue(conditionalConflict());

      const outcome = await saveToS3(tier(), 'k', ['node_modules']);

      expect(outcome.kind).toBe('error');
      expect(outcome.kind === 'error' ? outcome.error.message : '').toContain(
        'A conflicting operation occurred'
      );
      expect(mockUploadFile).toHaveBeenCalledTimes(2);
    });
  });

  it('does not repeat an upload the SDK already retried', async () => {
    mockUploadFile.mockRejectedValue(
      Object.assign(new Error('Service Unavailable'), {
        $metadata: { httpStatusCode: 503, attempts: 4 },
      })
    );
    await expect(
      saveToS3(tier({ streamRetries: 3 }), 'k', ['node_modules'])
    ).resolves.toMatchObject({ kind: 'error' });
    expect(mockUploadFile).toHaveBeenCalledTimes(1);
  });

  it('returns an upload failure as an error', async () => {
    mockUploadFile.mockRejectedValue(
      Object.assign(new Error('Access Denied'), { name: 'AccessDenied' })
    );
    await expect(saveToS3(tier(), 'k', ['node_modules'])).resolves.toMatchObject({ kind: 'error' });
  });
});

describe('buildS3Tier', () => {
  const config: CacheConfig = {
    primaryKey: 'k',
    paths: ['~/.npm'],
    restoreKeys: [],
    lookupOnly: false,
    failOnCacheMiss: false,
    deleteCorruptCache: false,
    readOnly: false,
    enableCrossOsArchive: false,
    uploadChunkSize: undefined,
    uploadConcurrency: 8,
    s3KeyPattern: PATTERN,
    prefix: '',
    scopedToRepository: true,
    scopedToRef: true,
    retryEnabled: true,
    retryCount: 3,
    useFallback: false,
    dualCache: false,
    restorePriority: 's3-first',
    dualCacheStrategy: 'backfill',
    dualCacheStrict: false,
    streaming: false,
    downloadConcurrency: 8,
    downloadChunkSize: 8388608,
    transferTuning: 'fixed',
    explicitTransfer: {
      uploadConcurrency: false,
      uploadChunkSize: false,
      downloadConcurrency: false,
      downloadChunkSize: false,
    },
    jobSummary: true,
    metadata: {},
    tags: [],
    explain: false,
    metricsFile: '',
  };
  let eventDir: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    eventDir = makeTempDir('event');
    fs.writeFileSync(
      path.join(eventDir, 'event.json'),
      JSON.stringify({ repository: { default_branch: 'main' } })
    );
    env = {
      GITHUB_REF: FEATURE,
      GITHUB_EVENT_PATH: path.join(eventDir, 'event.json'),
      GITHUB_REPOSITORY: 'octo/app',
      GITHUB_WORKSPACE: '/ws',
    };
    mockCreateStorageContext.mockReturnValue(storage);
    mockGetCompressionConfig.mockResolvedValue(zstd);
  });

  afterEach(() => removeDir(eventDir));

  it('scopes to the current ref and searches the default branch', async () => {
    const built = await buildS3Tier(config, env);
    expect(mockCreateStorageContext).toHaveBeenCalledWith({ maxAttempts: 4 });
    expect(built).toMatchObject({
      restoreRefs: [FEATURE, MAIN],
      saveRef: FEATURE,
      workspace: '/ws',
      streamRetries: 3,
    });
    expect(built.template.objectKey(FEATURE, 'k')).toBe(
      `octo/app/refs%2Fheads%2Ffeature/k/${VERSION}/cache.tar.zst`
    );
  });

  it('caps the upload part size at the provider limit', async () => {
    mockCreateStorageContext.mockReturnValue({
      ...storage,
      providerConfig: {
        ...storage.providerConfig,
        provider: 'aws-emulator',
        maxPartSize: 16 * 1024 * 1024,
      },
    } as StorageContext);
    expect((await buildS3Tier(config, env)).upload.partSize).toBe(16 * 1024 * 1024);
  });

  it('warns about a capped upload-chunk-size only in a step that uploads', async () => {
    mockCreateStorageContext.mockReturnValue({
      ...storage,
      providerConfig: {
        ...storage.providerConfig,
        provider: 'aws-emulator',
        maxPartSize: 16 * 1024 * 1024,
      },
    } as StorageContext);
    const explicit = {
      ...config,
      uploadChunkSize: 32 * 1024 * 1024,
      explicitTransfer: { ...config.explicitTransfer, uploadChunkSize: true },
    };
    const capWarning = expect.stringContaining('accepts in one request');

    expect((await buildS3Tier(explicit, env)).upload.partSize).toBe(16 * 1024 * 1024);
    expect(mockWarning).not.toHaveBeenCalledWith(capWarning);

    expect((await buildS3Tier(explicit, env, { uploads: true })).upload.partSize).toBe(
      16 * 1024 * 1024
    );
    expect(mockWarning).toHaveBeenCalledWith(capWarning);
  });

  it('sets the tuning only for transfer-tuning: auto', async () => {
    expect((await buildS3Tier(config, env)).tuning).toBeUndefined();
    const explicitTransfer = { ...config.explicitTransfer, uploadConcurrency: true };
    expect(
      (await buildS3Tier({ ...config, transferTuning: 'auto', explicitTransfer }, env)).tuning
    ).toEqual(explicitTransfer);
  });

  it('does not scope by ref without GITHUB_REF or with scoped-to-ref: false', async () => {
    for (const built of [
      await buildS3Tier(config, { ...env, GITHUB_REF: undefined }),
      await buildS3Tier({ ...config, scopedToRef: false }, env),
    ]) {
      expect(built).toMatchObject({ restoreRefs: [''], saveRef: '' });
      expect(built.template.objectKey('', 'k')).toBe(`octo/app/k/${VERSION}/cache.tar.zst`);
    }
  });

  it('uses the compression method the restore step persisted instead of detecting it', async () => {
    for (const persisted of ['gzip', 'zstd'] as const) {
      mockGetCompressionConfig.mockResolvedValue(persisted === 'gzip' ? zstd : gzip);
      const built = await buildS3Tier(config, env, { compression: persisted });
      expect(built.compression).toEqual(persisted === 'gzip' ? gzip : zstd);
      const version = computeCacheVersion(['~/.npm'], persisted, false);
      expect(built.template.objectKey(FEATURE, 'k')).toBe(
        `octo/app/refs%2Fheads%2Ffeature/k/${version}/${built.compression.archiveFilename}`
      );
    }
    expect(mockGetCompressionConfig).not.toHaveBeenCalled();
  });

  it('detects compression when nothing usable was persisted', async () => {
    for (const persisted of [undefined, '', 'brotli']) {
      const built = await buildS3Tier(config, env, { compression: persisted });
      expect(built.compression).toEqual(zstd);
    }
    expect(mockGetCompressionConfig).toHaveBeenCalledTimes(3);
  });

  it('searches one ref when the pattern has no ${ref}, instead of repeating each lookup', async () => {
    const built = await buildS3Tier(
      { ...config, s3KeyPattern: '${GITHUB_REPOSITORY}/${key}/${version}/${archive_filename}' },
      env
    );
    expect(built).toMatchObject({ restoreRefs: [''], saveRef: '' });
    expect(built.template.objectKey('', 'k')).toBe(`octo/app/k/${VERSION}/cache.tar.zst`);

    objects.set(`octo/app/k-1/${VERSION}/cache.tar.zst`, {
      size: 7,
      lastModified: new Date(),
      etag: '"k-1"',
    });
    await expect(findS3Match(built, 'k', ['k-'])).resolves.toMatchObject({ matchedKey: 'k-1' });
    expect(mockCheckObjectExists).toHaveBeenCalledTimes(1);
  });

  it('makes a single attempt when retries are disabled', async () => {
    const built = await buildS3Tier({ ...config, retryEnabled: false }, env);
    expect(mockCreateStorageContext).toHaveBeenCalledWith({ maxAttempts: 1 });
    expect(built.streamRetries).toBe(0);
  });

  it('surfaces pattern warnings', async () => {
    await buildS3Tier({ ...config, s3KeyPattern: '${key}/${archive_filename}' }, env);
    expect(mockWarning).toHaveBeenCalledTimes(2);
  });

  it('warns when ${ref} shares a path segment with ${key}', async () => {
    await buildS3Tier(
      {
        ...config,
        s3KeyPattern: '${GITHUB_REPOSITORY}/${ref}-${key}/${version}/${archive_filename}',
      },
      env
    );
    expect(mockWarning).toHaveBeenCalledTimes(1);
    expect(mockWarning).toHaveBeenCalledWith(expect.stringContaining('${ref}'));
  });

  it.each([
    ['without ${archive_filename}', '${GITHUB_REPOSITORY}/${ref}-${key}/${version}'],
    [
      'with ${GITHUB_REPOSITORY} in a shared segment',
      '${GITHUB_REPOSITORY}-x/${ref}-${key}/${version}/${archive_filename}',
    ],
  ])('warns about a shared ${ref} segment %s', async (_name, pattern) => {
    await buildS3Tier({ ...config, s3KeyPattern: pattern }, env);
    expect(mockWarning).toHaveBeenCalledWith(expect.stringContaining('${ref}'));
  });

  it('does not warn about a shared segment when the pattern keeps ${ref} apart', async () => {
    await buildS3Tier(config, env);
    expect(mockWarning).not.toHaveBeenCalled();
  });

  it('rejects a pattern without ${key}', async () => {
    await expect(
      buildS3Tier({ ...config, s3KeyPattern: '${archive_filename}' }, env)
    ).rejects.toThrow('exactly once');
  });

  it.each([true, false])('carries the streaming config flag through (%s)', async (streaming) => {
    const built = await buildS3Tier({ ...config, streaming }, env);
    expect(built.streaming).toBe(streaming);
  });

  it('clamps a gzip compression level above 9 to 9, and warns', async () => {
    mockGetCompressionConfig.mockResolvedValue(gzip);
    const built = await buildS3Tier({ ...config, compressionLevel: 19 }, env);
    expect(built.compressionLevel).toBe(9);
    expect(mockWarning).toHaveBeenCalledWith(
      `Input "compression-level" is 19, above gzip's maximum of 9; using 9.`
    );
  });

  it('passes a gzip compression level of exactly 9 through unchanged, without warning', async () => {
    mockGetCompressionConfig.mockResolvedValue(gzip);
    const built = await buildS3Tier({ ...config, compressionLevel: 9 }, env);
    expect(built.compressionLevel).toBe(9);
    expect(mockWarning).not.toHaveBeenCalled();
  });

  it('passes a zstd compression level of 19 through unclamped, without warning', async () => {
    mockGetCompressionConfig.mockResolvedValue(zstd);
    const built = await buildS3Tier({ ...config, compressionLevel: 19 }, env);
    expect(built.compressionLevel).toBe(19);
    expect(mockWarning).not.toHaveBeenCalled();
  });

  it('leaves compressionLevel undefined when unset, without warning', async () => {
    const built = await buildS3Tier(config, env);
    expect(built.compressionLevel).toBeUndefined();
    expect(mockWarning).not.toHaveBeenCalled();
  });
});

describe('saveToS3 streaming', () => {
  it('streams the archive from tar straight into the upload, without a temporary file', async () => {
    let child: FakeChild | undefined;
    let uploadedBytes: Buffer | undefined;
    mockSpawnArchiveCommand.mockImplementation(() => {
      child = makeFakeChild();
      return child;
    });
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('streamed-archive-bytes'));
      return 0;
    });
    mockCreateStreamUpload.mockImplementation((_client, _bucket, _key, body) => ({
      done: jest.fn(async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of body as Readable) {
          chunks.push(chunk as Buffer);
        }
        uploadedBytes = Buffer.concat(chunks);
        return { ETag: '"streamed"' };
      }),
      abort: jest.fn(async () => undefined),
    }));

    const outcome = await saveToS3(
      tier({ streaming: true, upload: { concurrency: 8, partSize: 5_242_880 } }),
      'k',
      ['node_modules']
    );

    const objectKey = `octo/app/refs%2Fheads%2Ffeature/k/${VERSION}/cache.tar.zst`;
    expect(outcome).toEqual({
      kind: 'saved',
      s3: { objectKey, size: 'streamed-archive-bytes'.length, etag: '"streamed"' },
      transferMs: expect.any(Number) as unknown as number,
    });
    expect(uploadedBytes?.toString()).toBe('streamed-archive-bytes');
    expect(mockCreateArchive).not.toHaveBeenCalled();
    expect(mockGetArchiveSize).not.toHaveBeenCalled();
    expect(mockSha256File).not.toHaveBeenCalled();

    expect(mockFindTar).toHaveBeenCalled();
    const [command, stdio] = mockSpawnArchiveCommand.mock.calls[0];
    expect(command.tool).toBe('/usr/bin/tar');
    expect(stdio).toEqual(['ignore', 'pipe', 'pipe']);
    const [plan] = mockBuildCreateCommands.mock.calls[0];
    expect(plan).toMatchObject({
      archivePath: '-',
      workspace: '/ws',
      compression: 'zstd',
      windowLog: 30,
    });

    const call = mockCreateStreamUpload.mock.calls[0];
    expect(call[1]).toBe('bucket');
    expect(call[2]).toBe(objectKey);
    expect(call[4]).toEqual({ concurrency: 8, partSize: 5_242_880 });
    expect(call[5]).toEqual({
      ifNoneMatch: '*',
      metadata: {
        'cloud-cache-writer': expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown as string,
      },
    });
  });

  it('never lets the upload observe the body as complete when tar closes with a non-zero code', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      // tar produced some (truncated) output before failing; its stdout still reaches EOF.
      c.stdout.end(Buffer.from('partial-archive'));
      return 2;
    });
    const abort = jest.fn(async () => undefined);
    // A real Upload reads the body until it ends; actually consuming it here (rather than just
    // attaching a `finished()` listener nobody drives) is what would let a `sawEnd = true`
    // moment ever happen for a real, unread Transform, whose 'end' never fires without a reader.
    let sawEnd = false;
    // saveToS3Streaming only needs ONE of upload.done()/finalized to reject to return, so it can
    // return before done()'s own consumption of the body has actually finished draining. Capture
    // done()'s promise so the test can wait for it to fully settle before trusting `sawEnd`,
    // rather than relying on which of the two happens to settle first.
    let doneSettled: Promise<unknown> | undefined;
    mockCreateStreamUpload.mockImplementation((_client, _bucket, _key, body) => ({
      done: jest.fn(() => {
        const settled = (async () => {
          for await (const _chunk of body as Readable) {
            // Drain it, exactly as the real Upload would while buffering parts.
          }
          // Only reached if the body ended cleanly, without the destroy(err) the fix requires.
          sawEnd = true;
          return { ETag: '"should-not-be-committed"' };
        })();
        doneSettled = settled;
        return settled;
      }),
      abort,
    }));

    const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);
    await doneSettled?.catch(() => undefined);

    expect(sawEnd).toBe(false);
    expect(outcome.kind).toBe('error');
    const message = outcome.kind === 'error' ? outcome.error.message : '';
    expect(message).toContain('tar exited with code 2');
    expect(abort).toHaveBeenCalled();
  });

  it('does not spawn tar when the object already exists', async () => {
    const objectKey = put(FEATURE, 'k', 1);
    await expect(saveToS3(tier({ streaming: true }), 'k', ['node_modules'])).resolves.toEqual({
      kind: 'exists',
      s3: { objectKey, size: 101, etag: '"k"' },
    });
    expect(mockSpawnArchiveCommand).not.toHaveBeenCalled();
  });

  it('skips the If-None-Match condition once the tier has learned it is unsupported', async () => {
    storage.conditionalWriteUnsupported = true;
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('x'));
      return 0;
    });
    await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);
    const [, , , , , options] = mockCreateStreamUpload.mock.calls[0];
    expect(options).toEqual({ ifNoneMatch: undefined });
  });

  it('returns exists and logs when the server reports a 412 precondition failure', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    // Like the real Upload, which only sends the conditional PutObject/Complete once the body
    // has ended, read the whole body before the 412 arrives.
    mockCreateStreamUpload.mockImplementation((_client, _bucket, _key, body) => ({
      done: jest.fn(async () => {
        for await (const _chunk of body as Readable) {
          // Drain it.
        }
        throw Object.assign(new Error('At least one of the pre-conditions did not hold'), {
          name: 'PreconditionFailed',
          $metadata: { httpStatusCode: 412 },
        });
      }),
      abort: jest.fn(async () => undefined),
    }));

    const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);
    const objectKey = `octo/app/refs%2Fheads%2Ffeature/k/${VERSION}/cache.tar.zst`;
    expect(outcome).toEqual({
      kind: 'exists',
      s3: { objectKey, size: 'archive-body'.length, etag: undefined },
      transferMs: expect.any(Number) as unknown as number,
    });
    expect(mockInfo).toHaveBeenCalledWith(
      `Another job saved s3://bucket/${objectKey} first; keeping its cache.`
    );
    expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
  });

  it('falls back to a file-mode save, sending no condition, when the server rejects If-None-Match outright', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    mockCreateStreamUpload.mockReturnValue({
      done: jest.fn(async () => {
        throw Object.assign(new Error('Not Implemented'), {
          name: 'NotImplemented',
          $metadata: { httpStatusCode: 501 },
        });
      }),
      abort: jest.fn(async () => undefined),
    });

    const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);

    expect(outcome.kind).toBe('saved');
    expect(mockDebug).toHaveBeenCalledWith(expect.stringContaining('If-None-Match'));
    expect(storage.conditionalWriteUnsupported).toBe(true);
    // The fallback is a plain file-mode save: exactly one archive and one upload, unconditional.
    expect(mockCreateArchive).toHaveBeenCalledTimes(1);
    expect(mockUploadFile).toHaveBeenCalledTimes(1);
    expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
    const [, , , , , options] = mockUploadFile.mock.calls[0];
    expect(options).toEqual({ metadata: { 'cloud-cache-sha256': 'archive-sha256' } });
  });

  it('attaches the streamed archive sha256 and user metadata after a successful upload', async () => {
    const archiveBody = Buffer.from('streamed-archive-bytes');
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(archiveBody);
      return 0;
    });

    const outcome = await saveToS3(tier({ streaming: true, metadata: { team: 'x' } }), 'k', [
      'node_modules',
    ]);

    expect(outcome.kind).toBe('saved');
    expect(mockReplaceObjectMetadata).toHaveBeenCalledWith(
      expect.anything(),
      'bucket',
      expect.stringContaining('cache.tar.zst'),
      {
        team: 'x',
        'cloud-cache-sha256': crypto.createHash('sha256').update(archiveBody).digest('hex'),
      },
      // The ETag the upload just wrote, so the copy cannot stamp another writer's body.
      { ifMatch: '"streamed"' }
    );
  });

  it('reports the ETag the metadata copy produced, which supersedes the upload one', async () => {
    // Forces the copy path (rather than the default tag) so this test can exercise it in
    // isolation: tagging is covered separately above.
    storage.conditionalWriteUnsupported = true;
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    mockReplaceObjectMetadata.mockResolvedValue({ etag: '"copied"' });

    const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);

    expect(outcome).toMatchObject({ kind: 'saved', s3: { etag: '"copied"' } });
  });

  describe('on GCS', () => {
    // GCS has no tagging API, so the checksum goes on by the copy.
    const gcs = () =>
      ({
        ...storage,
        providerConfig: { ...storage.providerConfig, provider: 'gcs' },
        objectTaggingUnsupported: true,
      }) as StorageContext;
    const uploadReturning = (result: { ETag?: string; VersionId?: string }) =>
      mockCreateStreamUpload.mockImplementation(() => ({
        done: jest.fn(async () => result),
        abort: jest.fn(async () => undefined),
      }));

    beforeEach(() => {
      mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
      mockWaitForExit.mockImplementation(async (c) => {
        c.stdout.end(Buffer.from('archive-body'));
        return 0;
      });
    });

    it('pins the copy to the generation of a multipart upload, not to its ETag', async () => {
      uploadReturning({ ETag: '"0123456789abcdef0123456789abcdef-3"', VersionId: '17' });

      const outcome = await saveToS3(tier({ storage: gcs(), streaming: true }), 'k', [
        'node_modules',
      ]);

      expect(outcome.kind).toBe('saved');
      const [, , , , guard] = mockReplaceObjectMetadata.mock.calls[0];
      expect(guard).toEqual({ versionId: '17' });
    });

    it('pins a single-part upload to its generation too', async () => {
      uploadReturning({ ETag: '"0123456789abcdef0123456789abcdef"', VersionId: '18' });

      await saveToS3(tier({ storage: gcs(), streaming: true }), 'k', ['node_modules']);

      const [, , , , guard] = mockReplaceObjectMetadata.mock.calls[0];
      expect(guard).toEqual({ versionId: '18' });
    });

    it('pins the copy to the generation when the upload reports no ETag', async () => {
      uploadReturning({ VersionId: '19' });

      await saveToS3(tier({ storage: gcs(), streaming: true }), 'k', ['node_modules']);

      const [, , , , guard] = mockReplaceObjectMetadata.mock.calls[0];
      expect(guard).toEqual({ versionId: '19' });
    });

    it('keeps no checksum when the upload reports no ETag and no generation', async () => {
      uploadReturning({});

      const outcome = await saveToS3(tier({ storage: gcs(), streaming: true }), 'k', [
        'node_modules',
      ]);

      expect(outcome.kind).toBe('saved');
      expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
      expect(mockWarning).toHaveBeenCalledWith(
        expect.stringContaining(
          'without a checksum: the upload reported no ETag'
        ) as unknown as string
      );
    });

    it('keeps no checksum when a multipart upload reports no generation', async () => {
      uploadReturning({ ETag: '"0123456789abcdef0123456789abcdef-3"' });

      const outcome = await saveToS3(tier({ storage: gcs(), streaming: true }), 'k', [
        'node_modules',
      ]);

      expect(outcome).toMatchObject({
        kind: 'saved',
        s3: { etag: '"0123456789abcdef0123456789abcdef-3"' },
      });
      expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
      expect(mockWarning).toHaveBeenCalledWith(
        expect.stringContaining('without a checksum') as unknown as string
      );
    });
  });

  it('skips the metadata copy, and warns, for an archive over the 5 GiB copy limit', async () => {
    // Forces the copy path (rather than the default tag) so this test can exercise it in
    // isolation: tagging is covered separately above.
    storage.conditionalWriteUnsupported = true;
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('x'));
      return 0;
    });
    // A real 5 GiB stream is not worth producing: only the reported count drives the decision.
    mockCreateByteCounter.mockImplementation(() => ({
      ...realByteCounter(),
      count: () => 5 * 1024 * 1024 * 1024 + 1,
    }));

    const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);

    expect(outcome).toMatchObject({ kind: 'saved', s3: { etag: '"streamed"' } });
    expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
    const objectKey = `octo/app/refs%2Fheads%2Ffeature/k/${VERSION}/cache.tar.zst`;
    expect(mockWarning).toHaveBeenCalledWith(
      `Saved s3://bucket/${objectKey} but could not attach metadata: archives over 5 GiB cannot be copied in one request.`
    );
  });

  it('keeps the save successful and warns when the metadata copy fails', async () => {
    // Forces the copy path (rather than the default tag) so this test can exercise it in
    // isolation: tagging is covered separately above.
    storage.conditionalWriteUnsupported = true;
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    mockReplaceObjectMetadata.mockRejectedValueOnce(new Error('NotImplemented'));

    const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);

    expect(outcome).toMatchObject({ kind: 'saved', s3: { etag: '"streamed"' } });
    expect(mockWarning).toHaveBeenCalledWith(
      expect.stringMatching(
        /^Saved s3:\/\/bucket\/.* but could not attach metadata: NotImplemented$/
      )
    );
  });

  it('keeps the save successful and warns when the metadata copy gets a 412', async () => {
    // Forces the copy path (rather than the default tag) so this test can exercise it in
    // isolation: tagging is covered separately above.
    storage.conditionalWriteUnsupported = true;
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    mockReplaceObjectMetadata.mockRejectedValueOnce(
      Object.assign(new Error('At least one of the pre-conditions did not hold'), {
        name: 'PreconditionFailed',
        $metadata: { httpStatusCode: 412 },
      })
    );

    const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);

    expect(outcome).toMatchObject({ kind: 'saved', s3: { etag: '"streamed"' } });
    expect(mockWarning).toHaveBeenCalledWith(
      expect.stringMatching(/but could not attach metadata: At least one of the pre-conditions/)
    );
  });

  it('passes the encoded tags to the streaming upload', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('x'));
      return 0;
    });
    await saveToS3(tier({ streaming: true, tags: [{ Key: 'repo', Value: 'acme/app' }] }), 'k', [
      'node_modules',
    ]);
    const [, , , , , options] = mockCreateStreamUpload.mock.calls[0];
    expect(options).toEqual({
      ifNoneMatch: '*',
      tagging: 'repo=acme%2Fapp',
      metadata: {
        'cloud-cache-writer': expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown as string,
      },
    });
  });

  it('falls back to a file-mode save without tags when the streamed upload server rejects tagging', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    mockCreateStreamUpload.mockReturnValue({
      done: jest.fn(async () => {
        throw Object.assign(new Error('NotImplemented'), {
          name: 'NotImplemented',
          $metadata: { httpStatusCode: 501 },
        });
      }),
      abort: jest.fn(async () => undefined),
    });

    const outcome = await saveToS3(
      tier({ streaming: true, tags: [{ Key: 'a', Value: 'b' }] }),
      'k',
      ['node_modules']
    );

    expect(outcome.kind).toBe('saved');
    expect(storage.objectTaggingUnsupported).toBe(true);
    expect(storage.conditionalWriteUnsupported).toBeUndefined();
    expect(mockWarning).toHaveBeenCalledWith(
      's3://bucket could not store object tags (NotImplemented); saved without them.'
    );
    expect(mockUploadFile).toHaveBeenCalledTimes(1);
    expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
    const [, , , , , options] = mockUploadFile.mock.calls[0];
    expect(options).toEqual({
      metadata: { 'cloud-cache-sha256': 'archive-sha256' },
      ifNoneMatch: '*',
    });
  });

  it('falls back to a file-mode save that keeps the condition when the streamed write gets a 409', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    mockCreateStreamUpload.mockImplementation((_client, _bucket, _key, body) => ({
      done: jest.fn(async () => {
        for await (const _chunk of body as Readable) {
          // Drain it, as the real Upload does before sending the conditional write.
        }
        throw conditionalConflict();
      }),
      abort: jest.fn(async () => undefined),
    }));

    const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);

    expect(outcome).toMatchObject({ kind: 'saved', s3: { etag: '"new"' } });
    expect(storage.conditionalWriteUnsupported).toBeUndefined();
    expect(mockCreateArchive).toHaveBeenCalledTimes(1);
    expect(mockUploadFile).toHaveBeenCalledTimes(1);
    expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
    const [, , , , , options] = mockUploadFile.mock.calls[0];
    expect(options).toEqual({
      metadata: { 'cloud-cache-sha256': 'archive-sha256' },
      ifNoneMatch: '*',
    });
  });

  it('passes the 128 MiB zstd window to the streaming plan when the memory is too low', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    mockCreateStreamUpload.mockImplementation((_client, _bucket, _key, body) => ({
      done: jest.fn(async () => {
        for await (const _chunk of body as Readable) {
          // Drain it, as the real Upload does.
        }
        return { ETag: '"streamed"' };
      }),
      abort: jest.fn(async () => undefined),
    }));

    await saveToS3(tier({ streaming: true, windowMemory: () => 1 * GiB }), 'k', ['node_modules']);

    const [plan] = mockBuildCreateCommands.mock.calls[0];
    expect(plan).toMatchObject({ archivePath: '-', windowLog: 27 });
    expect(windowLines()).toHaveLength(1);
  });

  it('uses the same zstd window, and logs it once, when a streamed save falls back to a file', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    mockCreateStreamUpload.mockImplementation((_client, _bucket, _key, body) => ({
      done: jest.fn(async () => {
        for await (const _chunk of body as Readable) {
          // Drain it, as the real Upload does before sending the conditional write.
        }
        throw conditionalConflict();
      }),
      abort: jest.fn(async () => undefined),
    }));
    // The memory changes after the first read: a second read would pick the other window.
    const memory = jest
      .fn<() => number>()
      .mockReturnValueOnce(1 * GiB)
      .mockReturnValue(16 * GiB);

    const outcome = await saveToS3(tier({ streaming: true, windowMemory: memory }), 'k', [
      'node_modules',
    ]);

    expect(outcome).toMatchObject({ kind: 'saved' });
    expect(memory).toHaveBeenCalledTimes(1);
    expect(mockBuildCreateCommands.mock.calls[0][0]).toMatchObject({ windowLog: 27 });
    expect(mockCreateArchive).toHaveBeenCalledTimes(1);
    expect(mockCreateArchive.mock.calls[0][5]).toBe(27);
    expect(windowLines()).toHaveLength(1);
  });

  it('does not retry again when the file-mode fallback after a streamed 409 conflicts too', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    mockCreateStreamUpload.mockImplementation((_client, _bucket, _key, body) => ({
      done: jest.fn(async () => {
        for await (const _chunk of body as Readable) {
          // Drain it.
        }
        throw conditionalConflict();
      }),
      abort: jest.fn(async () => undefined),
    }));
    mockUploadFile.mockRejectedValue(conditionalConflict());

    const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);

    expect(outcome.kind).toBe('error');
    expect(mockUploadFile).toHaveBeenCalledTimes(1);
  });

  it("includes tar's stderr tail in the error and kills tar when tar exits non-zero", async () => {
    let child: FakeChild | undefined;
    mockSpawnArchiveCommand.mockImplementation(() => {
      child = makeFakeChild();
      return child;
    });
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end();
      return 2;
    });
    mockCaptureStderrTail.mockReturnValue({
      lines: () => ['tar: short write', 'tar: error exit delayed from previous errors'],
    });
    // Stands in for lib-storage: done() stays pending until abort() is called, then rejects.
    let rejectDone: (err: Error) => void = () => undefined;
    const abort = jest.fn(async () => rejectDone(new Error('Upload aborted.')));
    mockCreateStreamUpload.mockReturnValue({
      done: jest.fn(
        () =>
          new Promise<{ ETag?: string }>((_resolve, reject) => {
            rejectDone = reject;
          })
      ),
      abort,
    });

    const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);
    expect(outcome.kind).toBe('error');
    const message = outcome.kind === 'error' ? outcome.error.message : '';
    expect(message).toContain('tar exited with code 2');
    expect(message).toContain('tar: short write');
    expect(message).toContain('tar: error exit delayed from previous errors');
    expect(abort).toHaveBeenCalled();
    expect(mockKillIfRunning).toHaveBeenCalledWith(child);
  });

  it('falls back to file mode when BSD tar and zstd on Windows would be needed', async () => {
    mockUsesSeparateZstd.mockReturnValue(true);
    const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);
    expect(outcome.kind).toBe('saved');
    expect(mockCreateArchive).toHaveBeenCalled();
    expect(mockSpawnArchiveCommand).not.toHaveBeenCalled();
    expect(mockInfo).toHaveBeenCalledWith(
      'Streaming is not supported with BSD tar and zstd on Windows; using a temporary archive file.'
    );
    expect(mockUsesSeparateZstd).toHaveBeenCalledWith({
      tar: { path: '/usr/bin/tar', flavor: 'gnu' },
      platform: process.platform,
      compression: 'zstd',
    });
  });

  it('leaves no unhandled rejection when something throws synchronously right after spawning tar', async () => {
    const onUnhandledRejection = jest.fn();
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      let child: FakeChild | undefined;
      mockSpawnArchiveCommand.mockImplementation(() => {
        child = makeFakeChild();
        return child;
      });
      // tar itself would exit fine, but nothing ever awaits that outcome on this path: the
      // throw below happens before createStreamUpload's caller ever reaches the inner try.
      mockWaitForExit.mockImplementation(async (c) => {
        c.stdout.end(Buffer.from('x'));
        return 2;
      });
      mockCreateStreamUpload.mockImplementation(() => {
        throw new Error('invalid upload configuration');
      });

      const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);

      expect(outcome.kind).toBe('error');
      const message = outcome.kind === 'error' ? outcome.error.message : '';
      expect(message).toContain('invalid upload configuration');
      expect(mockKillIfRunning).toHaveBeenCalledWith(child);

      // Give the orphaned `finalized` promise (driven by tar's mocked non-zero exit) a chance
      // to actually settle and, if unhandled, surface as an 'unhandledRejection' event before
      // asserting that it did not.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(onUnhandledRejection).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });

  /**
   * saveToS3 sends one HeadObject before it uploads (the "already saved?" check, which must find
   * nothing here) and attachStreamedChecksum sends a second one after the tag, to prove the
   * object still holds this upload. This answers the first with null and the second with `etag`.
   */
  const headAfterTagReturns = (etag: string | undefined): void => {
    let calls = 0;
    mockCheckObjectExists.mockImplementation(async (_client, _bucket, key) => {
      calls += 1;
      return calls === 1 ? null : { key, size: 12, etag };
    });
  };

  it('attaches the checksum with a tag instead of copying the object', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    headAfterTagReturns('"streamed"');
    const outcome = await saveToS3(
      tier({ streaming: true, tags: [{ Key: 'team', Value: 'platform' }] }),
      'k',
      ['node_modules']
    );
    expect(outcome.kind).toBe('saved');
    expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
    const [, bucket, key, tags] = mockPutObjectTags.mock.calls[0];
    expect(bucket).toBe('bucket');
    expect(key).toContain('cache.tar.zst');
    expect(tags).toEqual([
      { Key: 'team', Value: 'platform' },
      { Key: 'cloud-cache-sha256', Value: expect.any(String) as unknown as string },
    ]);
    expect(mockPutObjectTags).toHaveBeenCalledTimes(1);
  });

  it('removes the checksum tag, and does not copy, when another job replaced the object', async () => {
    // The ownership window the ETag-guarded copy used to close: a provider that accepts
    // `If-None-Match` and ignores it (Google Cloud Storage) never sets
    // conditionalWriteUnsupported, so the condition alone does not prove this job owns the
    // object. A checksum left on another job's bytes would fail a later, perfectly good restore.
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    headAfterTagReturns('"someone-else"');
    const outcome = await saveToS3(
      tier({ streaming: true, tags: [{ Key: 'team', Value: 'platform' }] }),
      'k',
      ['node_modules']
    );
    expect(outcome.kind).toBe('saved');
    expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
    expect(mockPutObjectTags).toHaveBeenCalledTimes(2);
    // The rewrite puts back the user's tags alone, without the reserved checksum tag.
    expect(mockPutObjectTags.mock.calls[1][3]).toEqual([{ Key: 'team', Value: 'platform' }]);
    expect(mockWarning).toHaveBeenCalledWith(
      expect.stringContaining('replaced s3://bucket/') as unknown as string
    );
  });

  it('removes the checksum tag, then copies, when the HeadObject after the tag fails', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    let calls = 0;
    mockCheckObjectExists.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return null;
      }
      throw new Error('head blocked');
    });
    const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);
    expect(outcome.kind).toBe('saved');
    expect(mockPutObjectTags).toHaveBeenCalledTimes(2);
    // No user tags: the rewrite is an empty tag set.
    expect(mockPutObjectTags.mock.calls[1][3]).toEqual([]);
    expect(mockReplaceObjectMetadata).toHaveBeenCalled();
  });

  it('removes the checksum tag, then copies, when the HeadObject after the tag finds nothing', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    // Both HEADs find nothing: the first is the "already saved?" check, the second the
    // ownership check after the tag.
    mockCheckObjectExists.mockResolvedValue(null);
    const outcome = await saveToS3(
      tier({ streaming: true, tags: [{ Key: 'team', Value: 'platform' }] }),
      'k',
      ['node_modules']
    );
    expect(outcome.kind).toBe('saved');
    expect(mockPutObjectTags).toHaveBeenCalledTimes(2);
    expect(mockPutObjectTags.mock.calls[1][3]).toEqual([{ Key: 'team', Value: 'platform' }]);
    const [, , , metadata, guard] = mockReplaceObjectMetadata.mock.calls[0];
    expect(metadata).toEqual({ 'cloud-cache-sha256': expect.any(String) as unknown as string });
    expect(guard).toEqual({ ifMatch: '"streamed"' });
  });

  it('warns, and still copies, when the tag cannot be removed after an unconfirmed check', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    mockCheckObjectExists.mockResolvedValue(null);
    mockPutObjectTags
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('tag rewrite blocked'));
    const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);
    expect(outcome.kind).toBe('saved');
    expect(mockWarning).toHaveBeenCalledWith(
      expect.stringContaining("Could not remove this save's checksum tag") as unknown as string
    );
    expect(mockReplaceObjectMetadata).toHaveBeenCalled();
  });

  /**
   * The upload answers with `uploadEtag` (none when undefined), and the HEAD after the tag
   * answers with `head`, built from the writer id that the upload sent in its metadata. `head`
   * can also be 'throws', for a HEAD that fails.
   */
  const streamedSave = (
    uploadEtag: string | undefined,
    head: ((writerId: string | undefined) => Partial<CacheObjectMetadata>) | 'throws'
  ): void => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    let writerId: string | undefined;
    mockCreateStreamUpload.mockImplementation((_client, _bucket, _key, _body, _transfer, opts) => {
      writerId = opts?.metadata?.['cloud-cache-writer'];
      return {
        done: jest.fn(async () => (uploadEtag === undefined ? {} : { ETag: uploadEtag })),
        abort: jest.fn(async () => undefined),
      };
    });
    let calls = 0;
    mockCheckObjectExists.mockImplementation(async (_client, _bucket, key) => {
      calls += 1;
      if (calls === 1) {
        return null;
      }
      if (head === 'throws') {
        throw new Error('head blocked');
      }
      return { key, size: 12, ...head(writerId) };
    });
  };

  const noChecksumWarning = expect.stringContaining(
    'without a checksum: the upload reported no ETag'
  ) as unknown as string;

  describe('when the upload reports no ETag', () => {
    it.each([
      ['the server does not support conditional writes', { conditional: false, metadata: {} }],
      ['user metadata is set', { conditional: true, metadata: { team: 'build' } }],
    ])('keeps no checksum, and does not copy, when %s', async (_name, setup) => {
      // These saves go straight to the copy. Without an ETag, nothing guards it.
      storage.conditionalWriteUnsupported = !setup.conditional;
      streamedSave(undefined, () => ({}));
      const outcome = await saveToS3(tier({ streaming: true, metadata: setup.metadata }), 'k', [
        'node_modules',
      ]);
      expect(outcome.kind).toBe('saved');
      expect(mockPutObjectTags).not.toHaveBeenCalled();
      expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
      expect(mockWarning).toHaveBeenCalledWith(noChecksumWarning);
    });

    it('keeps the tag when the writer metadata matches this save', async () => {
      streamedSave(undefined, (writerId) => ({
        etag: '"any"',
        metadata: { 'cloud-cache-writer': writerId ?? '' },
      }));
      const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);
      expect(outcome.kind).toBe('saved');
      expect(mockPutObjectTags).toHaveBeenCalledTimes(1);
      expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
      expect(mockWarning).not.toHaveBeenCalled();
    });

    it('removes the tag, warns, and does not copy, when another save wrote the object', async () => {
      streamedSave(undefined, () => ({ metadata: { 'cloud-cache-writer': 'another-save' } }));
      const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);
      expect(outcome.kind).toBe('saved');
      expect(mockPutObjectTags).toHaveBeenCalledTimes(2);
      expect(mockPutObjectTags.mock.calls[1][3]).toEqual([]);
      expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
      expect(mockWarning).toHaveBeenCalledWith(
        expect.stringContaining('replaced s3://bucket/') as unknown as string
      );
    });

    it('removes the tag, and keeps no checksum, when the HEAD returns no writer metadata', async () => {
      // Without an upload ETag, nothing can guard a copy: it could put this save's checksum on
      // the bytes of another job.
      streamedSave(undefined, () => ({ etag: '"any"' }));
      const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);
      expect(outcome.kind).toBe('saved');
      expect(mockPutObjectTags).toHaveBeenCalledTimes(2);
      expect(mockPutObjectTags.mock.calls[1][3]).toEqual([]);
      expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
      expect(mockWarning).toHaveBeenCalledWith(noChecksumWarning);
    });

    it('removes the tag, and keeps no checksum, when the HEAD after the tag fails', async () => {
      streamedSave(undefined, 'throws');
      const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);
      expect(outcome.kind).toBe('saved');
      expect(mockPutObjectTags).toHaveBeenCalledTimes(2);
      expect(mockPutObjectTags.mock.calls[1][3]).toEqual([]);
      expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
      expect(mockWarning).toHaveBeenCalledWith(noChecksumWarning);
    });

    it('keeps no checksum, and does not copy, when the tag write fails', async () => {
      streamedSave(undefined, () => ({}));
      mockPutObjectTags.mockRejectedValueOnce(new Error('tagging blocked'));
      const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);
      expect(outcome.kind).toBe('saved');
      expect(mockPutObjectTags).toHaveBeenCalledTimes(1);
      expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
      expect(mockWarning).toHaveBeenCalledWith(noChecksumWarning);
    });
  });

  describe('when the upload reports an ETag and the HEAD does not', () => {
    it('keeps the tag when the writer metadata matches this save', async () => {
      streamedSave('"streamed"', (writerId) => ({
        metadata: { 'cloud-cache-writer': writerId ?? '' },
      }));
      const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);
      expect(outcome.kind).toBe('saved');
      expect(mockPutObjectTags).toHaveBeenCalledTimes(1);
      expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
      expect(mockWarning).not.toHaveBeenCalled();
    });

    it('removes the tag, warns, and does not copy, when another save wrote the object', async () => {
      streamedSave('"streamed"', () => ({ metadata: { 'cloud-cache-writer': 'another-save' } }));
      const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);
      expect(outcome.kind).toBe('saved');
      expect(mockPutObjectTags).toHaveBeenCalledTimes(2);
      expect(mockReplaceObjectMetadata).not.toHaveBeenCalled();
      expect(mockWarning).toHaveBeenCalledWith(
        expect.stringContaining('replaced s3://bucket/') as unknown as string
      );
    });

    it('removes the tag, then uses the ETag-guarded copy, when the HEAD has no writer metadata', async () => {
      streamedSave('"streamed"', () => ({}));
      const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);
      expect(outcome.kind).toBe('saved');
      expect(mockPutObjectTags).toHaveBeenCalledTimes(2);
      expect(mockReplaceObjectMetadata.mock.calls[0][4]).toEqual({ ifMatch: '"streamed"' });
    });
  });

  it('warns that a checksum tag may remain when its removal fails and the guarded copy gets a 412', async () => {
    streamedSave('"streamed"', () => ({}));
    mockPutObjectTags
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('tag rewrite blocked'));
    mockReplaceObjectMetadata.mockRejectedValue(
      Object.assign(new Error('At least one of the pre-conditions you specified did not hold'), {
        name: 'PreconditionFailed',
        $metadata: { httpStatusCode: 412 },
      })
    );
    const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);
    expect(outcome.kind).toBe('saved');
    expect(mockWarning).toHaveBeenCalledWith(
      expect.stringContaining(
        "This save's checksum tag may remain on s3://bucket/"
      ) as unknown as string
    );
  });

  it('does not warn about a remaining tag when the removal worked and the copy gets a 412', async () => {
    streamedSave('"streamed"', () => ({}));
    mockReplaceObjectMetadata.mockRejectedValue(
      Object.assign(new Error('precondition'), {
        name: 'PreconditionFailed',
        $metadata: { httpStatusCode: 412 },
      })
    );
    await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);
    expect(mockWarning).not.toHaveBeenCalledWith(
      expect.stringContaining('may remain') as unknown as string
    );
  });

  it('copies instead of tagging when user metadata is configured', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    await saveToS3(tier({ streaming: true, metadata: { team: 'platform' } }), 'k', [
      'node_modules',
    ]);
    expect(mockPutObjectTags).not.toHaveBeenCalled();
    expect(mockReplaceObjectMetadata).toHaveBeenCalled();
    // No tag, so no ownership check, so no writer id on the object.
    expect(mockCreateStreamUpload.mock.calls[0][5]?.metadata).toBeUndefined();
  });

  it('copies instead of tagging when the tier cannot use the conditional create', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    const t = tier({ streaming: true });
    t.storage.conditionalWriteUnsupported = true;
    await saveToS3(t, 'k', ['node_modules']);
    expect(mockPutObjectTags).not.toHaveBeenCalled();
    expect(mockReplaceObjectMetadata).toHaveBeenCalled();
    expect(mockCreateStreamUpload.mock.calls[0][5]?.metadata).toBeUndefined();
  });

  it('falls back to the copy, and remembers, when the server has no tagging API', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    const t = tier({ streaming: true });
    mockPutObjectTags.mockRejectedValueOnce(
      Object.assign(new Error('NotImplemented'), {
        name: 'NotImplemented',
        $metadata: { httpStatusCode: 501 },
      })
    );
    await saveToS3(t, 'k', ['node_modules']);
    expect(mockReplaceObjectMetadata).toHaveBeenCalled();
    expect(t.storage.objectTaggingUnsupported).toBe(true);
  });

  it('names the missing permission when the tag is denied, then copies', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    const t = tier({ streaming: true });
    mockPutObjectTags.mockRejectedValueOnce(
      Object.assign(new Error('not authorized to perform: s3:PutObjectTagging'), {
        name: 'AccessDenied',
        $metadata: { httpStatusCode: 403 },
      })
    );
    await saveToS3(t, 'k', ['node_modules']);
    expect(mockInfo).toHaveBeenCalledWith(
      expect.stringContaining('Grant s3:PutObjectTagging to skip the copy')
    );
    expect(mockReplaceObjectMetadata).toHaveBeenCalled();
    expect(t.storage.objectTaggingUnsupported).toBeFalsy();
  });

  it('still succeeds, with a warning, when neither the tag nor the copy can be attached', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    // A generic failure whose message happens to mention "tagging" (an AccessDenied on
    // s3:PutObjectTagging, say) must not be read as "the server has no tagging API": that would
    // silently drop the user's own tags from every later upload in the run.
    const t = tier({ streaming: true });
    mockPutObjectTags.mockRejectedValue(new Error('tagging blocked'));
    mockReplaceObjectMetadata.mockRejectedValue(new Error('copy blocked'));
    const outcome = await saveToS3(t, 'k', ['node_modules']);
    expect(outcome.kind).toBe('saved');
    expect(mockWarning).toHaveBeenCalledWith(expect.stringContaining('could not attach metadata'));
    expect(t.storage.objectTaggingUnsupported).toBeFalsy();
  });
});

/**
 * A fake tar closer to a real ChildProcess than makeFakeChild: its close (what waitForExit
 * waits for) only happens once it has been killed AND its stdout stream has closed, exactly
 * like Node's 'close' event, which waits for the stdio streams. Paired with the real, bounded
 * waitForExitAfterKill (5 s), so a failure path that waits on something that can never settle
 * shows up as elapsed time instead of hanging the test.
 */
function useRealisticTar(): { child: () => FakeChild | undefined } {
  let child: FakeChild | undefined;
  let killed = false;
  let onKill: () => void = () => undefined;
  mockSpawnArchiveCommand.mockImplementation(() => {
    child = makeFakeChild();
    child.kill = jest.fn(() => {
      killed = true;
      onKill();
    });
    return child;
  });
  mockWaitForExit.mockImplementation(
    (c) =>
      new Promise<number>((_resolve, reject) => {
        let stdoutClosed = false;
        const settle = () => {
          if (killed && stdoutClosed) {
            reject(new Error('tar was terminated by signal SIGTERM'));
          }
        };
        onKill = settle;
        c.stdout.on('close', () => {
          stdoutClosed = true;
          settle();
        });
      })
  );
  mockKillIfRunning.mockImplementation((c) => {
    if (!killed) {
      c.kill();
    }
  });
  mockWaitForExitAfterKill.mockImplementation(async (c, settle) => {
    mockKillIfRunning(c);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        settle.then(
          () => undefined,
          () => undefined
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 5000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  });
  return { child: () => child };
}

describe('saveToS3 streaming failure timing', () => {
  it('settles quickly when the upload stops reading the body and then rejects', async () => {
    const tar = useRealisticTar();
    const waitForClose = mockWaitForExit.getMockImplementation() as (
      c: FakeChild
    ) => Promise<number>;
    mockWaitForExit.mockImplementationOnce((c) => {
      // More than the pipe's buffers hold, so tar's stdout is left paused with data buffered.
      c.stdout.write(Buffer.alloc(1024 * 1024, 't'));
      return waitForClose(c);
    });
    mockCreateStreamUpload.mockReturnValue({
      done: jest.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw Object.assign(new Error('Access Denied'), { name: 'AccessDenied' });
      }),
      abort: jest.fn(async () => undefined),
    });

    const started = Date.now();
    const outcome = await saveToS3(tier({ streaming: true }), 'k', ['node_modules']);
    const elapsed = Date.now() - started;

    expect(outcome.kind).toBe('error');
    expect(outcome.kind === 'error' ? outcome.error.message : '').toContain('Access Denied');
    expect(tar.child()?.kill).toHaveBeenCalled();
    expect(elapsed).toBeLessThan(2000);
  }, 20_000);
});

describe('windowMemory', () => {
  it('is the total memory without a container limit, as on macOS', () => {
    // A darwin runner: 7 GiB total, no cgroup limit. The free memory is not an input.
    expect(windowMemory(7 * GiB, 0)).toBe(7 * GiB);
  });

  it('is the container limit when it is lower than the total memory', () => {
    expect(windowMemory(16 * GiB, 1 * GiB)).toBe(1 * GiB);
  });

  it('ignores a "no limit" value that is larger than the total memory', () => {
    expect(windowMemory(8 * GiB, Number.MAX_SAFE_INTEGER)).toBe(8 * GiB);
  });
});

describe('capUploadPartSize', () => {
  const MiB = 1024 * 1024;
  const emulator = { provider: 'aws-emulator', maxPartSize: 16 * MiB } as const;

  it('keeps the part size for a provider with no limit', () => {
    expect(capUploadPartSize(64 * MiB, { provider: 'aws' })).toBe(64 * MiB);
  });

  it('keeps a part size at or below the limit', () => {
    expect(capUploadPartSize(16 * MiB, emulator, true)).toBe(16 * MiB);
    expect(mockWarning).not.toHaveBeenCalled();
  });

  it('caps the default part size with no warning', () => {
    expect(capUploadPartSize(64 * MiB, emulator)).toBe(16 * MiB);
    expect(mockWarning).not.toHaveBeenCalled();
  });

  it('caps an upload-chunk-size that the workflow set, with a warning', () => {
    expect(capUploadPartSize(32 * MiB, emulator, true)).toBe(16 * MiB);
    expect(mockWarning).toHaveBeenCalledWith(
      expect.stringContaining('provider "aws-emulator" accepts in one request')
    );
  });
});

describe('usableMemory', () => {
  const GiB = 1024 * 1024 * 1024;
  it('uses the free memory without a container limit', () => {
    expect(usableMemory(8 * GiB, 0, GiB)).toBe(8 * GiB);
  });
  it('uses what is left of a container limit when that is lower', () => {
    expect(usableMemory(30 * GiB, 4 * GiB, GiB)).toBe(3 * GiB);
  });
  it('uses the free memory when it is lower than a container limit', () => {
    expect(usableMemory(2 * GiB, 16 * GiB, GiB)).toBe(2 * GiB);
  });
  it('never returns less than 0', () => {
    expect(usableMemory(2 * GiB, GiB, 2 * GiB)).toBe(0);
  });
});

describe('restoreFromS3 parallel download', () => {
  const MiB = 1024 * 1024;
  // 20 MiB + 1 byte: three 8 MiB parts, so the object is larger than one part.
  const large = (): string => {
    const objectKey = put(FEATURE, 'k', 1);
    objects.set(objectKey, {
      ...(objects.get(objectKey) as { size: number; lastModified: Date; etag: string }),
      size: 20 * MiB + 1,
    });
    return objectKey;
  };

  it('downloads a large object in ranged parts, with the tier settings and stream retries', async () => {
    const objectKey = large();
    mockDownloadFileInParts.mockResolvedValue({
      metadata: { 'cloud-cache-sha256': 'good-hash' },
      parts: 3,
    });
    mockSha256File.mockResolvedValue('good-hash');
    const outcome = await restoreFromS3(tier({ streamRetries: 2 }), 'k', [], false);
    expect(outcome).toMatchObject({ kind: 'hit', matchedKey: 'k', downloadParts: 3 });
    const [, bucket, key, target, options] = mockDownloadFileInParts.mock.calls[0];
    expect([bucket, key, path.basename(target)]).toEqual(['bucket', objectKey, 'cache.tar.zst']);
    expect(options).toEqual({ size: 20 * MiB + 1, partSize: 8 * MiB, concurrency: 8, retries: 2 });
    expect(mockDownloadFile).not.toHaveBeenCalled();
    expect(mockExtractArchive).toHaveBeenCalledWith(target, zstd, '/ws');
    expect(mockInfo).toHaveBeenCalledWith(
      'Downloading 20.00 MB in 3 parts of 8.00 MB, 3 at a time'
    );
  });

  it('uses one request, and reports one part, for an object no larger than a part', async () => {
    put(FEATURE, 'k', 1);
    const outcome = await restoreFromS3(tier(), 'k', [], false);
    expect(outcome).toMatchObject({ kind: 'hit', downloadParts: 1 });
    expect(mockDownloadFileInParts).not.toHaveBeenCalled();
    expect(mockDownloadFile).toHaveBeenCalledTimes(1);
    expect(mockInfo).not.toHaveBeenCalledWith(expect.stringContaining('parts of'));
  });

  it('uses one request when download-concurrency is 1', async () => {
    large();
    const outcome = await restoreFromS3(
      tier({ download: { concurrency: 1, partSize: 8 * MiB } }),
      'k',
      [],
      false
    );
    expect(outcome).toMatchObject({ kind: 'hit', downloadParts: 1 });
    expect(mockDownloadFileInParts).not.toHaveBeenCalled();
    expect(mockDownloadFile).toHaveBeenCalledTimes(1);
  });

  it('bounds the tuned concurrency by the memory that the process can use', async () => {
    mockGetArchiveSize.mockReturnValue(2 * 1024 * MiB);
    await saveToS3(tier({ tuning: noExplicit, memory: () => 256 * MiB }), 'k', ['node_modules']);
    const [, , , , settings] = mockUploadFile.mock.calls[0];
    // 64 MiB budget / 32 MiB parts = 2 parts, one of them read ahead.
    expect(settings).toEqual({ concurrency: 1, partSize: 32 * MiB });
  });

  const noExplicit = {
    uploadConcurrency: false,
    uploadChunkSize: false,
    downloadConcurrency: false,
    downloadChunkSize: false,
  };

  it('selects the part size and the concurrency from the object size with auto tuning', async () => {
    large();
    mockDownloadFileInParts.mockResolvedValue({
      metadata: { 'cloud-cache-sha256': 'good-hash' },
      parts: 2,
    });
    mockSha256File.mockResolvedValue('good-hash');
    await restoreFromS3(tier({ tuning: noExplicit }), 'k', [], false);
    const [, , , , options] = mockDownloadFileInParts.mock.calls[0];
    expect(options).toMatchObject({ size: 20 * MiB + 1, partSize: 16 * MiB, concurrency: 2 });
    expect(mockInfo).toHaveBeenCalledWith(
      'Transfer tuning: auto selected 2 x 16 MiB for the download of 20 MiB'
    );
  });

  it('keeps an explicit download-concurrency with auto tuning', async () => {
    large();
    mockDownloadFileInParts.mockResolvedValue({
      metadata: { 'cloud-cache-sha256': 'good-hash' },
      parts: 2,
    });
    mockSha256File.mockResolvedValue('good-hash');
    await restoreFromS3(
      tier({
        download: { concurrency: 5, partSize: 8 * MiB },
        tuning: { ...noExplicit, downloadConcurrency: true },
      }),
      'k',
      [],
      false
    );
    const [, , , , options] = mockDownloadFileInParts.mock.calls[0];
    expect(options).toMatchObject({ partSize: 16 * MiB, concurrency: 5 });
  });

  it('counts the tuned download concurrency from an explicit download-chunk-size', async () => {
    large();
    mockDownloadFileInParts.mockResolvedValue({
      metadata: { 'cloud-cache-sha256': 'good-hash' },
      parts: 20,
    });
    mockSha256File.mockResolvedValue('good-hash');
    await restoreFromS3(
      tier({
        download: { concurrency: 8, partSize: MiB },
        tuning: { ...noExplicit, downloadChunkSize: true },
      }),
      'k',
      [],
      false
    );
    const [, , , , options] = mockDownloadFileInParts.mock.calls[0];
    // 20 MiB + 1 byte in 1 MiB parts is 21 parts, so the 16 at a time of the rule.
    expect(options).toMatchObject({ partSize: MiB, concurrency: 16 });
  });

  it('uses the tier settings, with no tuning line, when both download inputs are set', async () => {
    large();
    mockDownloadFileInParts.mockResolvedValue({
      metadata: { 'cloud-cache-sha256': 'good-hash' },
      parts: 3,
    });
    mockSha256File.mockResolvedValue('good-hash');
    await restoreFromS3(
      tier({ tuning: { ...noExplicit, downloadConcurrency: true, downloadChunkSize: true } }),
      'k',
      [],
      false
    );
    const [, , , , options] = mockDownloadFileInParts.mock.calls[0];
    expect(options).toMatchObject({ partSize: 8 * MiB, concurrency: 8 });
    expect(mockInfo).not.toHaveBeenCalledWith(expect.stringContaining('Transfer tuning'));
  });

  it('tunes a file-mode upload from the archive size with auto tuning', async () => {
    mockGetArchiveSize.mockReturnValue(128 * MiB);
    await saveToS3(tier({ tuning: noExplicit }), 'k', ['node_modules']);
    const [, , , , settings] = mockUploadFile.mock.calls[0];
    expect(settings).toEqual({ concurrency: 16, partSize: 16 * MiB });
    expect(mockInfo).toHaveBeenCalledWith(
      'Transfer tuning: auto selected 16 x 16 MiB for the upload of 128 MiB'
    );
  });

  it('keeps an explicit upload-chunk-size with auto tuning', async () => {
    mockGetArchiveSize.mockReturnValue(2 * 1024 * MiB);
    await saveToS3(
      tier({
        upload: { concurrency: 8, partSize: 64 * MiB },
        tuning: { ...noExplicit, uploadChunkSize: true },
      }),
      'k',
      ['node_modules']
    );
    const [, , , , settings] = mockUploadFile.mock.calls[0];
    // 1 GiB budget / 64 MiB parts = 16 parts, one of them read ahead.
    expect(settings).toEqual({ concurrency: 15, partSize: 64 * MiB });
    expect(mockInfo).toHaveBeenCalledWith(
      'Transfer tuning: auto selected 15 x 64 MiB (set) for the upload of 2.0 GiB'
    );
  });

  it('uses the provider of the storage context for the R2 upload rule', async () => {
    mockGetArchiveSize.mockReturnValue(2 * 1024 * MiB);
    const r2 = {
      ...storage,
      providerConfig: { ...storage.providerConfig, provider: 'r2' },
    } as StorageContext;
    await saveToS3(tier({ storage: r2, tuning: noExplicit }), 'k', ['node_modules']);
    const [, , , , settings] = mockUploadFile.mock.calls[0];
    expect(settings).toEqual({ concurrency: 32, partSize: 16 * MiB });
  });

  it('caps a tuned upload part at the largest request the provider accepts', async () => {
    mockGetArchiveSize.mockReturnValue(512 * MiB);
    const emulator = {
      ...storage,
      providerConfig: {
        ...storage.providerConfig,
        provider: 'aws-emulator',
        maxPartSize: 16 * MiB,
      },
    } as StorageContext;
    await saveToS3(tier({ storage: emulator, tuning: noExplicit }), 'k', ['node_modules']);
    const [, , , , settings] = mockUploadFile.mock.calls[0];
    expect(settings).toMatchObject({ partSize: 16 * MiB });
  });

  it('uses one request for an object no larger than a tuned part', async () => {
    put(FEATURE, 'k', 1);
    const outcome = await restoreFromS3(tier({ tuning: noExplicit }), 'k', [], false);
    expect(outcome).toMatchObject({ kind: 'hit', downloadParts: 1 });
    expect(mockDownloadFileInParts).not.toHaveBeenCalled();
    expect(mockDownloadFile).toHaveBeenCalledTimes(1);
  });

  it('keeps the fixed settings for a streaming save with auto tuning', async () => {
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockImplementation(async (c) => {
      c.stdout.end(Buffer.from('archive-body'));
      return 0;
    });
    await saveToS3(tier({ streaming: true, tuning: noExplicit }), 'k', ['node_modules']);
    expect(mockCreateStreamUpload.mock.calls[0][4]).toEqual({
      concurrency: 8,
      partSize: 64 * MiB,
    });
    expect(mockInfo).not.toHaveBeenCalledWith(expect.stringContaining('Transfer tuning'));
  });

  it('does not tune with fixed tuning', async () => {
    mockGetArchiveSize.mockReturnValue(128 * MiB);
    await saveToS3(tier(), 'k', ['node_modules']);
    const [, , , , settings] = mockUploadFile.mock.calls[0];
    expect(settings).toEqual({ concurrency: 8, partSize: 64 * MiB });
    expect(mockInfo).not.toHaveBeenCalledWith(expect.stringContaining('Transfer tuning'));
  });

  describe('the 10,000-part limit of a file-mode upload', () => {
    const partLimitWarning = (): string[] =>
      mockWarning.mock.calls.map(([m]) => m).filter((m) => m.includes('10,000 parts'));

    it('raises a set upload-chunk-size with fixed tuning, with one warning', async () => {
      mockGetArchiveSize.mockReturnValue(60 * 1024 * MiB);
      await saveToS3(
        tier({ upload: { concurrency: 8, partSize: 5 * MiB }, uploadChunkSizeSet: true }),
        'k',
        ['node_modules']
      );
      const [, , , , settings] = mockUploadFile.mock.calls[0];
      expect(settings).toEqual({ concurrency: 8, partSize: 7 * MiB });
      expect(partLimitWarning()).toEqual([
        'Input "upload-chunk-size" is 5.00 MB, so the 60.00 GB archive needs more than 10,000 parts, the S3 limit; using 7.00 MB.',
      ]);
    });

    it('raises a set upload-chunk-size with auto tuning, with one warning', async () => {
      mockGetArchiveSize.mockReturnValue(60 * 1024 * MiB);
      await saveToS3(
        tier({
          upload: { concurrency: 8, partSize: 5 * MiB },
          uploadChunkSizeSet: true,
          tuning: { ...noExplicit, uploadChunkSize: true },
        }),
        'k',
        ['node_modules']
      );
      const [, , , , settings] = mockUploadFile.mock.calls[0];
      expect(settings).toEqual({ concurrency: 16, partSize: 7 * MiB });
      expect(partLimitWarning()).toEqual([
        'Input "upload-chunk-size" is 5.00 MB, so the 60.00 GB archive needs more than 10,000 parts, the S3 limit; using 7.00 MB.',
      ]);
      expect(mockInfo).toHaveBeenCalledWith(
        'Transfer tuning: auto selected 16 x 7 MiB (raised from the set 5 MiB) for the upload of 60.0 GiB'
      );
    });

    it('raises the default part size, with a warning that names no input', async () => {
      mockGetArchiveSize.mockReturnValue(700 * 1024 * MiB);
      await saveToS3(tier(), 'k', ['node_modules']);
      const [, , , , settings] = mockUploadFile.mock.calls[0];
      expect(settings).toEqual({ concurrency: 8, partSize: 72 * MiB });
      expect(partLimitWarning()).toEqual([
        'The upload part size is 64.00 MB, so the 700.00 GB archive needs more than 10,000 parts, the S3 limit; using 72.00 MB.',
      ]);
    });

    it('keeps a part size that is large enough, with no warning', async () => {
      mockGetArchiveSize.mockReturnValue(40 * 1024 * MiB);
      await saveToS3(
        tier({ upload: { concurrency: 8, partSize: 5 * MiB }, uploadChunkSizeSet: true }),
        'k',
        ['node_modules']
      );
      const [, , , , settings] = mockUploadFile.mock.calls[0];
      expect(settings).toEqual({ concurrency: 8, partSize: 5 * MiB });
      expect(partLimitWarning()).toEqual([]);
    });

    it('does not warn when auto tuning raises a part size that is not set', async () => {
      mockGetArchiveSize.mockReturnValue(2048 * 1024 * MiB);
      await saveToS3(tier({ tuning: noExplicit }), 'k', ['node_modules']);
      const [, , , , settings] = mockUploadFile.mock.calls[0];
      expect(settings).toMatchObject({ partSize: 210 * MiB });
      expect(partLimitWarning()).toEqual([]);
    });

    it('fails before the upload when the provider part limit is too small', async () => {
      mockGetArchiveSize.mockReturnValue(200 * 1024 * MiB);
      const capped = {
        ...storage,
        providerConfig: { ...storage.providerConfig, maxPartSize: 16 * MiB },
      } as StorageContext;
      const outcome = await saveToS3(
        tier({ storage: capped, upload: { concurrency: 8, partSize: 16 * MiB } }),
        'k',
        ['node_modules']
      );
      expect(outcome).toMatchObject({ kind: 'error' });
      expect((outcome as { error: Error }).error.message).toBe(
        'The 200.00 GB archive needs upload parts of at least 20.48 MB to stay within the S3 limit of 10,000 parts, but provider "seaweedfs" accepts at most 16.00 MB in one part. The save stops before the upload.'
      );
      expect(mockUploadFile).not.toHaveBeenCalled();
    });

    it('keeps the provider part limit when it is large enough', async () => {
      mockGetArchiveSize.mockReturnValue(100 * 1024 * MiB);
      const capped = {
        ...storage,
        providerConfig: { ...storage.providerConfig, maxPartSize: 16 * MiB },
      } as StorageContext;
      await saveToS3(
        tier({ storage: capped, upload: { concurrency: 8, partSize: 16 * MiB } }),
        'k',
        ['node_modules']
      );
      const [, , , , settings] = mockUploadFile.mock.calls[0];
      expect(settings).toEqual({ concurrency: 8, partSize: 16 * MiB });
    });

    const inBudget = (settings: { concurrency: number; partSize: number }, budget: number) =>
      (settings.concurrency + 1) * settings.partSize <= budget;

    it('lowers the concurrency of a raise in fixed mode to the memory budget: 100 GiB', async () => {
      mockGetArchiveSize.mockReturnValue(100 * 1024 * MiB);
      await saveToS3(
        tier({
          upload: { concurrency: 32, partSize: 5 * MiB },
          uploadChunkSizeSet: true,
          memory: () => 512 * MiB,
        }),
        'k',
        ['node_modules']
      );
      const [, , , , settings] = mockUploadFile.mock.calls[0];
      // 128 MiB budget / 11 MiB parts = 11 parts, one of them read ahead.
      expect(settings).toEqual({ concurrency: 10, partSize: 11 * MiB });
      expect(
        inBudget(settings as unknown as { concurrency: number; partSize: number }, 128 * MiB)
      ).toBe(true);
      expect(partLimitWarning()).toEqual([
        'Input "upload-chunk-size" is 5.00 MB, so the 100.00 GB archive needs more than 10,000 parts, the S3 limit; using 11.00 MB, 10 at a time instead of 32 to stay within the 128.00 MB memory budget.',
      ]);
    });

    it('lowers the concurrency of a raise in fixed mode to the memory budget: 1 TiB', async () => {
      mockGetArchiveSize.mockReturnValue(1024 * 1024 * MiB);
      await saveToS3(tier({ upload: { concurrency: 32, partSize: 64 * MiB } }), 'k', [
        'node_modules',
      ]);
      const [, , , , settings] = mockUploadFile.mock.calls[0];
      // 1 GiB budget / 105 MiB parts = 9 parts, one of them read ahead.
      expect(settings).toEqual({ concurrency: 8, partSize: 105 * MiB });
      expect(
        inBudget(settings as unknown as { concurrency: number; partSize: number }, 1024 * MiB)
      ).toBe(true);
      expect(partLimitWarning()).toEqual([
        'The upload part size is 64.00 MB, so the 1.00 TB archive needs more than 10,000 parts, the S3 limit; using 105.00 MB, 8 at a time instead of 32 to stay within the 1.00 GB memory budget.',
      ]);
    });

    it('lowers a set concurrency when auto raises the part size: 2 TiB', async () => {
      mockGetArchiveSize.mockReturnValue(2048 * 1024 * MiB);
      await saveToS3(
        tier({
          upload: { concurrency: 32, partSize: 64 * MiB },
          tuning: { ...noExplicit, uploadConcurrency: true },
        }),
        'k',
        ['node_modules']
      );
      const [, , , , settings] = mockUploadFile.mock.calls[0];
      // 1 GiB budget / 210 MiB parts = 4 parts, one of them read ahead.
      expect(settings).toEqual({ concurrency: 3, partSize: 210 * MiB });
      expect(
        inBudget(settings as unknown as { concurrency: number; partSize: number }, 1024 * MiB)
      ).toBe(true);
      expect(mockInfo).toHaveBeenCalledWith(
        'Transfer tuning: auto selected 3 (lowered from the set 32) x 210 MiB for the upload of 2048.0 GiB'
      );
      expect(partLimitWarning()).toEqual([
        'The upload part size is 32.00 MB, so the 2.00 TB archive needs more than 10,000 parts, the S3 limit; using 210.00 MB, 3 at a time instead of 32 to stay within the 1.00 GB memory budget.',
      ]);
    });

    it('keeps a set concurrency in auto when no raise is needed', async () => {
      mockGetArchiveSize.mockReturnValue(2 * 1024 * MiB);
      await saveToS3(
        tier({
          upload: { concurrency: 32, partSize: 64 * MiB },
          tuning: { ...noExplicit, uploadConcurrency: true },
        }),
        'k',
        ['node_modules']
      );
      expect(mockUploadFile.mock.calls[0][4]).toEqual({ concurrency: 32, partSize: 32 * MiB });
      expect(partLimitWarning()).toEqual([]);
    });

    it('keeps exactly 10,000 parts, and raises for one byte more', async () => {
      const set = { upload: { concurrency: 8, partSize: 5 * MiB }, uploadChunkSizeSet: true };
      mockGetArchiveSize.mockReturnValue(10_000 * 5 * MiB);
      await saveToS3(tier(set), 'k', ['node_modules']);
      expect(mockUploadFile.mock.calls[0][4]).toEqual({ concurrency: 8, partSize: 5 * MiB });
      expect(partLimitWarning()).toEqual([]);

      mockGetArchiveSize.mockReturnValue(10_000 * 5 * MiB + 1);
      await saveToS3(tier(set), 'k', ['node_modules']);
      expect(mockUploadFile.mock.calls[1][4]).toEqual({ concurrency: 8, partSize: 6 * MiB });
      expect(partLimitWarning()).toHaveLength(1);
    });

    it('fails before the upload above the 5 GiB part limit of S3', async () => {
      mockGetArchiveSize.mockReturnValue(50 * 1024 * 1024 * MiB);
      const outcome = await saveToS3(tier(), 'k', ['node_modules']);
      expect((outcome as { error: Error }).error.message).toBe(
        'The 50.00 TB archive needs upload parts of at least 5.12 GB to stay within the S3 limit of 10,000 parts, but S3 accepts at most 5.00 GB in one part. The save stops before the upload.'
      );
      expect(mockUploadFile).not.toHaveBeenCalled();
    });

    it('uses a provider limit that is not whole MiB when the limit fits', async () => {
      mockGetArchiveSize.mockReturnValue(159_000_000_000);
      const capped = {
        ...storage,
        providerConfig: { ...storage.providerConfig, maxPartSize: 16_000_000 },
      } as StorageContext;
      await saveToS3(
        tier({ storage: capped, upload: { concurrency: 8, partSize: 8 * MiB } }),
        'k',
        ['node_modules']
      );
      // 15,900,000-byte parts fit; 16 MiB, the whole-MiB value, is above the limit.
      expect(mockUploadFile.mock.calls[0][4]).toEqual({ concurrency: 8, partSize: 16_000_000 });
    });

    it('does not change a streaming upload, which has no size', async () => {
      mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
      mockWaitForExit.mockImplementation(async (c) => {
        c.stdout.end(Buffer.from('archive-body'));
        return 0;
      });
      await saveToS3(
        tier({
          streaming: true,
          upload: { concurrency: 8, partSize: 5 * MiB },
          uploadChunkSizeSet: true,
        }),
        'k',
        ['node_modules']
      );
      expect(mockCreateStreamUpload.mock.calls[0][4]).toEqual({
        concurrency: 8,
        partSize: 5 * MiB,
      });
      expect(partLimitWarning()).toEqual([]);
    });
  });

  it('falls back to one request, with an info line, when the server ignores Range', async () => {
    const objectKey = large();
    mockDownloadFileInParts.mockRejectedValue(new RangeNotSupportedError('bucket', objectKey));
    const outcome = await restoreFromS3(tier(), 'k', [], false);
    expect(outcome).toMatchObject({ kind: 'hit', downloadParts: 1 });
    expect(mockDownloadFile).toHaveBeenCalledTimes(1);
    expect(mockInfo).toHaveBeenCalledWith(
      `s3://bucket/${objectKey} does not support ranged GET requests; downloading it in one request.`
    );
    expect(mockExtractArchive).toHaveBeenCalled();
  });

  it('returns any other part failure as an error, without a single-request retry', async () => {
    large();
    mockDownloadFileInParts.mockRejectedValue(new Error('Access Denied'));
    const outcome = await restoreFromS3(tier(), 'k', [], false);
    expect(outcome.kind === 'error' && outcome.error.message).toBe('Access Denied');
    expect(mockDownloadFile).not.toHaveBeenCalled();
    expect(mockExtractArchive).not.toHaveBeenCalled();
  });

  it('verifies the sha256 of an archive assembled from parts', async () => {
    large();
    mockDownloadFileInParts.mockResolvedValue({
      metadata: { 'cloud-cache-sha256': 'expected-hash' },
      parts: 3,
    });
    mockSha256File.mockResolvedValue('actual-hash');
    const outcome = await restoreFromS3(tier(), 'k', [], false);
    expect(outcome.kind === 'error' && outcome.error.message).toContain('Integrity check failed');
    expect(mockExtractArchive).not.toHaveBeenCalled();
  });

  it('asks both download paths for a digest, and checks it without a second pass over the file', async () => {
    large();
    mockDownloadFileInParts.mockResolvedValue({
      metadata: { 'cloud-cache-sha256': 'good-hash' },
      parts: 3,
      sha256: 'good-hash',
    });
    const outcome = await restoreFromS3(tier(), 'k', [], false);
    expect(outcome.kind).toBe('hit');
    expect(mockDownloadFileInParts.mock.calls[0][5]).toEqual({ hash: true });
    expect(mockSha256File).not.toHaveBeenCalled();
    expect(mockExtractArchive).toHaveBeenCalled();

    mockDownloadFileInParts.mockRejectedValue(new RangeNotSupportedError('bucket', 'x'));
    mockDownloadFile.mockResolvedValue({
      metadata: { 'cloud-cache-sha256': 'good-hash' },
      sha256: 'good-hash',
    });
    await restoreFromS3(tier(), 'k', [], false);
    expect(mockDownloadFile.mock.calls[0][4]).toEqual({ hash: true });
    expect(mockSha256File).not.toHaveBeenCalled();
  });

  it('reports a mismatch of the digest the download returned', async () => {
    const objectKey = large();
    mockDownloadFileInParts.mockResolvedValue({
      metadata: { 'cloud-cache-sha256': 'expected-hash' },
      parts: 3,
      sha256: 'actual-hash',
    });
    const outcome = await restoreFromS3(tier(), 'k', [], false);
    expect(outcome.kind === 'error' && outcome.error.message).toBe(
      `Integrity check failed for s3://bucket/${objectKey}: expected sha256 expected-hash, got actual-hash`
    );
    expect(mockSha256File).not.toHaveBeenCalled();
    expect(mockExtractArchive).not.toHaveBeenCalled();
  });

  describe('streaming', () => {
    let workspace: string;
    beforeEach(() => {
      workspace = makeTempDir('parallel-stream-restore-ws');
      mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
      mockWaitForExit.mockResolvedValue(0);
    });
    afterEach(() => removeDir(workspace));

    it('pipes the ordered parts stream into tar and reports the part count', async () => {
      const objectKey = large();
      const payload = Buffer.from('archive-payload');
      mockOpenObjectPartsStream.mockResolvedValue({
        body: Readable.from([payload]),
        metadata: {
          'cloud-cache-sha256': crypto.createHash('sha256').update(payload).digest('hex'),
        },
        parts: 3,
      });
      const outcome = await restoreFromS3(tier({ streaming: true, workspace }), 'k', [], false);
      expect(outcome).toMatchObject({ kind: 'hit', downloadParts: 3 });
      const [, bucket, key, options] = mockOpenObjectPartsStream.mock.calls[0];
      expect([bucket, key]).toEqual(['bucket', objectKey]);
      expect(options).toEqual({
        size: 20 * MiB + 1,
        partSize: 8 * MiB,
        concurrency: 8,
        retries: 0,
      });
      expect(mockGetObjectStream).not.toHaveBeenCalled();
    });

    it('falls back to a single GetObject stream when the server ignores Range', async () => {
      const objectKey = large();
      mockOpenObjectPartsStream.mockRejectedValue(new RangeNotSupportedError('bucket', objectKey));
      mockGetObjectStream.mockResolvedValue({ body: Readable.from([Buffer.from('data')]) });
      const outcome = await restoreFromS3(tier({ streaming: true, workspace }), 'k', [], false);
      expect(outcome).toMatchObject({ kind: 'hit', downloadParts: 1 });
      expect(mockGetObjectStream).toHaveBeenCalledTimes(1);
      expect(mockInfo).toHaveBeenCalledWith(expect.stringContaining('does not support ranged GET'));
    });

    it('returns an error, without spawning tar, when the parts stream cannot be opened', async () => {
      large();
      mockOpenObjectPartsStream.mockRejectedValue(new Error('Access Denied'));
      const outcome = await restoreFromS3(tier({ streaming: true, workspace }), 'k', [], false);
      expect(outcome.kind === 'error' && outcome.error.message).toBe('Access Denied');
      expect(mockSpawnArchiveCommand).not.toHaveBeenCalled();
      expect(mockGetObjectStream).not.toHaveBeenCalled();
    });
  });
});

describe('restoreFromS3 streaming', () => {
  let workspace: string;

  beforeEach(() => {
    workspace = makeTempDir('stream-restore-ws');
  });

  afterEach(() => removeDir(workspace));

  it('streams the download straight into a piped tar extract and verifies its sha256', async () => {
    put(FEATURE, 'k', 1);
    const payload = Buffer.from('archive-payload');
    const expectedSha256 = crypto.createHash('sha256').update(payload).digest('hex');
    mockGetObjectStream.mockResolvedValue({
      body: Readable.from([payload]),
      metadata: { 'cloud-cache-sha256': expectedSha256 },
    });
    let child: FakeChild | undefined;
    mockSpawnArchiveCommand.mockImplementation(() => {
      child = makeFakeChild();
      return child;
    });
    mockWaitForExit.mockResolvedValue(0);

    const outcome = await restoreFromS3(tier({ streaming: true, workspace }), 'k', [], false);

    expect(outcome).toMatchObject({
      kind: 'hit',
      matchedKey: 'k',
      transferMs: expect.any(Number) as unknown as number,
    });
    // Streaming extracts during the download, so there is no separate extract phase.
    expect(outcome).not.toHaveProperty('extractMs');
    expect(mockDownloadFile).not.toHaveBeenCalled();
    expect(mockExtractArchive).not.toHaveBeenCalled();
    expect(mockSha256File).not.toHaveBeenCalled();

    const [command, stdio] = mockSpawnArchiveCommand.mock.calls[0];
    expect(command.tool).toBe('/usr/bin/tar');
    expect(stdio).toEqual(['pipe', 'ignore', 'pipe']);
    const [plan] = mockBuildExtractCommands.mock.calls[0];
    expect(plan).toMatchObject({ archivePath: '-', workspace, compression: 'zstd' });
    expect(fs.existsSync(workspace)).toBe(true);
  });

  it('returns an integrity error, noting files may already be extracted, on a sha256 mismatch', async () => {
    const objectKey = put(FEATURE, 'k', 1);
    mockGetObjectStream.mockResolvedValue({
      body: Readable.from([Buffer.from('archive-payload')]),
      metadata: { 'cloud-cache-sha256': 'expected-hash' },
    });
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockResolvedValue(0);

    const outcome = await restoreFromS3(tier({ streaming: true, workspace }), 'k', [], false);
    expect(outcome.kind).toBe('error');
    const message = outcome.kind === 'error' ? outcome.error.message : '';
    expect(message).toContain(`Integrity check failed for s3://bucket/${objectKey}`);
    expect(message).toContain('expected sha256 expected-hash');
    expect(message).toContain('files may already have been extracted');
    expect(outcome).toHaveProperty('rejected', { objectKey, etag: '"k"' });
  });

  it('skips verification when the object carries no checksum metadata', async () => {
    put(FEATURE, 'k', 1);
    mockGetObjectStream.mockResolvedValue({ body: Readable.from([Buffer.from('data')]) });
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockResolvedValue(0);

    const outcome = await restoreFromS3(tier({ streaming: true, workspace }), 'k', [], false);
    expect(outcome.kind).toBe('hit');
    expect(mockDebug).toHaveBeenCalledWith(expect.stringContaining('sha256'));
  });

  it('resolves the checksum from the tag when streaming, when the object carries no metadata', async () => {
    put(FEATURE, 'k', 1);
    const payload = Buffer.from('archive-payload');
    const expectedSha256 = crypto.createHash('sha256').update(payload).digest('hex');
    mockGetObjectStream.mockResolvedValue({ body: Readable.from([payload]), tagCount: 1 });
    mockGetObjectTags.mockResolvedValue({ 'cloud-cache-sha256': expectedSha256 });
    mockSpawnArchiveCommand.mockImplementation(() => makeFakeChild());
    mockWaitForExit.mockResolvedValue(0);

    const outcome = await restoreFromS3(tier({ streaming: true, workspace }), 'k', [], false);
    expect(outcome.kind).toBe('hit');
    expect(mockGetObjectTags).toHaveBeenCalled();
  });

  it('kills tar and returns an error, with its stderr tail, when tar fails', async () => {
    put(FEATURE, 'k', 1);
    mockGetObjectStream.mockResolvedValue({ body: Readable.from([Buffer.from('data')]) });
    let child: FakeChild | undefined;
    mockSpawnArchiveCommand.mockImplementation(() => {
      child = makeFakeChild();
      return child;
    });
    mockWaitForExit.mockResolvedValue(2);
    mockCaptureStderrTail.mockReturnValue({ lines: () => ['tar: corrupt input'] });

    const outcome = await restoreFromS3(tier({ streaming: true, workspace }), 'k', [], false);
    expect(outcome.kind).toBe('error');
    const message = outcome.kind === 'error' ? outcome.error.message : '';
    expect(message).toContain('tar exited with code 2');
    expect(message).toContain('tar: corrupt input');
    expect(mockKillIfRunning).toHaveBeenCalledWith(child);
  });

  it('falls back to file mode when BSD tar and zstd on Windows would be needed', async () => {
    put(FEATURE, 'k', 1);
    mockUsesSeparateZstd.mockReturnValue(true);

    const outcome = await restoreFromS3(tier({ streaming: true, workspace }), 'k', [], false);
    expect(outcome.kind).toBe('hit');
    expect(mockDownloadFile).toHaveBeenCalled();
    expect(mockSpawnArchiveCommand).not.toHaveBeenCalled();
    expect(mockInfo).toHaveBeenCalledWith(
      'Streaming is not supported with BSD tar and zstd on Windows; using a temporary archive file.'
    );
    expect(mockUsesSeparateZstd).toHaveBeenCalledWith({
      tar: { path: '/usr/bin/tar', flavor: 'gnu' },
      platform: process.platform,
      compression: 'zstd',
    });
  });

  it('leaves no unhandled rejection, and releases the body, when the pipeline never starts', async () => {
    const onUnhandledRejection = jest.fn();
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      put(FEATURE, 'k', 1);
      const body = new PassThrough();
      mockGetObjectStream.mockResolvedValue({ body });
      let child: FakeChild | undefined;
      mockSpawnArchiveCommand.mockImplementation(() => {
        child = makeFakeChild();
        return child;
      });
      // tar is killed and its wait rejects (terminated by a signal) after the failure below.
      mockWaitForExit.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        throw new Error('tar was terminated by signal SIGTERM');
      });
      mockCreateSha256Tap.mockImplementationOnce(() => {
        throw new Error('hash unavailable');
      });

      const outcome = await restoreFromS3(tier({ streaming: true, workspace }), 'k', [], false);

      expect(outcome.kind).toBe('error');
      expect(outcome.kind === 'error' ? outcome.error.message : '').toContain('hash unavailable');
      expect(mockKillIfRunning).toHaveBeenCalledWith(child);
      expect(body.destroyed).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(onUnhandledRejection).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });
});

describe('listCandidates', () => {
  it('returns every object under the prefix with its key, version and acceptance', async () => {
    put(FEATURE, 'k-one', 1);
    put(FEATURE, 'k-two', 2, 'other-version');
    put(MAIN, 'k-three', 3);
    objects.set(`octo/app/${encodeURIComponent(FEATURE)}/k-four/notes.txt`, {
      size: 1,
      lastModified: new Date(),
      etag: '"x"',
    });

    const candidates = await listCandidates(tier(), FEATURE, 'k-');

    expect(candidates).toEqual([
      expect.objectContaining({ objectKey: expect.stringContaining('notes.txt'), accepted: false }),
      expect.objectContaining({ key: 'k-one', version: VERSION, accepted: true, size: 101 }),
      expect.objectContaining({ key: undefined, version: 'other-version', accepted: false }),
    ]);
    expect(mockListObjects).toHaveBeenCalledWith(
      storage.client,
      storage.bucket,
      `octo/app/${encodeURIComponent(FEATURE)}/k-`
    );
  });
});

describe('buildExplainReport against findS3Match', () => {
  const explainConfig = {
    primaryKey: 'npm-linux',
    restoreKeys: ['npm-'],
    paths: ['~/.npm'],
    enableCrossOsArchive: false,
    dualCache: false,
    useFallback: false,
    restorePriority: 's3-first' as const,
  };

  const shapes: Array<[string, () => void]> = [
    ['an empty bucket', () => undefined],
    [
      'the exact key next to a newer sibling under the same prefix',
      () => {
        put(FEATURE, 'npm-linux', 1);
        put(FEATURE, 'npm-linux-v2', 9);
      },
    ],
    [
      'only a newer sibling under the primary prefix',
      () => {
        put(FEATURE, 'npm-linux-v2', 9);
        put(FEATURE, 'npm-linux-v1', 3);
      },
    ],
    [
      'a restore-key partial match on a later ref only',
      () => {
        put(MAIN, 'npm-other', 4);
      },
    ],
    [
      'objects of another version only',
      () => {
        put(FEATURE, 'npm-linux', 1, 'other-version');
        put(MAIN, 'npm-linux', 2, 'other-version');
      },
    ],
    [
      'a hit on the current ref that shadows a newer object on the base ref',
      () => {
        put(FEATURE, 'npm-old', 1);
        put(MAIN, 'npm-linux', 9);
      },
    ],
  ];

  it.each(shapes)('agrees with findS3Match for %s', async (_name, fill) => {
    fill();

    const match = await findS3Match(tier(), explainConfig.primaryKey, explainConfig.restoreKeys);
    const report = await buildExplainReport(tier(), explainConfig);

    if (match === undefined) {
      expect(report.wouldHit).toBeUndefined();
      return;
    }
    expect(report.wouldHit).toEqual({
      objectKey: match.objectKey,
      matchedKey: match.matchedKey,
      exact: match.exact,
      ref: match.ref || null,
    });
  });
});
