import { jest } from '@jest/globals';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Inputs } from '../../src/constants';

const mockGetInput = jest.fn<(name: string) => string>();
const mockDebug = jest.fn<(message: string) => void>();
const mockWarning = jest.fn<(message: string) => void>();
const mockInfo = jest.fn<(message: string) => void>();

jest.unstable_mockModule('@actions/core', () => ({
  getInput: mockGetInput,
  debug: mockDebug,
  warning: mockWarning,
  info: mockInfo,
}));

const { CompleteMultipartUploadCommand, GetObjectCommand, HeadObjectCommand, UploadPartCommand } =
  await import('@aws-sdk/client-s3');
const {
  createStorageContext,
  credentialSources,
  storageTimeouts,
  useSdkChecksums,
  useUnsignedPayload,
} = await import('../../src/storage/client');

describe('Storage Client Context Factory', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    mockGetInput.mockReturnValue('');
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('throws an error if bucket name is not provided', () => {
    delete process.env.AWS_S3_BUCKET;
    delete process.env.S3_BUCKET;

    expect(() => createStorageContext({ maxAttempts: 1 })).toThrow('Bucket name is required');
  });

  it('initializes client from input parameters', () => {
    mockGetInput.mockImplementation((name: string) => {
      switch (name) {
        case Inputs.Bucket:
          return 'my-test-bucket';
        case Inputs.Region:
          return 'eu-central-1';
        case Inputs.Endpoint:
          return 'https://s3.eu-central-1.amazonaws.com';
        case Inputs.AccessKey:
          return 'MOCK_KEY';
        case Inputs.SecretKey:
          return 'MOCK_SECRET';
        case Inputs.SessionToken:
          return 'MOCK_TOKEN';
        case Inputs.ForcePathStyle:
          return 'true';
        default:
          return '';
      }
    });

    const context = createStorageContext({ maxAttempts: 1 });

    expect(context.bucket).toBe('my-test-bucket');
    expect(context.providerConfig.region).toBe('eu-central-1');
    expect(context.providerConfig.forcePathStyle).toBe(true);
    expect(context.client).toBeDefined();
  });

  it('falls back to environment variables when inputs are missing', () => {
    process.env.AWS_S3_BUCKET = 'env-bucket';
    process.env.AWS_REGION = 'us-west-2';
    process.env.AWS_ACCESS_KEY_ID = 'ENV_KEY';
    process.env.AWS_SECRET_ACCESS_KEY = 'ENV_SECRET';

    const context = createStorageContext({ maxAttempts: 1 });

    expect(context.bucket).toBe('env-bucket');
    expect(context.providerConfig.region).toBe('us-west-2');
  });

  it('handles custom S3-compatible provider endpoint without explicit credentials', () => {
    mockGetInput.mockImplementation((name: string) => {
      if (name === Inputs.Bucket) return 'garage-bucket';
      if (name === Inputs.Endpoint) return 'http://127.0.0.1:3900';
      return '';
    });

    const context = createStorageContext({ maxAttempts: 1 });

    expect(context.bucket).toBe('garage-bucket');
    expect(context.providerConfig.provider).toBe('garage');
    expect(context.providerConfig.forcePathStyle).toBe(true);
  });

  const inputsOf =
    (values: Record<string, string>) =>
    (name: string): string =>
      values[name] ?? '';

  describe('endpoint from the environment', () => {
    const endpointOf = async (): Promise<string | undefined> => {
      const { client } = createStorageContext({ maxAttempts: 1 });
      const endpoint = await client.config.endpoint?.();
      return endpoint && `${endpoint.protocol}//${endpoint.hostname}`;
    };

    beforeEach(() => {
      delete process.env.AWS_ENDPOINT_URL;
      delete process.env.AWS_ENDPOINT_URL_S3;
      mockGetInput.mockImplementation(inputsOf({ [Inputs.Bucket]: 'bucket' }));
    });

    it('prefers AWS_ENDPOINT_URL_S3 over AWS_ENDPOINT_URL', async () => {
      process.env.AWS_ENDPOINT_URL = 'http://localstack.test:4566';
      process.env.AWS_ENDPOINT_URL_S3 = 'https://r2.test';
      await expect(endpointOf()).resolves.toBe('https://r2.test');
    });

    it('uses AWS_ENDPOINT_URL when AWS_ENDPOINT_URL_S3 is not set', async () => {
      process.env.AWS_ENDPOINT_URL = 'http://localstack.test:4566';
      await expect(endpointOf()).resolves.toBe('http://localstack.test');
    });
  });

  describe('CLOUD_CACHE_* job variables', () => {
    const STORAGE_ENV = [
      'CLOUD_CACHE_BUCKET',
      'CLOUD_CACHE_ENDPOINT',
      'CLOUD_CACHE_REGION',
      'CLOUD_CACHE_ACCESS_KEY',
      'CLOUD_CACHE_SECRET_KEY',
      'CLOUD_CACHE_SESSION_TOKEN',
      'AWS_S3_BUCKET',
      'S3_BUCKET',
      'AWS_ENDPOINT_URL',
      'AWS_ENDPOINT_URL_S3',
      'AWS_REGION',
      'AWS_DEFAULT_REGION',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_SESSION_TOKEN',
    ];

    beforeEach(() => {
      for (const name of STORAGE_ENV) delete process.env[name];
    });

    type Ctx = ReturnType<typeof createStorageContext>;
    const reads: Record<string, (ctx: Ctx) => Promise<string | undefined>> = {
      bucket: async (ctx) => ctx.bucket,
      endpoint: async (ctx) => {
        const endpoint = await ctx.client.config.endpoint?.();
        return endpoint && `${endpoint.protocol}//${endpoint.hostname}`;
      },
      region: async (ctx) => ctx.providerConfig.region,
      'access-key': async (ctx) => (await ctx.client.config.credentials()).accessKeyId,
      'secret-key': async (ctx) => (await ctx.client.config.credentials()).secretAccessKey,
      'session-token': async (ctx) => (await ctx.client.config.credentials()).sessionToken,
    };
    /** A value for the input that tells where it came from. An endpoint must be a URL. */
    const valueOf = (input: string, source: string): string =>
      input === 'endpoint' ? `https://${source.toLowerCase().replace(/_/g, '-')}.test` : source;

    /**
     * The input, its CLOUD_CACHE_* variable, and its first AWS_* variable. The credentials resolve
     * as one set, so the 'credentials as one set' tests below cover them.
     */
    const NAMES: [string, string, string][] = [
      ['bucket', 'CLOUD_CACHE_BUCKET', 'AWS_S3_BUCKET'],
      ['endpoint', 'CLOUD_CACHE_ENDPOINT', 'AWS_ENDPOINT_URL_S3'],
      ['region', 'CLOUD_CACHE_REGION', 'AWS_REGION'],
    ];

    /** Inputs that make a valid context, without the input under test. */
    const baseInputs = (without: string): Record<string, string> => {
      const inputs: Record<string, string> = {
        [Inputs.Bucket]: 'base-bucket',
        [Inputs.AccessKey]: 'BASE_KEY',
        [Inputs.SecretKey]: 'BASE_SECRET',
      };
      delete inputs[without];
      return inputs;
    };

    it.each(NAMES)('reads %s from %s when the input is not set', async (input, cloud) => {
      mockGetInput.mockImplementation(inputsOf(baseInputs(input)));
      process.env[cloud] = valueOf(input, cloud);
      const ctx = createStorageContext({ maxAttempts: 1 });
      await expect(reads[input](ctx)).resolves.toBe(valueOf(input, cloud));
    });

    it.each(NAMES)('prefers the %s input over %s', async (input, cloud) => {
      const inputs = baseInputs(input);
      inputs[input] = valueOf(input, 'FROM_INPUT');
      mockGetInput.mockImplementation(inputsOf(inputs));
      process.env[cloud] = valueOf(input, cloud);
      const ctx = createStorageContext({ maxAttempts: 1 });
      await expect(reads[input](ctx)).resolves.toBe(valueOf(input, 'FROM_INPUT'));
    });

    it.each(NAMES)('for %s, prefers %s over %s', async (input, cloud, aws) => {
      mockGetInput.mockImplementation(inputsOf(baseInputs(input)));
      process.env[cloud] = valueOf(input, cloud);
      process.env[aws] = valueOf(input, aws);
      const ctx = createStorageContext({ maxAttempts: 1 });
      await expect(reads[input](ctx)).resolves.toBe(valueOf(input, cloud));
    });

    it.each(NAMES)('for %s, ignores an empty %s and reads %s', async (input, cloud, aws) => {
      mockGetInput.mockImplementation(inputsOf(baseInputs(input)));
      process.env[cloud] = '';
      process.env[aws] = valueOf(input, aws);
      const ctx = createStorageContext({ maxAttempts: 1 });
      await expect(reads[input](ctx)).resolves.toBe(valueOf(input, aws));
    });

    it.each([
      [Inputs.AccessKeyCamel, 'access-key', 'CLOUD_CACHE_ACCESS_KEY'],
      [Inputs.SecretKeyCamel, 'secret-key', 'CLOUD_CACHE_SECRET_KEY'],
      [Inputs.SessionTokenCamel, 'session-token', 'CLOUD_CACHE_SESSION_TOKEN'],
    ])('prefers the %s alias input over %s', async (alias, input, cloud) => {
      const inputs = baseInputs(input);
      inputs[alias] = 'FROM_ALIAS';
      mockGetInput.mockImplementation(inputsOf(inputs));
      process.env[cloud] = cloud;
      const ctx = createStorageContext({ maxAttempts: 1 });
      await expect(reads[input](ctx)).resolves.toBe('FROM_ALIAS');
    });

    it.each(NAMES)('for %s, trims %s', async (input, cloud) => {
      mockGetInput.mockImplementation(inputsOf(baseInputs(input)));
      process.env[cloud] = `  ${valueOf(input, cloud)}\n`;
      const ctx = createStorageContext({ maxAttempts: 1 });
      await expect(reads[input](ctx)).resolves.toBe(valueOf(input, cloud));
    });

    it.each(NAMES)(
      'for %s, ignores a white-space-only %s and reads %s',
      async (input, cloud, aws) => {
        mockGetInput.mockImplementation(inputsOf(baseInputs(input)));
        process.env[cloud] = ' \n ';
        process.env[aws] = valueOf(input, aws);
        const ctx = createStorageContext({ maxAttempts: 1 });
        await expect(reads[input](ctx)).resolves.toBe(valueOf(input, aws));
      }
    );

    describe('credentials as one set', () => {
      const credentialsOf = async (ctx: Ctx) => {
        const { accessKeyId, secretAccessKey, sessionToken } =
          await ctx.client.config.credentials();
        return { accessKeyId, secretAccessKey, sessionToken };
      };
      const run = (inputs: Record<string, string>, env: Record<string, string>): Ctx => {
        mockGetInput.mockImplementation(inputsOf({ [Inputs.Bucket]: 'bucket', ...inputs }));
        Object.assign(process.env, env);
        return createStorageContext({ maxAttempts: 1 });
      };
      const ONLY_ONE = expect.stringContaining('Only one of access-key and secret-key is set');
      const CLOUD_PAIR = { CLOUD_CACHE_ACCESS_KEY: 'CC_KEY', CLOUD_CACHE_SECRET_KEY: 'CC_SECRET' };
      const AWS_SET = {
        AWS_ACCESS_KEY_ID: 'AWS_KEY',
        AWS_SECRET_ACCESS_KEY: 'AWS_SECRET',
        AWS_SESSION_TOKEN: 'AWS_TOKEN',
      };
      const INPUT_PAIR = { [Inputs.AccessKey]: 'IN_KEY', [Inputs.SecretKey]: 'IN_SECRET' };

      it('does not send AWS_SESSION_TOKEN with the CLOUD_CACHE_* key pair', async () => {
        const ctx = run({}, { ...CLOUD_PAIR, ...AWS_SET });
        await expect(credentialsOf(ctx)).resolves.toEqual({
          accessKeyId: 'CC_KEY',
          secretAccessKey: 'CC_SECRET',
          sessionToken: undefined,
        });
      });

      it('sends CLOUD_CACHE_SESSION_TOKEN with the CLOUD_CACHE_* key pair', async () => {
        const ctx = run({}, { ...CLOUD_PAIR, CLOUD_CACHE_SESSION_TOKEN: 'CC_TOKEN', ...AWS_SET });
        await expect(credentialsOf(ctx)).resolves.toEqual({
          accessKeyId: 'CC_KEY',
          secretAccessKey: 'CC_SECRET',
          sessionToken: 'CC_TOKEN',
        });
      });

      it('does not pair CLOUD_CACHE_SECRET_KEY with AWS_ACCESS_KEY_ID', async () => {
        const ctx = run({}, { CLOUD_CACHE_SECRET_KEY: 'CC_SECRET', ...AWS_SET });
        expect(mockWarning).toHaveBeenCalledWith(
          expect.stringContaining('CLOUD_CACHE_SECRET_KEY is set without CLOUD_CACHE_ACCESS_KEY')
        );
        // The SDK default chain then reads the AWS_* set from the environment, as one set.
        await expect(credentialsOf(ctx)).resolves.toEqual({
          accessKeyId: 'AWS_KEY',
          secretAccessKey: 'AWS_SECRET',
          sessionToken: 'AWS_TOKEN',
        });
      });

      it('does not pair CLOUD_CACHE_ACCESS_KEY with AWS_SECRET_ACCESS_KEY', async () => {
        const ctx = run({}, { CLOUD_CACHE_ACCESS_KEY: 'CC_KEY', ...AWS_SET });
        expect(mockWarning).toHaveBeenCalledWith(
          expect.stringContaining('CLOUD_CACHE_ACCESS_KEY is set without CLOUD_CACHE_SECRET_KEY')
        );
        expect(mockWarning).not.toHaveBeenCalledWith(ONLY_ONE);
        await expect(credentialsOf(ctx)).resolves.toMatchObject({ accessKeyId: 'AWS_KEY' });
      });

      it('fills a single key input from AWS_*, not from CLOUD_CACHE_*', async () => {
        const ctx = run({ [Inputs.AccessKey]: 'IN_KEY' }, { ...CLOUD_PAIR, ...AWS_SET });
        expect(mockWarning).not.toHaveBeenCalled();
        await expect(credentialsOf(ctx)).resolves.toEqual({
          accessKeyId: 'IN_KEY',
          secretAccessKey: 'AWS_SECRET',
          sessionToken: 'AWS_TOKEN',
        });
      });

      it('ignores the session-token input with the CLOUD_CACHE_* key pair', async () => {
        const ctx = run({ [Inputs.SessionToken]: 'IN_TOKEN' }, { ...CLOUD_PAIR, ...AWS_SET });
        await expect(credentialsOf(ctx)).resolves.toEqual({
          accessKeyId: 'CC_KEY',
          secretAccessKey: 'CC_SECRET',
          sessionToken: undefined,
        });
        expect(mockWarning).toHaveBeenCalledWith(expect.stringContaining('ignoring session-token'));
        expect(mockWarning.mock.calls.flat().join('\n')).not.toContain('IN_TOKEN');
      });

      it('takes the key inputs over the CLOUD_CACHE_* set, without its token', async () => {
        const ctx = run(INPUT_PAIR, { ...CLOUD_PAIR, CLOUD_CACHE_SESSION_TOKEN: 'CC_TOKEN' });
        await expect(credentialsOf(ctx)).resolves.toEqual({
          accessKeyId: 'IN_KEY',
          secretAccessKey: 'IN_SECRET',
          sessionToken: undefined,
        });
      });

      it('sends the session-token input with the key inputs', async () => {
        const ctx = run({ ...INPUT_PAIR, [Inputs.SessionToken]: 'IN_TOKEN' }, AWS_SET);
        await expect(credentialsOf(ctx)).resolves.toEqual({
          accessKeyId: 'IN_KEY',
          secretAccessKey: 'IN_SECRET',
          sessionToken: 'IN_TOKEN',
        });
      });

      it('reads the camelCase aliases as the input set', async () => {
        const ctx = run(
          {
            [Inputs.AccessKeyCamel]: 'ALIAS_KEY',
            [Inputs.SecretKeyCamel]: 'ALIAS_SECRET',
            [Inputs.SessionTokenCamel]: 'ALIAS_TOKEN',
          },
          { ...CLOUD_PAIR, ...AWS_SET }
        );
        await expect(credentialsOf(ctx)).resolves.toEqual({
          accessKeyId: 'ALIAS_KEY',
          secretAccessKey: 'ALIAS_SECRET',
          sessionToken: 'ALIAS_TOKEN',
        });
      });

      it('sends AWS_SESSION_TOKEN with the key inputs', async () => {
        const ctx = run(INPUT_PAIR, { AWS_SESSION_TOKEN: 'AWS_TOKEN' });
        await expect(credentialsOf(ctx)).resolves.toEqual({
          accessKeyId: 'IN_KEY',
          secretAccessKey: 'IN_SECRET',
          sessionToken: 'AWS_TOKEN',
        });
      });

      it('reads the AWS_* set when no input and no CLOUD_CACHE_* key is set', async () => {
        const ctx = run({}, { CLOUD_CACHE_SESSION_TOKEN: 'CC_TOKEN', ...AWS_SET });
        await expect(credentialsOf(ctx)).resolves.toEqual({
          accessKeyId: 'AWS_KEY',
          secretAccessKey: 'AWS_SECRET',
          sessionToken: 'AWS_TOKEN',
        });
        expect(mockWarning).toHaveBeenCalledWith(
          expect.stringContaining('CLOUD_CACHE_SESSION_TOKEN is set without')
        );
      });

      // The inputs and the AWS_* variables mix value by value. Setups that work with this stay.
      describe('mixed inputs and AWS_* variables', () => {
        it('sends the session-token input with the AWS_* key pair', async () => {
          const ctx = run(
            { [Inputs.SessionToken]: 'IN_TOKEN' },
            { AWS_ACCESS_KEY_ID: 'AWS_KEY', AWS_SECRET_ACCESS_KEY: 'AWS_SECRET' }
          );
          await expect(credentialsOf(ctx)).resolves.toEqual({
            accessKeyId: 'AWS_KEY',
            secretAccessKey: 'AWS_SECRET',
            sessionToken: 'IN_TOKEN',
          });
          expect(mockWarning).not.toHaveBeenCalled();
        });

        it('sends the access-key input with AWS_SECRET_ACCESS_KEY', async () => {
          const ctx = run(
            { [Inputs.AccessKey]: 'IN_KEY' },
            { AWS_SECRET_ACCESS_KEY: 'AWS_SECRET' }
          );
          await expect(credentialsOf(ctx)).resolves.toEqual({
            accessKeyId: 'IN_KEY',
            secretAccessKey: 'AWS_SECRET',
            sessionToken: undefined,
          });
          expect(mockWarning).not.toHaveBeenCalled();
        });

        it('sends the secret-key input with AWS_ACCESS_KEY_ID and AWS_SESSION_TOKEN', async () => {
          const ctx = run(
            { [Inputs.SecretKey]: 'IN_SECRET' },
            { AWS_ACCESS_KEY_ID: 'AWS_KEY', AWS_SESSION_TOKEN: 'AWS_TOKEN' }
          );
          await expect(credentialsOf(ctx)).resolves.toEqual({
            accessKeyId: 'AWS_KEY',
            secretAccessKey: 'IN_SECRET',
            sessionToken: 'AWS_TOKEN',
          });
        });

        it('fills a key input from AWS_* also when the CLOUD_CACHE_* pair is set', async () => {
          const ctx = run(
            { [Inputs.SecretKey]: 'IN_SECRET' },
            { ...CLOUD_PAIR, CLOUD_CACHE_SESSION_TOKEN: 'CC_TOKEN', ...AWS_SET }
          );
          await expect(credentialsOf(ctx)).resolves.toEqual({
            accessKeyId: 'AWS_KEY',
            secretAccessKey: 'IN_SECRET',
            sessionToken: 'AWS_TOKEN',
          });
          expect(mockWarning).not.toHaveBeenCalled();
        });

        it('warns for one key input when AWS_* has no partner', () => {
          run({ [Inputs.AccessKey]: 'IN_KEY' }, {});
          expect(mockWarning).toHaveBeenCalledWith(ONLY_ONE);
        });
      });

      it('trims the CLOUD_CACHE_* keys', async () => {
        const ctx = run(
          {},
          { CLOUD_CACHE_ACCESS_KEY: ' CC_KEY\n', CLOUD_CACHE_SECRET_KEY: 'CC_SECRET\n' }
        );
        await expect(credentialsOf(ctx)).resolves.toMatchObject({
          accessKeyId: 'CC_KEY',
          secretAccessKey: 'CC_SECRET',
        });
      });

      it('treats white-space-only CLOUD_CACHE_* keys as unset', async () => {
        const ctx = run(
          {},
          { CLOUD_CACHE_ACCESS_KEY: '  ', CLOUD_CACHE_SECRET_KEY: '\n', ...AWS_SET }
        );
        expect(mockWarning).not.toHaveBeenCalled();
        await expect(credentialsOf(ctx)).resolves.toEqual({
          accessKeyId: 'AWS_KEY',
          secretAccessKey: 'AWS_SECRET',
          sessionToken: 'AWS_TOKEN',
        });
      });
    });

    describe('credentialSources', () => {
      const sourcesOf = (inputs: Record<string, string>, env: Record<string, string>) => {
        mockGetInput.mockImplementation(inputsOf(inputs));
        Object.assign(process.env, env);
        return credentialSources();
      };
      const NONE = { accessKey: '', secretKey: '', sessionToken: '' };

      it('names the inputs for the key inputs, and AWS_SESSION_TOKEN for the token', () => {
        expect(
          sourcesOf(
            { [Inputs.AccessKey]: 'IN_KEY', [Inputs.SecretKey]: 'IN_SECRET' },
            { CLOUD_CACHE_ACCESS_KEY: 'CC_KEY', CLOUD_CACHE_SECRET_KEY: 'CC_SECRET' }
          )
        ).toEqual({ accessKey: 'access-key', secretKey: 'secret-key', sessionToken: '' });
        expect(
          sourcesOf(
            {
              [Inputs.AccessKey]: 'IN_KEY',
              [Inputs.SecretKey]: 'IN_SECRET',
              [Inputs.SessionToken]: 'IN_TOKEN',
            },
            {}
          )
        ).toEqual({
          accessKey: 'access-key',
          secretKey: 'secret-key',
          sessionToken: 'session-token',
        });
      });

      it('names the CLOUD_CACHE_* variables when the pair is set', () => {
        expect(
          sourcesOf(
            {},
            {
              CLOUD_CACHE_ACCESS_KEY: 'CC_KEY',
              CLOUD_CACHE_SECRET_KEY: 'CC_SECRET',
              CLOUD_CACHE_SESSION_TOKEN: 'CC_TOKEN',
              AWS_SESSION_TOKEN: 'AWS_TOKEN',
            }
          )
        ).toEqual({
          accessKey: 'CLOUD_CACHE_ACCESS_KEY',
          secretKey: 'CLOUD_CACHE_SECRET_KEY',
          sessionToken: 'CLOUD_CACHE_SESSION_TOKEN',
        });
      });

      it('gives no token name for the CLOUD_CACHE_* pair without a CLOUD_CACHE_* token', () => {
        expect(
          sourcesOf(
            {},
            {
              CLOUD_CACHE_ACCESS_KEY: 'CC_KEY',
              CLOUD_CACHE_SECRET_KEY: 'CC_SECRET',
              AWS_SESSION_TOKEN: 'AWS_TOKEN',
            }
          ).sessionToken
        ).toBe('');
      });

      it('names the AWS_* variables when only they are set', () => {
        expect(
          sourcesOf(
            {},
            {
              AWS_ACCESS_KEY_ID: 'AWS_KEY',
              AWS_SECRET_ACCESS_KEY: 'AWS_SECRET',
              AWS_SESSION_TOKEN: 'AWS_TOKEN',
            }
          )
        ).toEqual({
          accessKey: 'AWS_ACCESS_KEY_ID',
          secretKey: 'AWS_SECRET_ACCESS_KEY',
          sessionToken: 'AWS_SESSION_TOKEN',
        });
      });

      it('names no source when nothing is set', () => {
        expect(sourcesOf({}, {})).toEqual(NONE);
      });

      it('names no source for a CLOUD_CACHE_* key without its partner', () => {
        expect(sourcesOf({}, { CLOUD_CACHE_ACCESS_KEY: 'CC_KEY' })).toEqual(NONE);
      });

      it('logs nothing', () => {
        sourcesOf(
          { [Inputs.SessionToken]: 'IN_TOKEN' },
          { CLOUD_CACHE_ACCESS_KEY: 'CC_KEY', CLOUD_CACHE_SESSION_TOKEN: 'CC_TOKEN' }
        );
        expect(mockWarning).not.toHaveBeenCalled();
        expect(mockDebug).not.toHaveBeenCalled();
      });
    });

    it('names CLOUD_CACHE_BUCKET in the error when no bucket is set', () => {
      expect(() => createStorageContext({ maxAttempts: 1 })).toThrow('CLOUD_CACHE_BUCKET');
    });

    it('logs no credential from the CLOUD_CACHE_* variables', () => {
      process.env.CLOUD_CACHE_BUCKET = 'env-bucket';
      process.env.CLOUD_CACHE_ENDPOINT = 'https://user:endpoint-password@r2.test';
      process.env.CLOUD_CACHE_ACCESS_KEY = 'ENV_ACCESS_KEY_VALUE';
      process.env.CLOUD_CACHE_SECRET_KEY = 'ENV_SECRET_KEY_VALUE';
      process.env.CLOUD_CACHE_SESSION_TOKEN = 'ENV_SESSION_TOKEN_VALUE';
      createStorageContext({ maxAttempts: 1 });
      const logged = [...mockDebug.mock.calls, ...mockInfo.mock.calls, ...mockWarning.mock.calls]
        .map(([message]) => message)
        .join('\n');
      expect(logged).toContain('r2.test');
      for (const secret of [
        'endpoint-password',
        'ENV_ACCESS_KEY_VALUE',
        'ENV_SECRET_KEY_VALUE',
        'ENV_SESSION_TOKEN_VALUE',
      ]) {
        expect(logged).not.toContain(secret);
      }
    });

    it('redacts an endpoint from CLOUD_CACHE_ENDPOINT as it redacts the input', () => {
      const endpoint = 'https://user:endpoint-password@r2.test';
      const debugText = (): string => mockDebug.mock.calls.map(([message]) => message).join('\n');

      mockGetInput.mockImplementation(
        inputsOf({ [Inputs.Bucket]: 'bucket', [Inputs.Endpoint]: endpoint })
      );
      createStorageContext({ maxAttempts: 1 });
      const fromInput = debugText();

      mockDebug.mockClear();
      mockGetInput.mockImplementation(inputsOf({ [Inputs.Bucket]: 'bucket' }));
      process.env.CLOUD_CACHE_ENDPOINT = endpoint;
      createStorageContext({ maxAttempts: 1 });

      expect(fromInput).toContain('r2.test');
      expect(fromInput).not.toContain('endpoint-password');
      expect(debugText()).toBe(fromInput);
    });

    it('warns without the value when only CLOUD_CACHE_SECRET_KEY is set', () => {
      process.env.CLOUD_CACHE_BUCKET = 'env-bucket';
      process.env.CLOUD_CACHE_SECRET_KEY = 'ENV_SECRET_KEY_VALUE';
      createStorageContext({ maxAttempts: 1 });
      expect(mockWarning).toHaveBeenCalledWith(
        expect.stringContaining('CLOUD_CACHE_SECRET_KEY is set without CLOUD_CACHE_ACCESS_KEY')
      );
      expect(mockWarning.mock.calls.flat().join('\n')).not.toContain('ENV_SECRET_KEY_VALUE');
    });
  });

  describe('region redirects', () => {
    it('follows them on AWS when no endpoint is set', () => {
      delete process.env.AWS_ENDPOINT_URL;
      delete process.env.AWS_ENDPOINT_URL_S3;
      mockGetInput.mockImplementation(inputsOf({ [Inputs.Bucket]: 'bucket' }));
      const { client } = createStorageContext({ maxAttempts: 1 });
      expect(client.config.followRegionRedirects).toBe(true);
    });

    it('does not follow them with an explicit endpoint', () => {
      mockGetInput.mockImplementation(
        inputsOf({ [Inputs.Bucket]: 'bucket', [Inputs.Endpoint]: 'https://s3.example.test' })
      );
      const { client } = createStorageContext({ maxAttempts: 1 });
      expect(client.config.followRegionRedirects).toBeFalsy();
    });
  });

  it('passes the attempt count and standard retry mode to the SDK', async () => {
    mockGetInput.mockImplementation(inputsOf({ [Inputs.Bucket]: 'bucket' }));
    const { client } = createStorageContext({ maxAttempts: 4 });
    await expect(client.config.maxAttempts()).resolves.toBe(4);
    expect(client.config.retryMode).toBe('standard');
  });

  it('only sends checksums when required for S3-compatible providers', async () => {
    mockGetInput.mockImplementation(
      inputsOf({ [Inputs.Bucket]: 'bucket', [Inputs.Endpoint]: 'https://storage.googleapis.com' })
    );
    const { client } = createStorageContext({ maxAttempts: 1 });
    await expect(client.config.requestChecksumCalculation()).resolves.toBe('WHEN_REQUIRED');
    await expect(client.config.responseChecksumValidation()).resolves.toBe('WHEN_REQUIRED');
  });

  it('only sends checksums when required for AWS too', async () => {
    mockGetInput.mockImplementation(inputsOf({ [Inputs.Bucket]: 'bucket' }));
    const { client } = createStorageContext({ maxAttempts: 1 });
    await expect(client.config.requestChecksumCalculation()).resolves.toBe('WHEN_REQUIRED');
    await expect(client.config.responseChecksumValidation()).resolves.toBe('WHEN_REQUIRED');
  });

  it('keeps the SDK checksum defaults when CLOUD_CACHE_SDK_CHECKSUMS is true', async () => {
    mockGetInput.mockImplementation(inputsOf({ [Inputs.Bucket]: 'bucket' }));
    process.env.CLOUD_CACHE_SDK_CHECKSUMS = 'true';
    try {
      const { client } = createStorageContext({ maxAttempts: 1 });
      await expect(client.config.requestChecksumCalculation()).resolves.toBe('WHEN_SUPPORTED');
      await expect(client.config.responseChecksumValidation()).resolves.toBe('WHEN_SUPPORTED');
    } finally {
      delete process.env.CLOUD_CACHE_SDK_CHECKSUMS;
    }
  });

  it.each([
    [undefined, false],
    ['true', true],
    [' TRUE ', true],
    ['false', false],
    ['yes', false],
  ])('reads CLOUD_CACHE_SDK_CHECKSUMS=%p as %p', (value, expected) => {
    expect(useSdkChecksums(value === undefined ? {} : { CLOUD_CACHE_SDK_CHECKSUMS: value })).toBe(
      expected
    );
  });

  it('warns about an unknown provider', () => {
    mockGetInput.mockImplementation(
      inputsOf({ [Inputs.Bucket]: 'bucket', [Inputs.Provider]: 'cloudflare-r2' })
    );
    const { providerConfig } = createStorageContext({ maxAttempts: 1 });
    expect(providerConfig.provider).toBe('generic-s3');
    expect(mockWarning).toHaveBeenCalledWith(
      expect.stringContaining('Unknown provider "cloudflare-r2"')
    );
  });

  it('warns when only one of access-key and secret-key is set', () => {
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    mockGetInput.mockImplementation(
      inputsOf({ [Inputs.Bucket]: 'bucket', [Inputs.AccessKey]: 'only-the-id' })
    );
    createStorageContext({ maxAttempts: 1 });
    expect(mockWarning).toHaveBeenCalledWith(
      expect.stringContaining('Only one of access-key and secret-key is set')
    );
  });

  it('warns when only secret-key is set', () => {
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    mockGetInput.mockImplementation(
      inputsOf({ [Inputs.Bucket]: 'bucket', [Inputs.SecretKey]: 'only-the-secret' })
    );
    createStorageContext({ maxAttempts: 1 });
    expect(mockWarning).toHaveBeenCalledWith(
      expect.stringContaining('Only one of access-key and secret-key is set')
    );
  });
});

