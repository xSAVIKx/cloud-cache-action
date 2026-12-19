import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  type S3Client,
} from '@aws-sdk/client-s3';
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

/** The keys of the check objects under a folder. Each run has its own key. */
async function checkObjectsIn(folder: string): Promise<string[]> {
  const listed = await client.send(
    new ListObjectsV2Command({ Bucket: s3.bucket, Prefix: `${folder}${CHECK_OBJECT_NAME}` })
  );
  return (listed.Contents ?? []).map((object) => object.Key as string);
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
    setInputs({ prefix: 'ci' });
    await checkImpl();
    expect(process.exitCode ?? 0).toBe(0);
    expect(takeOutputs()['check-result']).toBe('ok');

    expect(await checkObjectsIn(`${repository}/ci/`)).toEqual([]);
    const uploads = await client.send(
      new ListMultipartUploadsCommand({ Bucket: s3.bucket, Prefix: `${repository}/` })
    );
    expect(uploads.Uploads ?? []).toEqual([]);
  });

  itS3('passes two runs at the same time, because each run has its own key', async () => {
    setInputs({});
    await Promise.all([checkImpl(), checkImpl()]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(await checkObjectsIn(`${repository}/`)).toEqual([]);
  });

  itS3('passes in read-only mode and writes nothing', async () => {
    setInputs({ 'read-only': 'true', prefix: 'ro/' });
    await checkImpl();
    expect(process.exitCode ?? 0).toBe(0);
    expect(takeOutputs()['check-result']).toBe('ok');
    expect(await checkObjectsIn(`${repository}/ro/`)).toEqual([]);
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
