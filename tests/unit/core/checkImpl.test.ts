import {
  AbortMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import { Readable } from 'node:stream';
import type { CiContext, CiHost, SummaryTableRow, SummaryWriter } from '../../../src/ci/host';
import { setHost } from '../../../src/ci/host';
import { Outputs } from '../../../src/constants';
import {
  CHECK_OBJECT_NAME,
  checkImpl,
  checkKeys,
  credentialSource,
} from '../../../src/core/checkImpl';

const s3Mock = mockClient(S3Client);

interface FakeHost extends CiHost {
  outputs: Map<string, string>;
  infos: string[];
  warnings: string[];
  failed: string[];
  summaryParts: Array<string | SummaryTableRow[]>;
  summaryWrites: number;
}

function fakeHost(
  inputs: Record<string, string>,
  env: NodeJS.ProcessEnv = {},
  withSummary = true
): FakeHost {
  const outputs = new Map<string, string>();
  const infos: string[] = [];
  const warnings: string[] = [];
  const failed: string[] = [];
  const summaryParts: Array<string | SummaryTableRow[]> = [];
  const host = {
    outputs,
    infos,
    warnings,
    failed,
    summaryParts,
    summaryWrites: 0,
  } as unknown as FakeHost;
  const summary: SummaryWriter = {
    addHeading(text) {
      summaryParts.push(`# ${text}`);
      return summary;
    },
    addRaw(text) {
      summaryParts.push(text);
      return summary;
    },
    addTable(rows) {
      summaryParts.push(rows);
      return summary;
    },
    addDetails() {
      return summary;
    },
    emptyBuffer() {
      return summary;
    },
    async write() {
      host.summaryWrites++;
      return summary;
    },
  };
  Object.assign(host, {
    context: (): CiContext =>
      ({
        platform: 'github',
        repository: env.TEST_REPOSITORY ?? 'octo/app',
        refs: { current: 'refs/heads/main' },
        workspace: '/w',
        homeDir: '/h',
        tempDir: '/t',
        runnerOs: 'Linux',
        env,
      }) as unknown as CiContext,
    input: (name: string) => (inputs[name] ?? '').trim(),
    setOutput: (name: string, value: unknown) => outputs.set(name, String(value)),
    setFailed: (message: string | Error) => {
      failed.push(String(message));
      process.exitCode = 1;
    },
    state: {} as CiHost['state'],
    log: {
      debug: () => {},
      info: (message: string) => infos.push(message),
      warning: (message: string) => warnings.push(message),
      error: () => {},
      startGroup: () => {},
      endGroup: () => {},
    },
    summary: withSummary ? summary : undefined,
  });
  return host;
}

const BASE_INPUTS = {
  bucket: 'cache-bucket',
  endpoint: 'https://acc.r2.cloudflarestorage.com',
  'access-key': 'AKIATEST',
  'secret-key': 'secret-value',
  'job-summary': 'true',
};

/** An S3 error as the SDK throws it. */
function s3Error(name: string, status: number, message = name): S3ServiceException {
  return new S3ServiceException({
    name,
    message,
    $fault: status >= 500 ? 'server' : 'client',
    $metadata: { httpStatusCode: status },
  });
}

function body(text: string) {
  return Readable.from([Buffer.from(text)]);
}

/** Every call of a healthy bucket succeeds. */
function healthyBucket(): void {
  s3Mock.on(ListObjectsV2Command).resolves({ KeyCount: 0 });
  s3Mock.on(PutObjectCommand).resolves({ ETag: '"e"' });
  s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 1 });
  s3Mock.on(GetObjectCommand).callsFake(() => ({ Body: body('c'), ContentLength: 1 }));
  s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: 'upload-1' });
  s3Mock.on(AbortMultipartUploadCommand).resolves({});
  s3Mock.on(DeleteObjectCommand).resolves({});
}

/** The [check, result] pairs of the summary table, without the header row. */
function tableResults(host: FakeHost): Array<[string, string]> {
  const table = host.summaryParts.find((part): part is SummaryTableRow[] => Array.isArray(part));
  if (!table) {
    return [];
  }
  return table.slice(1).map((row) => {
    const cells = row.map((cell) => (typeof cell === 'string' ? cell : cell.data));
    return [cells[0], cells[1]];
  });
}