describe('useUnsignedPayload', () => {
  it.each([
    [undefined, {}, true],
    ['https://x.r2.cloudflarestorage.com', {}, true],
    ['http://127.0.0.1:9000', {}, false],
    ['http://127.0.0.1:9000', { CLOUD_CACHE_UNSIGNED_PAYLOAD: 'true' }, true],
    ['https://s3.example', { CLOUD_CACHE_UNSIGNED_PAYLOAD: 'false' }, false],
    ['https://s3.example', { CLOUD_CACHE_UNSIGNED_PAYLOAD: 'maybe' }, true],
  ])('endpoint %s with %j gives %s', (endpoint, env, expected) => {
    expect(useUnsignedPayload(endpoint, env)).toBe(expected);
  });
});

describe('UNSIGNED-PAYLOAD middleware', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.CLOUD_CACHE_UNSIGNED_PAYLOAD;
    mockGetInput.mockImplementation((name: string) => {
      const values: Record<string, string> = {
        [Inputs.Bucket]: 'b',
        [Inputs.Endpoint]: 'https://s3.example.test',
        [Inputs.AccessKey]: 'K',
        [Inputs.SecretKey]: 'S',
      };
      return values[name] ?? '';
    });
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  /**
   * Replaces the network with a fake handler. `respond` sees the request headers and either
   * returns or throws; the headers of every request are recorded in order.
   */
  function stubNetwork(
    client: ReturnType<typeof createStorageContext>['client'],
    respond: (headers: Record<string, string>) => void
  ): Array<Record<string, string>> {
    const seen: Array<Record<string, string>> = [];
    client.middlewareStack.add(
      (_next) => async (args) => {
        const headers = { ...(args.request as { headers: Record<string, string> }).headers };
        seen.push(headers);
        respond(headers);
        return { output: { $metadata: {} }, response: {} } as never;
      },
      { step: 'finalizeRequest', name: 'fakeNetwork', priority: 'low' }
    );
    return seen;
  }

  const part = () =>
    new UploadPartCommand({
      Bucket: 'b',
      Key: 'k',
      UploadId: 'u',
      PartNumber: 1,
      Body: Buffer.from('x'),
    });
  const refusal = (name: string, status = 400) =>
    Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

  it('sets the header on UploadPart and not on HeadObject', async () => {
    const { client } = createStorageContext({ maxAttempts: 1 });
    const seen = stubNetwork(client, () => undefined);

    await client.send(part());
    await client.send(new HeadObjectCommand({ Bucket: 'b', Key: 'k' }));

    expect(seen[0]['x-amz-content-sha256']).toBe('UNSIGNED-PAYLOAD');
    expect(seen[1]['x-amz-content-sha256']).not.toBe('UNSIGNED-PAYLOAD');
  });

  it('does not add the middleware over plain HTTP', async () => {
    mockGetInput.mockImplementation((name: string) => {
      const values: Record<string, string> = {
        [Inputs.Bucket]: 'b',
        [Inputs.Endpoint]: 'http://127.0.0.1:9000',
        [Inputs.AccessKey]: 'K',
        [Inputs.SecretKey]: 'S',
      };
      return values[name] ?? '';
    });
    const { client } = createStorageContext({ maxAttempts: 1 });
    const seen = stubNetwork(client, () => undefined);

    await client.send(part());

    expect(seen[0]['x-amz-content-sha256']).not.toBe('UNSIGNED-PAYLOAD');
  });

  it.each([
    ['XAmzContentSHA256Mismatch', 400],
    ['InvalidRequest', 400],
    ['NotImplemented', 403],
    ['SignatureDoesNotMatch', 403],
  ])('retries once signed and stays signed after %s', async (code, status) => {
    const { client } = createStorageContext({ maxAttempts: 1 });
    const seen = stubNetwork(client, (headers) => {
      if (headers['x-amz-content-sha256'] === 'UNSIGNED-PAYLOAD') {
        throw refusal(code, status);
      }
    });

    await client.send(part());
    await client.send(part());

    expect(seen).toHaveLength(3);
    expect(seen[1]['x-amz-content-sha256']).not.toBe('UNSIGNED-PAYLOAD');
    expect(seen[2]['x-amz-content-sha256']).not.toBe('UNSIGNED-PAYLOAD');
    expect(mockInfo).toHaveBeenCalledTimes(1);
    expect(mockInfo.mock.calls[0][0]).toContain(code);
  });

  it('finds the code in Code when name is generic, and logs that code', async () => {
    const { client } = createStorageContext({ maxAttempts: 1 });
    const seen = stubNetwork(client, (headers) => {
      if (headers['x-amz-content-sha256'] === 'UNSIGNED-PAYLOAD') {
        throw Object.assign(new Error('refused'), {
          name: 'S3ServiceException',
          Code: 'XAmzContentSHA256Mismatch',
          $metadata: { httpStatusCode: 400 },
        });
      }
    });

    await client.send(part());

    expect(seen).toHaveLength(2);
    expect(mockInfo).toHaveBeenCalledTimes(1);
    expect(mockInfo.mock.calls[0][0]).toContain('(XAmzContentSHA256Mismatch)');
    expect(mockInfo.mock.calls[0][0]).not.toContain('undefined');
  });

  it('fails when the signed retry fails with the same credential error', async () => {
    const { client } = createStorageContext({ maxAttempts: 1 });
    const seen = stubNetwork(client, () => {
      throw refusal('SignatureDoesNotMatch', 403);
    });

    await expect(client.send(part())).rejects.toThrow('SignatureDoesNotMatch');
    expect(seen).toHaveLength(2);
    expect(seen[1]['x-amz-content-sha256']).not.toBe('UNSIGNED-PAYLOAD');
  });

  it('does not retry other errors', async () => {
    const { client } = createStorageContext({ maxAttempts: 1 });
    const seen = stubNetwork(client, () => {
      throw refusal('AccessDenied', 403);
    });

    await expect(client.send(part())).rejects.toThrow('AccessDenied');
    expect(seen).toHaveLength(1);
    expect(mockInfo).not.toHaveBeenCalled();
  });
});

