import { jest } from '@jest/globals';
import { Inputs } from '../../../src/constants';
import type { StepMetrics } from '../../../src/core/metrics';
import type { PruneResult, PruneTier } from '../../../src/core/prune';
import type { StorageContext } from '../../../src/storage/client';

const inputs = new Map<string, string>();
const outputs = new Map<string, string>();
// Like the real core.setFailed, which only sets process.exitCode.
const mockSetFailed = jest.fn<(message: string) => void>(() => {
  process.exitCode = 1;
});
const mockWarning = jest.fn<(message: string) => void>();
const mockInfo = jest.fn<(message: string) => void>();
const mockCreateStorageContext = jest.fn<(options: { maxAttempts: number }) => StorageContext>();
const mockPruneCaches =
  jest.fn<(tier: PruneTier, options: Record<string, unknown>) => Promise<PruneResult>>();

jest.unstable_mockModule('@actions/core', () => ({
  getInput: (name: string) => inputs.get(name) ?? '',
  setOutput: (name: string, value: string) => {
    outputs.set(name, value);
  },
  setFailed: mockSetFailed,
  info: mockInfo,
  warning: mockWarning,
  debug: jest.fn(),
}));
jest.unstable_mockModule('../../../src/storage/client', () => ({
  createStorageContext: mockCreateStorageContext,
}));
jest.unstable_mockModule('../../../src/core/prune', () => ({
  pruneCaches: mockPruneCaches,
}));
const mockEmitMetrics =
  jest.fn<(metrics: StepMetrics, metricsFile: string, workspace: string) => void>();
jest.unstable_mockModule('../../../src/core/metrics', () => ({
  emitMetrics: mockEmitMetrics,
}));

const { buildPruneTier, pruneImpl, readPruneConfig, runPrune } = await import(
  '../../../src/core/pruneImpl'
);

const storage: StorageContext = {
  client: {} as StorageContext['client'],
  bucket: 'bucket',
  providerConfig: { provider: 'seaweedfs', region: 'us-east-1', forcePathStyle: true },
};

const emptyResult: PruneResult = {
  pruned: [],
  keptCount: 0,
  prunedBytes: 0,
  abortedUploads: 0,
  dryRun: true,
};

