/**
 * The `check` sub-action and the `cloud-cache check` command. The step proves the storage setup in
 * one run: it lists the bucket, writes a 1-byte object, reads it back, starts and stops a
 * multipart upload, and deletes the object. It prints a table with one row for each check.
 *
 * Unlike the cache steps, this step fails when a required check fails. That is its purpose.
 */

import {
  AbortMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';
import { getHost, type SummaryTableRow } from '../ci/host';
import { log } from '../ci/log';
import { Defaults, Inputs, Outputs } from '../constants';
import { createStorageContext, type StorageContext } from '../storage/client';
import {
  httpStatusText,
  isAccessDeniedError,
  isCredentialError,
  usefulMessage,
} from '../storage/errors';
import { getInputAsBool } from '../utils/inputUtils';
import { normalizePrefix } from './keyTemplate';
import { toError } from './outcomes';
import { canWrite, escapeHtml, flush } from './summary';

/**
 * The start of the name of the check object. Each run adds its own suffix, so two runs at the same
 * time do not use the same object. The run deletes its object, so the bucket gets no litter.
 */
export const CHECK_OBJECT_NAME = '.cloud-cache-check';

/** The 1-byte body of the check object. */
const CHECK_BODY = 'c';

/**
 * The pointer to the permission list. The source must not hold the host name of the site
 * (tests/unit/siteOrigin.test.ts), so the text names the page.
 */
const SECURITY_GUIDE_TEXT = 'The Security guide lists the permission for each S3 call.';

/** The result of one check, as the table shows it. */
export type CheckStatus = 'ok' | 'FAILED' | 'not run' | 'info' | `not supported by ${string}`;

export interface CheckRow {
  name: string;
  status: CheckStatus;
  detail: string;
  /** What to do. The step prints it under the table for a failed check and for an info row. */
  hint?: string;
}

/** The object keys that the check uses. */
export interface CheckKeys {
  /** The prefix that the list uses: `<repository>/<prefix>`, or '' for the bucket root. */
  scope: string;
  /** The 1-byte object that the check writes, reads and deletes. */
  object: string;
  /** The key of the multipart upload. The check stops the upload, so no object gets this key. */
  multipart: string;
  /** A key that a read-only check reads. The check expects that no object has this key. */
  missing: string;
}

/**
 * The keys go under the repository and the prefix, as the cache archives of the default key
 * pattern do. The prefix goes through normalizePrefix, as in the cache steps, so the keys are in
 * the folder of the cache. A bucket policy that allows the cache keys then also allows the check
 * keys. `runId` makes the keys unique, so parallel check steps do not interfere.
 */
export function checkKeys(
  repository: string,
  prefix: string,
  runId: string = randomUUID()
): CheckKeys {
  const scope = `${repository ? `${repository}/` : ''}${normalizePrefix(prefix)}`;
  const object = `${scope}${CHECK_OBJECT_NAME}-${runId}`;
  return {
    scope,
    object,
    multipart: `${object}-multipart`,
    missing: `${object}-missing`,
  };
}

/** The first input or env var that has a value, by name, or undefined. */
function firstSet(inputs: string[], envNames: string[]): string | undefined {
  const host = getHost();
  for (const name of inputs) {
    if (host.input(name) !== '') {
      // The first input is the main name. An alias shows as the main name.
      return inputs[0];
    }
  }
  const env = host.context().env;
  return envNames.find((name) => (env[name] ?? '') !== '');
}

/**
 * Where the credentials come from, in the same order as createStorageContext reads them. The text
 * holds names only, never a value.
 */
export function credentialSource(): string {
  const access = firstSet([Inputs.AccessKey, Inputs.AccessKeyCamel], ['AWS_ACCESS_KEY_ID']);
  const secret = firstSet([Inputs.SecretKey, Inputs.SecretKeyCamel], ['AWS_SECRET_ACCESS_KEY']);
  if (access === undefined || secret === undefined) {
    return 'from the default AWS credential chain (for example OIDC, an instance role or a profile)';
  }
  const token = firstSet([Inputs.SessionToken, Inputs.SessionTokenCamel], ['AWS_SESSION_TOKEN']);
  return `from ${access} and ${secret}${token === undefined ? '' : `, with ${token}`}`;
}

/** Why the step selected the provider. */
function providerSource(storage: StorageContext): string {
  if (getHost().input(Inputs.Provider) !== '') {
    return 'from the provider input';
  }
  if (!storage.providerConfig.endpoint) {
    return 'no endpoint';
  }
  if (storage.providerConfig.provider === 'generic-s3') {
    return 'the endpoint matches no known provider, so the generic defaults';
  }
  return 'from the endpoint';
}

function storageLine(storage: StorageContext): string {
  const config = storage.providerConfig;
  return (
    `Storage: s3://${storage.bucket}, provider ${config.provider} (${providerSource(storage)}), ` +
    `region ${config.region}, path-style ${config.forcePathStyle}`
  );
}

interface SdkError {
  name?: string;
  Code?: string;
  code?: string;
  $metadata?: { httpStatusCode?: number };
}

const GENERIC_NAMES = new Set(['Unknown', 'Error', 'S3ServiceException', 'UnknownError']);

/** What went wrong, so the step can give the right hint. */
type ErrorKind =
  | 'no-credentials'
  | 'credentials'
  | 'denied'
  | 'no-bucket'
  | 'redirect'
  | 'not-found'
  | 'unsupported'
  | 'network'
  | 'other';

function statusOf(err: unknown): number | undefined {
  return (err as SdkError | undefined)?.$metadata?.httpStatusCode;
}

function codeOf(err: unknown): string | undefined {
  const error = (err ?? {}) as SdkError;
  return [error.Code, error.name].find(
    (name): name is string => !!name && !GENERIC_NAMES.has(name)
  );
}

function errorKind(err: unknown): ErrorKind {
  const code = codeOf(err);
  const status = statusOf(err);
  if (code === 'CredentialsProviderError') {
    return 'no-credentials';
  }
  if (isCredentialError(err)) {
    return 'credentials';
  }
  if (isAccessDeniedError(err)) {
    return 'denied';
  }
  if (code === 'NoSuchBucket') {
    return 'no-bucket';
  }
  if (
    status === 301 ||
    code === 'PermanentRedirect' ||
    code === 'AuthorizationHeaderMalformed' ||
    code === 'IllegalLocationConstraintException'
  ) {
    return 'redirect';
  }
  if (status === 404) {
    return 'not-found';
  }
  if (status === 501 || code === 'NotImplemented') {
    return 'unsupported';
  }
  if (status === undefined) {
    return 'network';
  }
  return 'other';
}

/**
 * A short detail for a failed call: the operation, the HTTP status and the S3 error code. The
 * storage client adds a long hint to the message of a 403, so a 403 uses the code only.
 */
function failureDetail(operation: string, err: unknown): string {
  const status = statusOf(err);
  const message = usefulMessage(err);
  if (status === undefined) {
    return `${operation} failed: ${message ?? String(err)}`;
  }
  const code = codeOf(err);
  const codeText = code === undefined ? '' : ` (${code})`;
  const extra =
    status !== 403 && message !== undefined && message !== code && !message.includes(operation)
      ? `: ${message.replace(/\.$/, '')}`
      : '';
  return `${operation} returned ${httpStatusText(status)}${codeText}${extra}`;
}

/** Hints for the errors that stop each later check. They do not depend on the call. */
function setupHint(kind: ErrorKind, bucket: string): string | undefined {
  switch (kind) {
    case 'no-credentials':
      return 'No credentials found. Set access-key and secret-key, or give the job a role (OIDC).';
    case 'credentials':
      return 'The storage does not accept the credentials. Check access-key, secret-key, session-token, region and the clock of the runner.';
    case 'no-bucket':
      return `The bucket ${bucket} does not exist at this endpoint. Check bucket, endpoint and region.`;
    case 'redirect':
      return 'The bucket is in another region. Set region to the region of the bucket.';
    case 'network':
      return 'The step cannot connect to the endpoint. Check endpoint and the network of the runner.';
    default:
      return undefined;
  }
}

/** True when the error makes each later call fail the same way. */
function stopsLaterChecks(kind: ErrorKind): boolean {
  return setupHint(kind, '') !== undefined;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(2)} s`;
}

async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const start = Date.now();
  const value = await fn();
  return { value, ms: Date.now() - start };
}

/** Reads a GetObject body of a few bytes. */
async function readBody(body: unknown): Promise<Buffer> {
  if (body === undefined || body === null) {
    return Buffer.alloc(0);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function notRun(name: string, reason: string): CheckRow {
  return { name, status: 'not run', detail: reason };
}

/** A failed row with the hint for the kind of error, or the hint of the call. */
function failed(
  name: string,
  operation: string,
  err: unknown,
  bucket: string,
  callHint: string
): CheckRow {
  const kind = errorKind(err);
  return {
    name,
    status: 'FAILED',
    detail: failureDetail(operation, err),
    hint: setupHint(kind, bucket) ?? callHint,
  };
}

/**
 * Check 1: list under the scope. `stop` is set when each later call must fail the same way. `kind`
 * is set when the list failed.
 */
async function listCheck(
  storage: StorageContext,
  keys: CheckKeys,
  readOnly: boolean
): Promise<{ row: CheckRow; stop?: string; kind?: ErrorKind }> {
  const { client, bucket } = storage;
  const name = 'List the bucket';
  try {
    const { ms } = await timed(() =>
      client.send(
        new ListObjectsV2Command({ Bucket: bucket, Prefix: keys.scope || undefined, MaxKeys: 1 })
      )
    );
    return { row: { name, status: 'ok', detail: `ListObjectsV2, ${seconds(ms)}` } };
  } catch (err) {
    const users = readOnly
      ? 'A restore with restore-keys needs it.'
      : 'A restore with restore-keys and prune need it.';
    return {
      row: failed(
        name,
        'ListObjectsV2',
        err,
        bucket,
        `The key cannot list the bucket. Give it s3:ListBucket. ${users}`
      ),
      stop: stopsLaterChecks(errorKind(err)) ? 'The list failed.' : undefined,
      kind: errorKind(err),
    };
  }
}

/** The checks of a key that must also write. */
async function runWriteChecks(storage: StorageContext, keys: CheckKeys): Promise<CheckRow[]> {
  const { client, bucket } = storage;
  const provider = storage.providerConfig.provider;
  const rows: CheckRow[] = [];

  // 1. List.
  const list = await listCheck(storage, keys, false);
  rows.push(list.row);
  let stop = list.stop;

  // 2. Write.
  const writeName = 'Write an object';
  let written = false;
  if (stop !== undefined) {
    rows.push(notRun(writeName, stop));
  } else {
    try {
      const { ms } = await timed(() =>
        client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: keys.object,
            Body: CHECK_BODY,
            ContentType: 'text/plain',
          })
        )
      );
      written = true;
      rows.push({
        name: writeName,
        status: 'ok',
        detail: `PutObject ${keys.object}, ${seconds(ms)}`,
      });
    } catch (err) {
      const kind = errorKind(err);
      const row = failed(
        writeName,
        'PutObject',
        err,
        bucket,
        'The key cannot write to the bucket. Give it s3:PutObject, or use it only with read-only: true.'
      );
      if (kind !== 'denied' && setupHint(kind, bucket) === undefined) {
        row.hint =
          "The storage refused the write. A bucket with an Object Lock default retention refuses a write without a checksum. For such a bucket, set CLOUD_CACHE_SDK_CHECKSUMS to 'true'.";
      }
      rows.push(row);
      stop = 'The write failed.';
    }
  }

  // 3. Read.
  const readName = 'Read the object';
  if (!written) {
    rows.push(notRun(readName, stop ?? 'The write failed.'));
  } else {
    let operation = 'HeadObject';
    try {
      const { value: bytes, ms } = await timed(async () => {
        await client.send(new HeadObjectCommand({ Bucket: bucket, Key: keys.object }));
        operation = 'GetObject';
        const response = await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: keys.object, Range: 'bytes=0-0' })
        );
        return readBody(response.Body);
      });
      if (bytes.toString() === CHECK_BODY) {
        rows.push({
          name: readName,
          status: 'ok',
          detail: `HeadObject and GetObject (bytes 0-0), ${seconds(ms)}`,
        });
      } else {
        rows.push({
          name: readName,
          status: 'FAILED',
          detail: `GetObject returned ${bytes.length} bytes that differ from the 1 byte of the write.`,
          hint: 'The storage returned other data than the step wrote. Check that endpoint points to the storage, not to a proxy that changes the response.',
        });
      }
    } catch (err) {
      const row = failed(
        readName,
        operation,
        err,
        bucket,
        'The key cannot read objects. Give it s3:GetObject. A restore needs it.'
      );
      if (errorKind(err) === 'not-found') {
        row.hint =
          'The object that the step wrote is not there. Some providers show a new object only after a delay. Run the check again.';
      }
      rows.push(row);
    }
  }

  // 4. Multipart upload.
  const multipartName = 'Start and stop a multipart upload';
  if (!written) {
    rows.push(notRun(multipartName, stop ?? 'The write failed.'));
  } else {
    rows.push(await multipartCheck(storage, keys, multipartName, provider));
  }

  // 5. Delete.
  const deleteName = 'Delete the object (for prune)';
  if (!written) {
    rows.push(notRun(deleteName, stop ?? 'The write failed.'));
  } else {
    try {
      const { ms } = await timed(() =>
        client.send(new DeleteObjectCommand({ Bucket: bucket, Key: keys.object }))
      );
      rows.push({ name: deleteName, status: 'ok', detail: `DeleteObject, ${seconds(ms)}` });
    } catch (err) {
      rows.push({
        name: deleteName,
        status: 'info',
        detail: failureDetail('DeleteObject', err),
        hint: `Only prune needs s3:DeleteObject. The check object stays at ${keys.object}. It has 1 byte.`,
      });
    }
  }
  return rows;
}

async function multipartCheck(
  storage: StorageContext,
  keys: CheckKeys,
  name: string,
  provider: string
): Promise<CheckRow> {
  const { client, bucket } = storage;
  const start = Date.now();
  let uploadId: string | undefined;
  try {
    const created = await client.send(
      new CreateMultipartUploadCommand({ Bucket: bucket, Key: keys.multipart })
    );
    uploadId = created.UploadId;
  } catch (err) {
    if (errorKind(err) === 'unsupported') {
      return {
        name,
        status: `not supported by ${provider}`,
        detail: failureDetail('CreateMultipartUpload', err),
      };
    }
    return failed(
      name,
      'CreateMultipartUpload',
      err,
      bucket,
      'The key cannot start a multipart upload. Give it s3:PutObject. A save of a large cache needs it.'
    );
  }
  try {
    await client.send(
      new AbortMultipartUploadCommand({ Bucket: bucket, Key: keys.multipart, UploadId: uploadId })
    );
  } catch (err) {
    if (errorKind(err) === 'unsupported') {
      return {
        name,
        status: `not supported by ${provider}`,
        detail: failureDetail('AbortMultipartUpload', err),
      };
    }
    return {
      ...failed(
        name,
        'AbortMultipartUpload',
        err,
        bucket,
        `The key cannot stop a multipart upload. Give it s3:AbortMultipartUpload. A failed save of a large cache otherwise leaves its parts in the bucket. The upload ${uploadId} of ${keys.multipart} stays until a lifecycle rule or prune with abort-uploads-older-than-hours removes it.`
      ),
    };
  }
  return {
    name,
    status: 'ok',
    detail: `CreateMultipartUpload and AbortMultipartUpload, ${seconds(Date.now() - start)}`,
  };
}

/** The checks of a key that only reads: the list, and a read of a key that has no object. */
async function runReadChecksOnly(storage: StorageContext, keys: CheckKeys): Promise<CheckRow[]> {
  const { client, bucket } = storage;
  const list = await listCheck(storage, keys, true);
  const listDenied = list.kind === 'denied';
  const rows: CheckRow[] = [list.row];
  const stop = list.stop;

  const readName = 'Read an object';
  if (stop !== undefined) {
    rows.push(notRun(readName, stop));
    return rows;
  }
  const start = Date.now();
  try {
    await client.send(new HeadObjectCommand({ Bucket: bucket, Key: keys.missing }));
    rows.push({
      name: readName,
      status: 'ok',
      detail: `HeadObject found ${keys.missing}, ${seconds(Date.now() - start)}`,
    });
  } catch (err) {
    if (errorKind(err) === 'not-found') {
      rows.push({
        name: readName,
        status: 'ok',
        detail: `HeadObject returned ${httpStatusText(404)} for a key with no object, as expected, ${seconds(Date.now() - start)}`,
      });
    } else {
      // On AWS S3, HeadObject of a key with no object returns 403, not 404, without s3:ListBucket.
      // When the list was also denied, the 403 can come from the missing s3:ListBucket only.
      const callHint = listDenied
        ? 'The key cannot read objects, or it cannot list the bucket. Without s3:ListBucket, AWS S3 returns 403, not 404, for HeadObject of a key with no object. Give it s3:ListBucket and s3:GetObject. A restore needs both.'
        : 'The key cannot read objects. Give it s3:GetObject. A restore needs it.';
      rows.push(failed(readName, 'HeadObject', err, bucket, callHint));
    }
  }
  return rows;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** The lines under the table: the hints, then the result. */
function resultLines(rows: CheckRow[]): string[] {
  const failedRows = rows.filter((row) => row.status === 'FAILED');
  const lines: string[] = [];
  const hints = [...new Set(rows.filter((row) => row.hint !== undefined).map((row) => row.hint))];
  // Only a hint about a policy action points to the permission list.
  const needsGuide = hints.some((hint) => hint?.includes(' s3:'));
  if (failedRows.length > 0) {
    lines.push(`${plural(failedRows.length, 'check')} failed.`);
  } else if (rows.every((row) => row.status === 'ok')) {
    lines.push(`All ${rows.length} checks passed.`);
  } else {
    lines.push('All required checks passed.');
  }
  lines.push(...(hints as string[]));
  if (needsGuide) {
    lines.push(SECURITY_GUIDE_TEXT);
  }
  return lines;
}

function tableLines(rows: CheckRow[]): string[] {
  return [
    '| Check | Result | Detail |',
    ...rows.map((row) => `| ${row.name} | ${row.status} | ${row.detail} |`),
  ];
}

async function writeCheckSummary(
  jobSummary: boolean,
  header: string[],
  rows: CheckRow[],
  footer: string[]
): Promise<void> {
  if (!canWrite(jobSummary)) {
    return;
  }
  const table: SummaryTableRow[] = [
    [
      { data: 'Check', header: true },
      { data: 'Result', header: true },
      { data: 'Detail', header: true },
    ],
    ...rows.map((row) => [escapeHtml(row.name), escapeHtml(row.status), escapeHtml(row.detail)]),
  ];
  getHost()
    .summary?.addHeading('Cloud cache check', 3)
    .addRaw(`<p>${header.map(escapeHtml).join('<br>')}</p>`, true)
    .addTable(table)
    .addRaw(`<p>${footer.map(escapeHtml).join('<br>')}</p>`, true);
  await flush();
}

export async function checkImpl(): Promise<void> {
  const host = getHost();
  try {
    const readOnly = getInputAsBool(Inputs.ReadOnly, false);
    const jobSummary = getInputAsBool(Inputs.JobSummary, true);
    const prefix = host.input(Inputs.Prefix);
    const storage = createStorageContext({ maxAttempts: Defaults.DefaultRetryCount + 1 });
    const keys = checkKeys(host.context().repository, prefix);

    const header = [
      storageLine(storage),
      `Credentials: ${credentialSource()}`,
      readOnly ? `Mode: read-only. The check writes nothing.` : `Check object: ${keys.object}`,
    ];
    log.info('Cloud cache check');
    for (const line of header) {
      log.info(line);
    }

    const rows = readOnly
      ? await runReadChecksOnly(storage, keys)
      : await runWriteChecks(storage, keys);
    const footer = resultLines(rows);
    for (const line of [...tableLines(rows), ...footer]) {
      log.info(line);
    }
    await writeCheckSummary(jobSummary, header, rows, footer);

    const failedCount = rows.filter((row) => row.status === 'FAILED').length;
    host.setOutput(Outputs.CheckResult, failedCount === 0 ? 'ok' : 'failed');
    if (failedCount > 0) {
      host.setFailed(
        `Cloud cache check failed: ${failedCount} of ${plural(rows.length, 'check')}.`
      );
    }
  } catch (err) {
    host.setOutput(Outputs.CheckResult, 'failed');
    host.setFailed(toError(err).message);
  }
}

export async function runCheck(earlyExit = true): Promise<void> {
  await checkImpl();
  if (earlyExit) {
    // An explicit exit code overrides process.exitCode, so keep the one core.setFailed set.
    process.exit(process.exitCode ?? 0);
  }
}