describe('GCS generation middleware', () => {
  const endpointInput = (endpoint: string) => (name: string) => {
    const values: Record<string, string> = {
      [Inputs.Bucket]: 'b',
      [Inputs.Endpoint]: endpoint,
      [Inputs.AccessKey]: 'K',
      [Inputs.SecretKey]: 'S',
    };
    return values[name] ?? '';
  };

  /** Replaces the network with a fake handler that answers with these response headers. */
  function answerWith(
    client: ReturnType<typeof createStorageContext>['client'],
    headers: Record<string, string>
  ): void {
    client.middlewareStack.add(
      (_next) => async () => ({ output: { $metadata: {} }, response: { headers } }) as never,
      { step: 'finalizeRequest', name: 'fakeNetwork', priority: 'low' }
    );
  }

  const complete = () =>
    new CompleteMultipartUploadCommand({ Bucket: 'b', Key: 'k', UploadId: 'u' });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('reports the x-goog-generation of a GCS write as the VersionId', async () => {
    mockGetInput.mockImplementation(endpointInput('https://storage.googleapis.com'));
    const { client } = createStorageContext({ maxAttempts: 1 });
    answerWith(client, { 'x-goog-generation': '1761234567890123' });

    const output = await client.send(complete());

    expect(output.VersionId).toBe('1761234567890123');
  });

  it('leaves the VersionId alone on other providers', async () => {
    mockGetInput.mockImplementation(endpointInput('https://s3.example.test'));
    const { client } = createStorageContext({ maxAttempts: 1 });
    answerWith(client, { 'x-goog-generation': '1761234567890123' });

    const output = await client.send(complete());

    expect(output.VersionId).toBeUndefined();
  });
});

