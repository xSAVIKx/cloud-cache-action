import * as fs from 'node:fs';
import * as path from 'node:path';
import { HeadObjectCommand, ListMultipartUploadsCommand, type S3Client } from '@aws-sdk/client-s3';
import { CHECK_OBJECT_NAME, checkImpl } from '../../src/core/checkImpl';
import {
  createTestS3Client,
  deleteTestPrefix,
  getTestS3Config,
  prepareTestBucket,
} from '../support/s3Server';
import { makeTempDir, removeDir, setEnv } from '../support/tempTree';

const s3 = getTestS3Config();
const runId = `${Date.now()}-${process.pid}`;
const repository = `cloud-cache-it/check-${runId}`;
let available = false;
let client: S3Client;
let scratch: string;
let outputFile: string;
let restoreEnv: () => void;

const itS3 = (name: string, fn: () => Promise<void>, timeout = 60_000): void => {
  it(
    name,
    async () => {
      if (!available) {
        console.log(
          `Skipping "${name}": no S3 server at ${s3.endpoint} (set REQUIRE_S3=1 to fail instead).`
        );
        return;
      }
      await fn();
    },
    timeout
  );
};

function setInputs(values: Record<string, string>): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('INPUT_')) {
      delete process.env[key];
    }
  }
  const all: Record<string, string> = {
    bucket: s3.bucket,
    endpoint: s3.endpoint,
    region: s3.region,
    provider: s3.provider,
    'access-key': s3.accessKeyId,
    'secret-key': s3.secretAccessKey,
    'force-path-style': 'true',
    ...values,
  };
  for (const [name, value] of Object.entries(all)) {
    process.env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`] = value;
  }
}

function takeOutputs(): Record<string, string> {
  const text = fs.readFileSync(outputFile, 'utf8');
  fs.writeFileSync(outputFile, '');
  const outputs: Record<string, string> = {};
  for (const match of text.matchAll(
    /^(.+?)<<(ghadelimiter_[0-9a-f-]+)\r?\n([\s\S]*?)\r?\n\2\r?$/gm
  )) {
    outputs[match[1]] = match[3];
  }
  return outputs;
}

async function objectExists(key: string): Promise<boolean> {
  try {
    await client.send(new HeadObjectCommand({ Bucket: s3.bucket, Key: key }));
    return true;
  } catch {
    return false;
  }
}

beforeAll(async () => {
  available = await prepareTestBucket(s3);
  client = createTestS3Client(s3);
});

afterAll(async () => {
  if (available) {
    await deleteTestPrefix(s3, `${repository}/`);
  }
  client.destroy();
});

beforeEach(() => {
  scratch = makeTempDir('check-run');
  outputFile = path.join(scratch, 'output.txt');
  fs.writeFileSync(outputFile, '');
  restoreEnv = setEnv({
    GITHUB_WORKSPACE: scratch,
    GITHUB_OUTPUT: outputFile,
    GITHUB_REPOSITORY: repository,
    GITHUB_STEP_SUMMARY: undefined,
  });
  process.exitCode = undefined;
});

afterEach(() => {
  process.exitCode = undefined;
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('INPUT_')) {
      delete process.env[key];
    }
  }
  restoreEnv();
  removeDir(scratch);
});

describe('checkImpl integration', () => {
  itS3('passes on the test server and leaves no object and no upload', async () => {
    setInputs({ prefix: 'ci/' });
    await checkImpl();
    expect(process.exitCode ?? 0).toBe(0);
    expect(takeOutputs()['check-result']).toBe('ok');

    expect(await objectExists(`${repository}/ci/${CHECK_OBJECT_NAME}`)).toBe(false);
    const uploads = await client.send(
      new ListMultipartUploadsCommand({ Bucket: s3.bucket, Prefix: `${repository}/` })
    );
    expect(uploads.Uploads ?? []).toEqual([]);
  });

  itS3('passes a second time, because the check object has a fixed key', async () => {
    setInputs({});
    await checkImpl();
    await checkImpl();
    expect(process.exitCode ?? 0).toBe(0);
  });

  itS3('passes in read-only mode and writes nothing', async () => {
    setInputs({ 'read-only': 'true', prefix: 'ro/' });
    await checkImpl();
    expect(process.exitCode ?? 0).toBe(0);
    expect(takeOutputs()['check-result']).toBe('ok');
    expect(await objectExists(`${repository}/ro/${CHECK_OBJECT_NAME}`)).toBe(false);
  });

  itS3('fails with a wrong secret key', async () => {
    setInputs({ 'secret-key': 'not-the-secret' });
    await checkImpl();
    expect(process.exitCode).toBe(1);
    expect(takeOutputs()['check-result']).toBe('failed');
  });

  itS3('fails for a bucket that does not exist', async () => {
    setInputs({ bucket: `no-such-bucket-${runId}` });
    await checkImpl();
    expect(process.exitCode).toBe(1);
    expect(takeOutputs()['check-result']).toBe('failed');
  });
});