describe('checkKeys', () => {
  it('puts the check objects under the repository and the prefix', () => {
    expect(checkKeys('octo/app', 'ci/', 'run-1')).toEqual({
      scope: 'octo/app/ci/',
      object: `octo/app/ci/${CHECK_OBJECT_NAME}-run-1`,
      multipart: `octo/app/ci/${CHECK_OBJECT_NAME}-run-1-multipart`,
      missing: `octo/app/ci/${CHECK_OBJECT_NAME}-run-1-missing`,
    });
  });

  it.each([
    ['ci', 'octo/app/ci/'],
    ['/ci/', 'octo/app/ci/'],
    ['ci-cache', 'octo/app/ci-cache/'],
    ['  ci\\sub  ', 'octo/app/ci/sub/'],
  ])('normalizes the prefix %j as the cache does', (prefix, scope) => {
    const keys = checkKeys('octo/app', prefix, 'run-1');
    expect(keys.scope).toBe(scope);
    expect(keys.object).toBe(`${scope}${CHECK_OBJECT_NAME}-run-1`);
  });

  it('uses the bucket root when there is no repository and no prefix', () => {
    expect(checkKeys('', '', 'run-1').object).toBe(`${CHECK_OBJECT_NAME}-run-1`);
    expect(checkKeys('', '').scope).toBe('');
  });

  it('gives each run its own keys', () => {
    const first = checkKeys('octo/app', 'ci');
    const second = checkKeys('octo/app', 'ci');
    expect(first.object).not.toBe(second.object);
    expect(first.multipart).not.toBe(second.multipart);
    expect(first.object.startsWith(`octo/app/ci/${CHECK_OBJECT_NAME}-`)).toBe(true);
    expect(first.multipart.startsWith(`${first.object}`)).toBe(true);
  });
});