describe('pruneImpl', () => {
  beforeEach(() => {
    inputs.clear();
    outputs.clear();
    jest.clearAllMocks();
    process.exitCode = undefined;
    process.env.GITHUB_REPOSITORY = 'octo/app';
    inputs.set(Inputs.Bucket, 'bucket');
    inputs.set(Inputs.OlderThanDays, '7');
    mockCreateStorageContext.mockReturnValue(storage);
    mockPruneCaches.mockResolvedValue(emptyResult);
  });

  afterEach(() => {
    process.exitCode = undefined;
  });

  it('emits prune metrics with the prune counters', async () => {
    inputs.set(Inputs.DryRun, 'true');
    inputs.set(Inputs.MetricsFile, 'metrics.jsonl');
    mockPruneCaches.mockResolvedValue({
      pruned: [{ key: 'octo/app/k1/cache.tar.zst', size: 100 }],
      keptCount: 2,
      prunedBytes: 100,
      abortedUploads: 3,
      dryRun: true,
    });

    await pruneImpl();

    expect(mockEmitMetrics).toHaveBeenCalledTimes(1);
    const [metrics, metricsFile] = mockEmitMetrics.mock.calls[0];
    expect(metricsFile).toBe('metrics.jsonl');
    expect(metrics).toEqual(
      expect.objectContaining({
        step: 'prune',
        outcome: 'pruned',
        provider: 'seaweedfs',
        bytes: 100,
        extra: { prunedCount: 1, prunedBytes: 100, keptCount: 2, abortedUploads: 3, dryRun: true },
      })
    );
    expect(metrics.durationMs).toEqual(expect.any(Number));
  });

  it('emits no metrics when the prune step fails', async () => {
    mockPruneCaches.mockRejectedValue(new Error('AccessDenied'));
    await pruneImpl();
    expect(mockSetFailed).toHaveBeenCalledWith('AccessDenied');
    expect(mockEmitMetrics).not.toHaveBeenCalled();
  });

  it('parses inputs and reports the outputs pruneCaches returns', async () => {
    inputs.set(Inputs.OlderThanDays, '30');
    inputs.set(Inputs.Ref, 'refs/heads/main');
    inputs.set(Inputs.DryRun, 'true');
    mockPruneCaches.mockResolvedValue({
      pruned: [{ key: 'octo/app/refs%2Fheads%2Fmain/k1/cache.tar.zst', size: 100 }],
      keptCount: 2,
      prunedBytes: 100,
      abortedUploads: 3,
      dryRun: true,
    });

    await pruneImpl();

    expect(mockPruneCaches).toHaveBeenCalledWith(
      { storage, template: expect.anything() },
      expect.objectContaining({ olderThanDays: 30, ref: 'refs/heads/main', dryRun: true })
    );
    expect(Object.fromEntries(outputs)).toEqual({
      'pruned-count': '1',
      'pruned-bytes': '100',
      'kept-count': '2',
      'aborted-uploads': '3',
    });
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it('treats an empty ref input as pruning every ref', async () => {
    inputs.set(Inputs.Ref, '');
    await pruneImpl();
    expect(mockPruneCaches).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ref: undefined })
    );
  });

  it('defaults dry-run to false', async () => {
    await pruneImpl();
    expect(mockPruneCaches).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ dryRun: false })
    );
  });

  it.each(['True', 'TRUE', 'true'])('accepts %s as a valid true dry-run value', async (value) => {
    inputs.set(Inputs.DryRun, value);
    await pruneImpl();
    expect(mockSetFailed).not.toHaveBeenCalled();
    expect(mockPruneCaches).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ dryRun: true })
    );
  });

  it.each(['False', 'FALSE', 'false'])(
    'accepts %s as a valid false dry-run value',
    async (value) => {
      inputs.set(Inputs.DryRun, value);
      await pruneImpl();
      expect(mockSetFailed).not.toHaveBeenCalled();
      expect(mockPruneCaches).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ dryRun: false })
      );
    }
  );

  it.each(['Flase', 'yes', '1', 'no', 'TrUe'])(
    'fails on an unrecognized dry-run value instead of silently defaulting to a real deletion (%s)',
    async (value) => {
      inputs.set(Inputs.DryRun, value);
      await pruneImpl();
      expect(mockSetFailed).toHaveBeenCalledWith(
        `Invalid "dry-run" value "${value}": use true or false.`
      );
      expect(mockCreateStorageContext).not.toHaveBeenCalled();
      expect(mockPruneCaches).not.toHaveBeenCalled();
    }
  );

  it('fails when none of the four prune rules is set', async () => {
    inputs.delete(Inputs.OlderThanDays);
    await pruneImpl();
    expect(mockSetFailed).toHaveBeenCalledWith(
      'Set at least one of "older-than-days", "keep-latest", "max-total-size" or "abort-uploads-older-than-hours": prune has no rule to apply.'
    );
    expect(mockCreateStorageContext).not.toHaveBeenCalled();
    expect(mockPruneCaches).not.toHaveBeenCalled();
  });

  it.each([
    [Inputs.KeepLatest, '3', { keepLatest: 3 }],
    [Inputs.MaxTotalSize, '1048576', { maxTotalSize: 1048576 }],
    [Inputs.AbortUploadsOlderThanHours, '24', { abortUploadsOlderThanHours: 24 }],
  ])('accepts %s alone and passes it to pruneCaches', async (name, value, expected) => {
    inputs.delete(Inputs.OlderThanDays);
    inputs.set(name, value);
    await pruneImpl();
    expect(mockSetFailed).not.toHaveBeenCalled();
    const options = mockPruneCaches.mock.calls[0][1];
    expect(options).toMatchObject(expected);
    expect(options.olderThanDays).toBeUndefined();
  });

  it('accepts a max-total-size of 0', async () => {
    inputs.set(Inputs.MaxTotalSize, '0');
    await pruneImpl();
    expect(mockSetFailed).not.toHaveBeenCalled();
    expect(mockPruneCaches).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ maxTotalSize: 0 })
    );
  });

  it('passes all three rules together', async () => {
    inputs.set(Inputs.KeepLatest, '2');
    inputs.set(Inputs.MaxTotalSize, '500');
    await pruneImpl();
    expect(mockPruneCaches).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ olderThanDays: 7, keepLatest: 2, maxTotalSize: 500 })
    );
  });

  it.each([
    [Inputs.KeepLatest, '0'],
    [Inputs.KeepLatest, '-1'],
    [Inputs.KeepLatest, '1.5'],
    [Inputs.MaxTotalSize, '10GB'],
    [Inputs.MaxTotalSize, 'abc'],
    [Inputs.AbortUploadsOlderThanHours, '0'],
    [Inputs.AbortUploadsOlderThanHours, '-2'],
    [Inputs.AbortUploadsOlderThanHours, '1.5'],
    [Inputs.AbortUploadsOlderThanHours, 'abc'],
  ])('fails when %s is "%s"', async (name, value) => {
    inputs.set(name, value);
    await pruneImpl();
    expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining(name));
    expect(mockPruneCaches).not.toHaveBeenCalled();
  });

  it.each(['0', '-1', 'abc', '1.5'])(
    'fails when older-than-days is not a positive integer (%s)',
    async (value) => {
      inputs.set(Inputs.OlderThanDays, value);
      await pruneImpl();
      expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('older-than-days'));
      expect(mockPruneCaches).not.toHaveBeenCalled();
    }
  );

  it('fails the step when pruneCaches throws', async () => {
    mockPruneCaches.mockRejectedValue(new Error('boom'));
    await pruneImpl();
    expect(mockSetFailed).toHaveBeenCalledWith('boom');
  });

  it('fails when the storage context cannot be built', async () => {
    mockCreateStorageContext.mockImplementation(() => {
      throw new Error('Bucket name is required.');
    });
    await pruneImpl();
    expect(mockSetFailed).toHaveBeenCalledWith('Bucket name is required.');
    expect(mockPruneCaches).not.toHaveBeenCalled();
  });

  it('warns that a full ref is expected when ref does not start with refs/, and prunes as given', async () => {
    inputs.set(Inputs.Ref, 'main');
    await pruneImpl();
    expect(mockWarning).toHaveBeenCalledWith(
      'The "ref" input "main" is not a full Git ref. Prune expects a full ref such as refs/heads/main, so it may match no caches.'
    );
    expect(mockSetFailed).not.toHaveBeenCalled();
    expect(mockPruneCaches).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ref: 'main' })
    );
  });

  it.each(['refs/heads/main', ''])('does not warn about the ref input "%s"', async (ref) => {
    inputs.set(Inputs.Ref, ref);
    await pruneImpl();
    expect(mockWarning).not.toHaveBeenCalledWith(expect.stringContaining('full Git ref'));
  });

  it('reads scoped-to-ref and compiles the template without the ref when it is false', async () => {
    inputs.set(Inputs.ScopedToRef, 'false');
    await pruneImpl();
    expect(mockSetFailed).not.toHaveBeenCalled();
    const [tier, options] = mockPruneCaches.mock.calls[0];
    expect(options).toMatchObject({ ref: undefined });
    expect(tier.template.objectKey('refs/heads/main', 'k')).toBe('octo/app/k/cache.tar.zst');
  });

  it('keeps the ref in the template by default', async () => {
    await pruneImpl();
    const [tier] = mockPruneCaches.mock.calls[0];
    expect(tier.template.objectKey('refs/heads/main', 'k')).toBe(
      'octo/app/refs%2Fheads%2Fmain/k/cache.tar.zst'
    );
  });

  it('refuses a ref when scoped-to-ref is false, before building storage', async () => {
    inputs.set(Inputs.ScopedToRef, 'false');
    inputs.set(Inputs.Ref, 'refs/heads/main');
    await pruneImpl();
    expect(mockSetFailed).toHaveBeenCalledWith(
      'Refusing to prune: "ref" is set but "scoped-to-ref" is false, so cache keys contain no ref.'
    );
    expect(mockCreateStorageContext).not.toHaveBeenCalled();
    expect(mockPruneCaches).not.toHaveBeenCalled();
  });

  it('leaves key-pattern safety checks to pruneCaches, even for ${ref} before the repository', async () => {
    inputs.set(
      Inputs.S3KeyPattern,
      'shared/${ref}/${GITHUB_REPOSITORY}/${key}/${archive_filename}'
    );
    await pruneImpl();
    expect(mockSetFailed).not.toHaveBeenCalled();
    expect(mockPruneCaches).toHaveBeenCalledWith(
      expect.objectContaining({ template: expect.anything() }),
      expect.objectContaining({ ref: undefined })
    );
  });

  it('runs the wrapper without exiting when earlyExit is false', async () => {
    await expect(runPrune(false)).resolves.toBeUndefined();
  });

  it('exits 0 from the wrapper after a successful prune', async () => {
    const exitCodes: Array<string | number | null | undefined> = [];
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(((
      code?: string | number | null
    ) => {
      exitCodes.push(code);
    }) as (code?: string | number | null) => never);
    try {
      await runPrune(true);
    } finally {
      exitSpy.mockRestore();
    }
    expect(exitCodes).toEqual([0]);
  });

  it('exits 1 from the wrapper after a failed prune', async () => {
    inputs.delete(Inputs.OlderThanDays);
    const exitCodes: Array<string | number | null | undefined> = [];
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(((
      code?: string | number | null
    ) => {
      exitCodes.push(code);
    }) as (code?: string | number | null) => never);
    try {
      await runPrune(true);
    } finally {
      exitSpy.mockRestore();
    }
    expect(exitCodes).toEqual([1]);
  });
});