describe('storageTimeouts', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('uses a 10 s connection timeout and a 120 s socket idle timeout by default', () => {
    expect(storageTimeouts({})).toEqual({ connectionTimeout: 10_000, socketTimeout: 120_000 });
    expect(mockWarning).not.toHaveBeenCalled();
  });

  it('reads the two timeouts from the environment, in milliseconds', () => {
    expect(
      storageTimeouts({
        CLOUD_CACHE_CONNECTION_TIMEOUT_MS: ' 2500 ',
        CLOUD_CACHE_SOCKET_TIMEOUT_MS: '0',
      })
    ).toEqual({ connectionTimeout: 2500, socketTimeout: 0 });
  });

  it.each(['-1', 'ten', '1.5', ''])('warns and keeps the default for %p', (value) => {
    expect(storageTimeouts({ CLOUD_CACHE_SOCKET_TIMEOUT_MS: value }).socketTimeout).toBe(120_000);
    if (value === '') {
      expect(mockWarning).not.toHaveBeenCalled();
    } else {
      expect(mockWarning).toHaveBeenCalledWith(
        `Ignoring CLOUD_CACHE_SOCKET_TIMEOUT_MS="${value}": it must be a whole number of milliseconds (0 turns the timeout off). Using 120000.`
      );
    }
  });
});