describe('credentialSource', () => {
  it('names the inputs, also through the aliases', () => {
    setHost(fakeHost({ 'access-key': 'a', 'secret-key': 'b' }));
    expect(credentialSource()).toBe('from access-key and secret-key');
    setHost(fakeHost({ accessKey: 'a', secretKey: 'b', 'session-token': 't' }));
    expect(credentialSource()).toBe('from access-key and secret-key, with session-token');
  });

  it('names the env vars', () => {
    setHost(fakeHost({}, { AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b' }));
    expect(credentialSource()).toBe('from AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY');
    setHost(
      fakeHost({ 'access-key': 'a' }, { AWS_SECRET_ACCESS_KEY: 'b', AWS_SESSION_TOKEN: 't' })
    );
    expect(credentialSource()).toBe(
      'from access-key and AWS_SECRET_ACCESS_KEY, with AWS_SESSION_TOKEN'
    );
  });

  it('falls back to the default AWS credential chain', () => {
    setHost(fakeHost({}));
    expect(credentialSource()).toMatch(/^from the default AWS credential chain/);
    setHost(fakeHost({ 'access-key': 'a' }));
    expect(credentialSource()).toMatch(/^from the default AWS credential chain/);
  });

  it('never contains a key value', () => {
    setHost(fakeHost({ 'access-key': 'AKIAVALUE', 'secret-key': 'SECRETVALUE' }));
    expect(credentialSource()).not.toMatch(/AKIAVALUE|SECRETVALUE/);
  });
});

describe('checkImpl', () => {
  let host: FakeHost;

  beforeEach(() => {
    s3Mock.reset();
    process.exitCode = undefined;
    host = fakeHost({ ...BASE_INPUTS });
    setHost(host);
  });

  afterAll(() => {
    setHost(undefined);
    process.exitCode = undefined;
  });

  it('passes all five checks on a healthy bucket and cleans up', async () => {
    healthyBucket();
    await checkImpl();

    expect(host.failed).toEqual([]);
    expect(process.exitCode).toBeUndefined();
    expect(host.outputs.get(Outputs.CheckResult)).toBe('ok');
    expect(tableResults(host)).toEqual([
      ['List the bucket', 'ok'],
      ['Write an object', 'ok'],
      ['Read the object', 'ok'],
      ['Start and stop a multipart upload', 'ok'],
      ['Delete the object (for prune)', 'ok'],
    ]);

    const object = s3Mock.commandCalls(PutObjectCommand)[0].args[0].input.Key as string;
    expect(object).toMatch(new RegExp(`^octo/app/\\${CHECK_OBJECT_NAME}-[0-9a-f-]{36}$`));
    expect(s3Mock.commandCalls(ListObjectsV2Command)[0].args[0].input).toEqual({
      Bucket: 'cache-bucket',
      Prefix: 'octo/app/',
      MaxKeys: 1,
    });
    expect(s3Mock.commandCalls(PutObjectCommand)[0].args[0].input).toMatchObject({
      Bucket: 'cache-bucket',
      Key: object,
    });
    expect(s3Mock.commandCalls(GetObjectCommand)[0].args[0].input).toEqual({
      Bucket: 'cache-bucket',
      Key: object,
      Range: 'bytes=0-0',
    });
    expect(s3Mock.commandCalls(AbortMultipartUploadCommand)[0].args[0].input).toEqual({
      Bucket: 'cache-bucket',
      Key: `${object}-multipart`,
      UploadId: 'upload-1',
    });
    expect(s3Mock.commandCalls(DeleteObjectCommand)[0].args[0].input).toEqual({
      Bucket: 'cache-bucket',
      Key: object,
    });
    expect(host.infos).toContain('All 5 checks passed.');
  });

  it('prints the storage line and the credential source, and never a key value', async () => {
    healthyBucket();
    await checkImpl();

    expect(host.infos).toContain(
      'Storage: s3://cache-bucket, provider r2 (from the endpoint), region auto, path-style false'
    );
    expect(host.infos).toContain('Credentials: from access-key and secret-key');
    const everything = [...host.infos, ...host.warnings, ...host.failed].join('\n');
    expect(everything).not.toContain('AKIATEST');
    expect(everything).not.toContain('secret-value');
    expect(JSON.stringify(host.summaryParts)).not.toContain('secret-value');
  });

  it('says where the provider came from', async () => {
    healthyBucket();
    setHost((host = fakeHost({ ...BASE_INPUTS, provider: 'minio' })));
    await checkImpl();
    expect(host.infos.find((line) => line.startsWith('Storage:'))).toContain(
      'provider minio (from the provider input)'
    );

    setHost((host = fakeHost({ ...BASE_INPUTS, endpoint: 'https://cache.example.com' })));
    await checkImpl();
    expect(host.infos.find((line) => line.startsWith('Storage:'))).toContain(
      'provider generic-s3 (the endpoint matches no known provider, so the generic defaults)'
    );

    setHost((host = fakeHost({ ...BASE_INPUTS, endpoint: '' })));
    await checkImpl();
    expect(host.infos.find((line) => line.startsWith('Storage:'))).toContain(
      'provider aws (no endpoint)'
    );
  });

  it('puts the check object under the prefix', async () => {
    healthyBucket();
    setHost((host = fakeHost({ ...BASE_INPUTS, prefix: 'ci/' })));
    await checkImpl();
    expect(s3Mock.commandCalls(PutObjectCommand)[0].args[0].input.Key).toMatch(
      new RegExp(`^octo/app/ci/\\${CHECK_OBJECT_NAME}-`)
    );
    expect(s3Mock.commandCalls(ListObjectsV2Command)[0].args[0].input.Prefix).toBe('octo/app/ci/');
  });

  it('puts the check object in the folder of the cache when the prefix has no slash', async () => {
    healthyBucket();
    setHost((host = fakeHost({ ...BASE_INPUTS, prefix: 'ci-cache' })));
    await checkImpl();
    expect(s3Mock.commandCalls(PutObjectCommand)[0].args[0].input.Key).toMatch(
      new RegExp(`^octo/app/ci-cache/\\${CHECK_OBJECT_NAME}-`)
    );
    expect(s3Mock.commandCalls(ListObjectsV2Command)[0].args[0].input.Prefix).toBe(
      'octo/app/ci-cache/'
    );
  });

  it('uses other keys in a second run, so parallel runs do not touch the same object', async () => {
    healthyBucket();
    await checkImpl();
    await checkImpl();
    const puts = s3Mock.commandCalls(PutObjectCommand).map((call) => call.args[0].input.Key);
    const uploads = s3Mock
      .commandCalls(CreateMultipartUploadCommand)
      .map((call) => call.args[0].input.Key);
    const deletes = s3Mock.commandCalls(DeleteObjectCommand).map((call) => call.args[0].input.Key);
    expect(puts).toHaveLength(2);
    expect(puts[0]).not.toBe(puts[1]);
    expect(uploads[0]).not.toBe(uploads[1]);
    expect(deletes).toEqual(puts);
  });

  it('fails on a read-only key and does not run the checks that need the write', async () => {
    healthyBucket();
    s3Mock.on(PutObjectCommand).rejects(s3Error('AccessDenied', 403, 'Access Denied'));
    await checkImpl();

    expect(tableResults(host)).toEqual([
      ['List the bucket', 'ok'],
      ['Write an object', 'FAILED'],
      ['Read the object', 'not run'],
      ['Start and stop a multipart upload', 'not run'],
      ['Delete the object (for prune)', 'not run'],
    ]);
    expect(host.outputs.get(Outputs.CheckResult)).toBe('failed');
    expect(host.failed).toEqual(['Cloud cache check failed: 1 of 5 checks.']);
    expect(process.exitCode).toBe(1);
    const log = host.infos.join('\n');
    expect(log).toContain('PutObject returned HTTP 403 Forbidden (AccessDenied)');
    expect(log).toContain('Give it s3:PutObject, or use it only with read-only: true.');
    expect(log).toContain('The Security guide lists the permission for each S3 call.');
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
    expect(s3Mock.commandCalls(CreateMultipartUploadCommand)).toHaveLength(0);
  });

  it('names a missing list permission and still runs the write checks', async () => {
    healthyBucket();
    s3Mock.on(ListObjectsV2Command).rejects(s3Error('AccessDenied', 403));
    await checkImpl();

    expect(tableResults(host).map(([, result]) => result)).toEqual([
      'FAILED',
      'ok',
      'ok',
      'ok',
      'ok',
    ]);
    expect(host.infos.join('\n')).toContain('Give it s3:ListBucket');
    expect(host.failed).toEqual(['Cloud cache check failed: 1 of 5 checks.']);
  });

  it('stops after the list when the key pair is wrong', async () => {
    s3Mock
      .on(ListObjectsV2Command)
      .rejects(s3Error('InvalidAccessKeyId', 403, 'The AWS Access Key Id does not exist.'));
    await checkImpl();

    expect(tableResults(host)).toEqual([
      ['List the bucket', 'FAILED'],
      ['Write an object', 'not run'],
      ['Read the object', 'not run'],
      ['Start and stop a multipart upload', 'not run'],
      ['Delete the object (for prune)', 'not run'],
    ]);
    const log = host.infos.join('\n');
    expect(log).toContain('(InvalidAccessKeyId)');
    expect(log).toContain('The storage does not accept the credentials.');
    expect(log).not.toContain('The Security guide');
    expect(host.failed).toEqual(['Cloud cache check failed: 1 of 5 checks.']);
  });

  it('stops after the list when the bucket does not exist', async () => {
    s3Mock.on(ListObjectsV2Command).rejects(s3Error('NoSuchBucket', 404));
    await checkImpl();
    expect(tableResults(host)[0]).toEqual(['List the bucket', 'FAILED']);
    expect(tableResults(host)[1]).toEqual(['Write an object', 'not run']);
    expect(host.infos.join('\n')).toContain('The bucket cache-bucket does not exist');
  });

  it('stops after the list when the endpoint does not answer', async () => {
    const error = Object.assign(new Error('getaddrinfo ENOTFOUND acc.r2.cloudflarestorage.com'), {
      code: 'ENOTFOUND',
      $metadata: { attempts: 4 },
    });
    s3Mock.on(ListObjectsV2Command).rejects(error);
    await checkImpl();
    expect(tableResults(host)[0]).toEqual(['List the bucket', 'FAILED']);
    expect(tableResults(host)[1]).toEqual(['Write an object', 'not run']);
    const log = host.infos.join('\n');
    expect(log).toContain('ENOTFOUND');
    expect(log).toContain('The step cannot connect to the endpoint.');
  });

  it('tells how to set the credentials when the chain finds none', async () => {
    const error = Object.assign(new Error('Could not load credentials from any providers'), {
      name: 'CredentialsProviderError',
    });
    s3Mock.on(ListObjectsV2Command).rejects(error);
    setHost((host = fakeHost({ bucket: 'cache-bucket' })));
    await checkImpl();
    expect(host.infos.join('\n')).toContain('No credentials found.');
    expect(tableResults(host)[1]).toEqual(['Write an object', 'not run']);
  });

  it('gives the region hint on a redirect', async () => {
    s3Mock.on(ListObjectsV2Command).rejects(s3Error('PermanentRedirect', 301));
    await checkImpl();
    expect(host.infos.join('\n')).toContain('Set region to the region of the bucket.');
  });

  it('fails when the object reads back with other bytes', async () => {
    healthyBucket();
    s3Mock.on(GetObjectCommand).callsFake(() => ({ Body: body('x'), ContentLength: 1 }));
    await checkImpl();
    expect(tableResults(host)[2]).toEqual(['Read the object', 'FAILED']);
    expect(host.failed).toEqual(['Cloud cache check failed: 1 of 5 checks.']);
  });

  it('fails when the key cannot read', async () => {
    healthyBucket();
    s3Mock.on(HeadObjectCommand).rejects(s3Error('Forbidden', 403, 'UnknownError'));
    await checkImpl();
    expect(tableResults(host)[2]).toEqual(['Read the object', 'FAILED']);
    expect(host.infos.join('\n')).toContain('Give it s3:GetObject');
    // The delete still runs, so the check object does not stay.
    expect(tableResults(host)[4]).toEqual(['Delete the object (for prune)', 'ok']);
  });

  it('fails when the multipart upload cannot stop, and says that an upload stays', async () => {
    healthyBucket();
    s3Mock.on(AbortMultipartUploadCommand).rejects(s3Error('AccessDenied', 403));
    await checkImpl();
    expect(tableResults(host)[3]).toEqual(['Start and stop a multipart upload', 'FAILED']);
    const log = host.infos.join('\n');
    expect(log).toContain('Give it s3:AbortMultipartUpload');
    expect(log).toContain('upload-1');
  });

  it('shows a call that the provider does not support as not supported, not as FAILED', async () => {
    healthyBucket();
    s3Mock.on(CreateMultipartUploadCommand).rejects(s3Error('NotImplemented', 501));
    setHost((host = fakeHost({ ...BASE_INPUTS, provider: 'garage' })));
    await checkImpl();
    expect(tableResults(host)[3]).toEqual([
      'Start and stop a multipart upload',
      'not supported by garage',
    ]);
    expect(host.failed).toEqual([]);
    expect(host.outputs.get(Outputs.CheckResult)).toBe('ok');
  });

  it('reports a delete denial as info, because only prune needs it', async () => {
    healthyBucket();
    s3Mock.on(DeleteObjectCommand).rejects(s3Error('AccessDenied', 403));
    await checkImpl();
    expect(tableResults(host)[4]).toEqual(['Delete the object (for prune)', 'info']);
    expect(host.failed).toEqual([]);
    expect(host.outputs.get(Outputs.CheckResult)).toBe('ok');
    const log = host.infos.join('\n');
    expect(log).toContain('Only prune needs s3:DeleteObject.');
    const object = s3Mock.commandCalls(PutObjectCommand)[0].args[0].input.Key as string;
    expect(log).toContain(`The check object stays at ${object}.`);
    expect(log).toContain('All required checks passed.');
  });

  it('names Object Lock when the write fails for a reason other than a denial', async () => {
    healthyBucket();
    s3Mock
      .on(PutObjectCommand)
      .rejects(
        s3Error(
          'InvalidRequest',
          400,
          'Content-MD5 OR x-amz-checksum- HTTP header is required for Put Object requests with Object Lock parameters'
        )
      );
    await checkImpl();
    expect(tableResults(host)[1]).toEqual(['Write an object', 'FAILED']);
    expect(host.infos.join('\n')).toContain('Object Lock');
  });

  it('counts every failed check in the last line', async () => {
    healthyBucket();
    s3Mock.on(ListObjectsV2Command).rejects(s3Error('AccessDenied', 403));
    s3Mock.on(PutObjectCommand).rejects(s3Error('AccessDenied', 403));
    await checkImpl();
    expect(host.failed).toEqual(['Cloud cache check failed: 2 of 5 checks.']);
    expect(host.infos.join('\n')).toContain('2 checks failed.');
  });

  describe('read-only', () => {
    beforeEach(() => {
      setHost((host = fakeHost({ ...BASE_INPUTS, 'read-only': 'true' })));
    });

    it('lists and reads a missing object, and writes nothing', async () => {
      healthyBucket();
      s3Mock.on(HeadObjectCommand).rejects(s3Error('NotFound', 404));
      await checkImpl();

      expect(tableResults(host)).toEqual([
        ['List the bucket', 'ok'],
        ['Read an object', 'ok'],
      ]);
      expect(s3Mock.commandCalls(HeadObjectCommand)[0].args[0].input).toMatchObject({
        Bucket: 'cache-bucket',
      });
      expect(s3Mock.commandCalls(HeadObjectCommand)[0].args[0].input.Key).toMatch(
        new RegExp(`^octo/app/\\${CHECK_OBJECT_NAME}-.+-missing$`)
      );
      expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
      expect(s3Mock.commandCalls(CreateMultipartUploadCommand)).toHaveLength(0);
      expect(s3Mock.commandCalls(AbortMultipartUploadCommand)).toHaveLength(0);
      expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(0);
      expect(host.outputs.get(Outputs.CheckResult)).toBe('ok');
      expect(host.infos).toContain('All 2 checks passed.');
    });

    it('accepts an object that exists', async () => {
      healthyBucket();
      await checkImpl();
      expect(tableResults(host)[1]).toEqual(['Read an object', 'ok']);
    });

    it('fails on a 403 from the read', async () => {
      healthyBucket();
      s3Mock.on(HeadObjectCommand).rejects(s3Error('Forbidden', 403, 'UnknownError'));
      await checkImpl();
      expect(tableResults(host)[1]).toEqual(['Read an object', 'FAILED']);
      expect(host.failed).toEqual(['Cloud cache check failed: 1 of 2 checks.']);
      expect(host.outputs.get(Outputs.CheckResult)).toBe('failed');
    });

    it('names s3:GetObject only when the list passed', async () => {
      healthyBucket();
      s3Mock.on(HeadObjectCommand).rejects(s3Error('Forbidden', 403, 'UnknownError'));
      await checkImpl();
      const log = host.infos.join('\n');
      expect(log).toContain('Give it s3:GetObject');
      expect(log).not.toContain('HeadObject of a key with no object');
    });

    it('names s3:ListBucket for a 403 from the read when the list was also denied', async () => {
      healthyBucket();
      s3Mock.on(ListObjectsV2Command).rejects(s3Error('AccessDenied', 403));
      s3Mock.on(HeadObjectCommand).rejects(s3Error('Forbidden', 403, 'UnknownError'));
      await checkImpl();
      expect(tableResults(host)).toEqual([
        ['List the bucket', 'FAILED'],
        ['Read an object', 'FAILED'],
      ]);
      expect(host.outputs.get(Outputs.CheckResult)).toBe('failed');
      const log = host.infos.join('\n');
      expect(log).toContain(
        'Without s3:ListBucket, AWS S3 returns 403, not 404, for HeadObject of a key with no object.'
      );
      expect(log).toContain('s3:ListBucket');
      expect(log).toContain('s3:GetObject');
    });
  });

  it('writes the summary only when job-summary is on', async () => {
    healthyBucket();
    await checkImpl();
    expect(host.summaryParts[0]).toBe('# Cloud cache check');
    expect(host.summaryWrites).toBe(1);

    setHost((host = fakeHost({ ...BASE_INPUTS, 'job-summary': 'false' })));
    await checkImpl();
    expect(host.summaryParts).toEqual([]);
    expect(host.summaryWrites).toBe(0);
  });

  it('escapes the HTML in the summary', async () => {
    healthyBucket();
    s3Mock.on(PutObjectCommand).rejects(s3Error('InvalidRequest', 400, 'bad <b>request</b>'));
    await checkImpl();
    expect(JSON.stringify(host.summaryParts)).not.toContain('<b>');
  });

  it('fails with the message and sets the output when the storage cannot be set up', async () => {
    setHost((host = fakeHost({ ...BASE_INPUTS, bucket: '' })));
    await checkImpl();
    expect(host.failed[0]).toMatch(/Bucket name is required/);
    expect(host.outputs.get(Outputs.CheckResult)).toBe('failed');
  });
});