describe('buildPruneTier', () => {
  beforeEach(() => {
    inputs.clear();
    jest.clearAllMocks();
    process.env.GITHUB_REPOSITORY = 'octo/app';
    inputs.set(Inputs.Bucket, 'bucket');
    inputs.set(Inputs.OlderThanDays, '7');
    mockCreateStorageContext.mockReturnValue(storage);
  });

  it('reads the repository from a caller env object instead of the live environment', () => {
    const tier = buildPruneTier(readPruneConfig(), { GITHUB_REPOSITORY: 'other/repo' });
    expect(tier.template.objectKey('refs/heads/main', 'k')).toBe(
      'other/repo/refs%2Fheads%2Fmain/k/cache.tar.zst'
    );
  });

  it('reads the live environment when env is process.env', () => {
    const tier = buildPruneTier(readPruneConfig(), process.env);
    expect(tier.template.objectKey('refs/heads/main', 'k')).toBe(
      'octo/app/refs%2Fheads%2Fmain/k/cache.tar.zst'
    );
  });

  it('allows one more attempt than the retry count', () => {
    inputs.set(Inputs.RetryCount, '4');
    buildPruneTier(readPruneConfig());
    expect(mockCreateStorageContext).toHaveBeenCalledWith({ maxAttempts: 5 });
  });

  it('allows a single attempt when retry is off', () => {
    inputs.set(Inputs.Retry, 'false');
    inputs.set(Inputs.RetryCount, '4');
    buildPruneTier(readPruneConfig());
    expect(mockCreateStorageContext).toHaveBeenCalledWith({ maxAttempts: 1 });
  });
});