describe('S3 client against a local HTTP server', () => {
  const originalEnv = process.env;
  let server: Server;
  let handler: (req: IncomingMessage, res: ServerResponse) => void;
  const open: Set<import('node:net').Socket> = new Set();

  beforeAll(async () => {
    server = createServer((req, res) => handler(req, res));
    server.on('connection', (socket) => {
      open.add(socket);
      socket.on('close', () => open.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    for (const socket of open) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.env = originalEnv;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.CLOUD_CACHE_CONNECTION_TIMEOUT_MS;
    delete process.env.CLOUD_CACHE_SOCKET_TIMEOUT_MS;
    const { port } = server.address() as AddressInfo;
    mockGetInput.mockImplementation((name: string) => {
      const values: Record<string, string> = {
        [Inputs.Bucket]: 'b',
        [Inputs.Endpoint]: `http://127.0.0.1:${port}`,
        [Inputs.ForcePathStyle]: 'true',
        [Inputs.AccessKey]: 'K',
        [Inputs.SecretKey]: 'S',
      };
      return values[name] ?? '';
    });
  });

  const head = () => new HeadObjectCommand({ Bucket: 'b', Key: 'k' });

  it('gives the client the default timeouts', async () => {
    handler = (_req, res) => res.writeHead(200, { 'content-length': '0' }).end();
    const { client } = createStorageContext({ maxAttempts: 1 });
    await client.send(head());
    const config = (
      client.config.requestHandler as { httpHandlerConfigs(): Record<string, unknown> }
    ).httpHandlerConfigs();
    expect(config).toEqual(
      expect.objectContaining({ connectionTimeout: 10_000, socketTimeout: 120_000 })
    );
    client.destroy();
  });

  it('turns a 403 with no body on HeadObject into a message with the status and a fix', async () => {
    handler = (_req, res) => res.writeHead(403, { 'content-length': '0' }).end();
    const { client } = createStorageContext({ maxAttempts: 1 });
    const error = await client.send(head()).then(
      () => undefined,
      (err: unknown) => err as Error
    );
    expect(error?.message).toMatch(/^HeadObject s3:\/\/b\/k returned HTTP 403 Forbidden\. /);
    expect(error?.message).toContain('s3:ListBucket');
    expect(error?.message).not.toContain('UnknownError');
    client.destroy();
  });

  it('logs one line before each SDK retry, and then succeeds', async () => {
    let requests = 0;
    handler = (_req, res) => {
      requests++;
      res.writeHead(requests < 3 ? 503 : 200, { 'content-length': '0' }).end();
    };
    const { client } = createStorageContext({ maxAttempts: 4 });
    await client.send(head());
    expect(requests).toBe(3);
    const retryLines = mockInfo.mock.calls
      .map(([line]) => line)
      .filter((line) => line.startsWith('HeadObject s3://b/k: attempt'));
    expect(retryLines).toHaveLength(2);
    expect(retryLines[0]).toMatch(
      /^HeadObject s3:\/\/b\/k: attempt 1 of 4 failed after \d+\.\d s: HTTP 503 Service Unavailable\. Starting attempt 2 after a wait of \d+\.\d s\.$/
    );
    expect(retryLines[1]).toContain('attempt 2 of 4 failed');
    client.destroy();
  });

  it('logs no retry line for an error the SDK does not retry', async () => {
    handler = (_req, res) => res.writeHead(403, { 'content-length': '0' }).end();
    const { client } = createStorageContext({ maxAttempts: 4 });
    await expect(client.send(head())).rejects.toThrow('HTTP 403');
    expect(mockInfo).not.toHaveBeenCalledWith(expect.stringContaining('attempt 1 of 4'));
    client.destroy();
  });

  // The SDK applies a socket timeout of 6 s or more only until the response headers arrive, so
  // this test needs a value above 6 s to show that a stalled body also stops.
  it('stops a response body that sends no more data after the socket timeout', async () => {
    process.env.CLOUD_CACHE_SOCKET_TIMEOUT_MS = '6500';
    handler = (_req, res) => {
      res.writeHead(200, { 'content-length': '1000' });
      res.write(Buffer.alloc(100)); // then nothing
    };
    const { client } = createStorageContext({ maxAttempts: 1 });
    const output = await client.send(new GetObjectCommand({ Bucket: 'b', Key: 'k' }));
    const start = Date.now();
    const error = await (async () => {
      for await (const _chunk of output.Body as AsyncIterable<Buffer>) {
        // read until the stream fails
      }
    })().then(
      () => undefined,
      (err: unknown) => err as Error & { code?: string }
    );
    expect(Date.now() - start).toBeLessThan(15_000);
    expect(error?.name).toBe('TimeoutError');
    expect(error?.message).toBe('GetObject s3://b/k: no data from the server for 6.5 s');
    client.destroy();
  }, 30_000);

  it('stops a request on a silent connection after the socket timeout', async () => {
    process.env.CLOUD_CACHE_SOCKET_TIMEOUT_MS = '300';
    handler = () => undefined; // never answers
    const { client } = createStorageContext({ maxAttempts: 2 });
    const start = Date.now();
    const error = await client.send(head()).then(
      () => undefined,
      (err: unknown) => err as Error
    );
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(error?.name).toBe('TimeoutError');
    expect(error?.message).toMatch(/^HeadObject s3:\/\/b\/k failed after 2 attempts: /);
    expect(mockInfo).toHaveBeenCalledWith(
      expect.stringMatching(/^HeadObject s3:\/\/b\/k: attempt 1 of 2 failed after /)
    );
    client.destroy();
  });
});
