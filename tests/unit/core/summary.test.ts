import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as core from '@actions/core';
import { makeTempDir, removeDir, setEnv } from '../../support/tempTree';
import { setHost, type CiHost } from '../../../src/ci/host';
import { TextSummaryWriter } from '../../../src/ci/textSummary';
import { SITE_URL } from '../../../docs/.vitepress/site.mjs';
import { writeRestoreSummary, writeSaveSummary } from '../../../src/core/summary';
import { MAX_ERROR_LENGTH, redactError, redactSecrets } from '../../../src/utils/redact';

describe('writeRestoreSummary / writeSaveSummary', () => {
  let dir: string;
  let summaryFile: string;
  let restoreEnv: () => void;

  beforeEach(() => {
    dir = makeTempDir('summary');
    summaryFile = path.join(dir, 'step-summary.md');
    fs.writeFileSync(summaryFile, '');
    restoreEnv = setEnv({ GITHUB_STEP_SUMMARY: summaryFile });
    // core.summary is a singleton that caches the resolved file path on first use; reset it so
    // each test's own temp file is picked up instead of a previous test's (now-deleted) one.
    (core.summary as unknown as { _filePath?: string })._filePath = undefined;
  });

  afterEach(() => {
    restoreEnv();
    removeDir(dir);
  });

  it('writes the restore table with the expected cells', async () => {
    await writeRestoreSummary({
      jobSummary: true,
      primaryKey: 'Linux-npm-abc',
      matchedKey: 'Linux-npm-old',
      cacheHit: false,
      source: 's3',
      size: 2048,
      durationMs: 1240,
    });

    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain('Cloud cache restore');
    expect(content).toContain('Primary key');
    expect(content).toContain('Linux-npm-abc');
    expect(content).toContain('Matched key');
    expect(content).toContain('Linux-npm-old');
    expect(content).not.toContain('Cache hit');
    expect(content).toContain('<h3>Cloud cache restore</h3>');
    expect(content).toContain('<td>partial hit (restore key)</td>');
    expect(content).toContain('Source');
    expect(content).toContain('s3');
    expect(content).toContain('Size');
    expect(content).toContain('2.00 KB');
    expect(content).toContain('Duration');
    expect(content).toContain('1.24 s');
  });

  it('names the preset and its resolved paths under the restore and save tables', async () => {
    await writeRestoreSummary({
      jobSummary: true,
      primaryKey: 'Linux-npm-abc',
      cacheHit: false,
      source: 'none',
      durationMs: 10,
      preset: 'npm',
      paths: ['~/.npm', 'a<b'],
    });
    await writeSaveSummary({
      jobSummary: true,
      key: 'Linux-npm-abc',
      savedTo: ['s3'],
      durationMs: 10,
      preset: 'npm',
      paths: ['~/.npm'],
    });

    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain(
      '<p>Preset <code>npm</code>, path <code>~/.npm</code>, <code>a&lt;b</code></p>'
    );
    expect(content).toContain('<p>Preset <code>npm</code>, path <code>~/.npm</code></p>');
  });

  it('adds no preset line without a preset', async () => {
    await writeSaveSummary({ jobSummary: true, key: 'k', savedTo: [], durationMs: 1 });
    expect(fs.readFileSync(summaryFile, 'utf8')).not.toContain('Preset');
  });

  it('adds a details block with escaped metadata when present', async () => {
    await writeRestoreSummary({
      jobSummary: true,
      primaryKey: 'Linux-npm-abc',
      matchedKey: 'Linux-npm-abc',
      cacheHit: true,
      source: 's3',
      size: 2048,
      durationMs: 1240,
      metadata: { team: 'a<b' },
    });

    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain('<details>');
    expect(content).toContain('team');
    expect(content).toContain('a&lt;b');
  });

  it('does not add a details block when metadata is empty or absent', async () => {
    await writeRestoreSummary({
      jobSummary: true,
      primaryKey: 'Linux-npm-abc',
      matchedKey: 'Linux-npm-abc',
      cacheHit: true,
      source: 's3',
      durationMs: 100,
      metadata: {},
    });

    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).not.toContain('<details>');
  });

  it('renders — for a missing matched key and size on a restore miss', async () => {
    await writeRestoreSummary({
      jobSummary: true,
      primaryKey: 'Linux-npm-abc',
      cacheHit: false,
      source: 'none',
      durationMs: 500,
    });

    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain('—');
    expect(content).toContain('none');
    expect(content).toContain('0.50 s');
  });

  it('writes the save table with the expected cells', async () => {
    await writeSaveSummary({
      jobSummary: true,
      key: 'Linux-npm-abc',
      savedTo: ['s3', 'github'],
      size: 4096,
      durationMs: 2000,
    });

    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain('<h3>Cloud cache save</h3>');
    expect(content).toContain('Key');
    expect(content).toContain('Linux-npm-abc');
    expect(content).toContain('Saved to');
    expect(content).toContain('s3, github');
    expect(content).toContain('Size');
    expect(content).toContain('4.00 KB');
    expect(content).toContain('Duration');
    expect(content).toContain('2.00 s');
  });

  it('shows none when nothing was saved', async () => {
    await writeSaveSummary({
      jobSummary: true,
      key: 'Linux-npm-abc',
      savedTo: [],
      durationMs: 100,
    });

    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain('none');
  });

  it('shows a restore that the cache mode skipped as skipped, with the reason', async () => {
    await writeRestoreSummary({
      jobSummary: true,
      primaryKey: 'Linux-npm-abc',
      cacheHit: false,
      source: 'none',
      durationMs: 10,
      skipped: 'ACTIONS_CACHE_MODE is none',
    });

    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain('<td>skipped</td>');
    expect(content).not.toContain('<td>false</td>');
    expect(content).toContain('<p>Skipped: ACTIONS_CACHE_MODE is none</p>');
  });

  it('shows a save that the cache mode skipped as skipped, with the reason', async () => {
    await writeSaveSummary({
      jobSummary: true,
      key: 'Linux-npm-abc',
      savedTo: [],
      durationMs: 10,
      skipped: 'ACTIONS_CACHE_MODE is read',
    });

    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain('<td>skipped</td>');
    expect(content).toContain('<p>Skipped: ACTIONS_CACHE_MODE is read</p>');
  });

  it('adds no skipped line when the step was not skipped', async () => {
    await writeSaveSummary({ jobSummary: true, key: 'k', savedTo: [], durationMs: 10 });
    expect(fs.readFileSync(summaryFile, 'utf8')).not.toContain('Skipped');
  });

  it('writes nothing when job-summary is false', async () => {
    await writeRestoreSummary({
      jobSummary: false,
      primaryKey: 'Linux-npm-abc',
      cacheHit: false,
      source: 'none',
      durationMs: 100,
    });

    expect(fs.readFileSync(summaryFile, 'utf8')).toBe('');
  });

  it('writes nothing when GITHUB_STEP_SUMMARY is unset', async () => {
    restoreEnv();
    restoreEnv = setEnv({ GITHUB_STEP_SUMMARY: undefined });

    await expect(
      writeSaveSummary({
        jobSummary: true,
        key: 'Linux-npm-abc',
        savedTo: ['s3'],
        durationMs: 100,
      })
    ).resolves.toBeUndefined();

    expect(fs.readFileSync(summaryFile, 'utf8')).toBe('');
  });

  it('swallows a write failure instead of throwing', async () => {
    restoreEnv();
    const missingPath = path.join(dir, 'no-such-dir', 'step-summary.md');
    restoreEnv = setEnv({ GITHUB_STEP_SUMMARY: missingPath });

    await expect(
      writeRestoreSummary({
        jobSummary: true,
        primaryKey: 'Linux-npm-abc',
        cacheHit: false,
        source: 'none',
        durationMs: 100,
      })
    ).resolves.toBeUndefined();

    expect(fs.existsSync(missingPath)).toBe(false);
  });

  it('HTML-escapes keys in the restore table, so a key cannot break the markup', async () => {
    await writeRestoreSummary({
      jobSummary: true,
      primaryKey: 'a<b>&c',
      matchedKey: 'x"<td>y',
      cacheHit: true,
      source: 's3',
      durationMs: 100,
    });

    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain('<td>a&lt;b&gt;&amp;c</td>');
    expect(content).toContain('<td>x&quot;&lt;td&gt;y</td>');
    expect(content).not.toContain('a<b>');
    expect(content).not.toContain('<td>y');
  });

  it('HTML-escapes the key in the save table', async () => {
    await writeSaveSummary({
      jobSummary: true,
      key: 'a<b>&c',
      savedTo: ['s3'],
      durationMs: 100,
    });

    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain('<td>a&lt;b&gt;&amp;c</td>');
    expect(content).not.toContain('a<b>');
  });
});

describe('the Result column and the error lines', () => {
  let dir: string;
  let summaryFile: string;
  let restoreEnv: () => void;

  beforeEach(() => {
    dir = makeTempDir('summary-result');
    summaryFile = path.join(dir, 'step-summary.md');
    fs.writeFileSync(summaryFile, '');
    restoreEnv = setEnv({ GITHUB_STEP_SUMMARY: summaryFile });
    (core.summary as unknown as { _filePath?: string })._filePath = undefined;
  });

  afterEach(() => {
    restoreEnv();
    removeDir(dir);
  });

  const restoreBase = {
    jobSummary: true,
    primaryKey: 'Linux-npm-abc',
    durationMs: 410,
  };
  const restoreHeader =
    '<tr><th>Result</th><th>Primary key</th><th>Matched key</th><th>Source</th><th>Size</th><th>Duration</th></tr>';
  const s3Error =
    'Restoring from s3 failed, so it counts as a cache miss: HeadObject s3://ci-cache/k returned HTTP 403 Forbidden.';

  it('shows an exact hit', async () => {
    await writeRestoreSummary({
      ...restoreBase,
      matchedKey: 'Linux-npm-abc',
      cacheHit: true,
      source: 's3',
      size: 2048,
    });
    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain(restoreHeader);
    expect(content).toContain(
      '<tr><td>exact hit</td><td>Linux-npm-abc</td><td>Linux-npm-abc</td><td>s3</td><td>2.00 KB</td><td>0.41 s</td></tr>'
    );
    expect(content).not.toContain('Error:');
  });

  it('shows a restore-key hit as a partial hit', async () => {
    await writeRestoreSummary({
      ...restoreBase,
      matchedKey: 'Linux-npm-old',
      cacheHit: false,
      source: 's3',
      size: 2048,
    });
    expect(fs.readFileSync(summaryFile, 'utf8')).toContain(
      '<tr><td>partial hit (restore key)</td><td>Linux-npm-abc</td><td>Linux-npm-old</td><td>s3</td><td>2.00 KB</td><td>0.41 s</td></tr>'
    );
  });

  it('shows a lookup-only match as found', async () => {
    await writeRestoreSummary({
      ...restoreBase,
      matchedKey: 'Linux-npm-abc',
      cacheHit: true,
      source: 's3',
      lookupOnly: true,
    });
    expect(fs.readFileSync(summaryFile, 'utf8')).toContain('<tr><td>found (lookup only)</td>');
  });

  it('shows a normal miss', async () => {
    await writeRestoreSummary({ ...restoreBase, cacheHit: false, source: 'none', errors: [] });
    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain(
      '<tr><td>miss</td><td>Linux-npm-abc</td><td>—</td><td>none</td><td>—</td><td>0.41 s</td></tr>'
    );
    expect(content).not.toContain('Error:');
  });

  it('shows an S3 error that counts as a miss as an error, with the text under the table', async () => {
    await writeRestoreSummary({
      ...restoreBase,
      cacheHit: false,
      source: 'none',
      errors: [s3Error],
    });
    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain(
      '<tr><td>error (no cache)</td><td>Linux-npm-abc</td><td>—</td><td>none</td><td>—</td><td>0.41 s</td></tr>'
    );
    expect(content).toContain(`</table>${os.EOL}<p>Error: ${s3Error}</p>`);
  });

  it('puts one Troubleshooting link under the Error lines, once for many errors', async () => {
    await writeRestoreSummary({
      ...restoreBase,
      cacheHit: false,
      source: 'none',
      errors: ['first', 'second'],
    });
    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toMatch(
      new RegExp(
        `<p>Error: second</p>${os.EOL}<p>Troubleshooting: <a href="(https://[^"]+/guide/troubleshooting\\.html)">\\1</a></p>`
      )
    );
    expect(content.split('Troubleshooting:').length).toBe(2);
  });

  it('puts the Troubleshooting link in the save summary when there is an error', async () => {
    await writeSaveSummary({ ...saveBase, savedTo: [], outcome: 'error', errors: ['boom'] });
    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain('Troubleshooting: <a href=');
  });

  it('writes no Troubleshooting link when there is no error', async () => {
    await writeRestoreSummary({ ...restoreBase, cacheHit: false, source: 'none' });
    expect(fs.readFileSync(summaryFile, 'utf8')).not.toContain('Troubleshooting');
  });

  it('shows a GitHub fallback hit after an S3 error as a hit, and keeps the S3 error', async () => {
    await writeRestoreSummary({
      ...restoreBase,
      matchedKey: 'Linux-npm-abc',
      cacheHit: true,
      source: 'github',
      errors: [s3Error],
    });
    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain(
      '<tr><td>exact hit</td><td>Linux-npm-abc</td><td>Linux-npm-abc</td><td>github</td><td>—</td><td>0.41 s</td></tr>'
    );
    expect(content).toContain(`<p>Error: ${s3Error}</p>`);
  });

  it('shows a restore step that threw as an error, with the escaped message', async () => {
    await writeRestoreSummary({
      ...restoreBase,
      cacheHit: false,
      source: 'none',
      failed: true,
      errors: ['Bucket <name> is required.'],
    });
    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain('<tr><td>error (no cache)</td>');
    expect(content).toContain('<p>Error: Bucket &lt;name&gt; is required.</p>');
  });

  const saveBase = { jobSummary: true, key: 'Linux-npm-abc', durationMs: 2000 };

  it('shows a save that failed with a warning as an error, with the text under the table', async () => {
    await writeSaveSummary({
      ...saveBase,
      savedTo: [],
      outcome: 'error',
      errors: ['Failed to save cache to S3: SlowDown'],
    });
    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain(
      '<tr><th>Result</th><th>Key</th><th>Saved to</th><th>Size</th><th>Duration</th></tr>'
    );
    expect(content).toContain(
      '<tr><td>error (not saved)</td><td>Linux-npm-abc</td><td>none</td><td>—</td><td>2.00 s</td></tr>'
    );
    expect(content).toContain(
      `</table>${os.EOL}<p>Error: Failed to save cache to S3: SlowDown</p>`
    );
  });

  it.each([
    [{ savedTo: ['s3'] as Array<'s3'>, outcome: 'saved' as const }, 'saved'],
    [{ savedTo: ['s3'] as Array<'s3'>, outcome: 'exists' as const }, 'already saved'],
    [{ savedTo: [], outcome: 'exists' as const, exactHit: true }, 'not necessary (exact hit)'],
    [{ savedTo: [], outcome: 'skipped' as const, skipReason: 'no paths matched' }, 'no files'],
    [{ savedTo: [], skipped: 'ACTIONS_CACHE_MODE is read' }, 'skipped'],
  ])('shows the save Result for %j as %s', async (fields, result) => {
    await writeSaveSummary({ ...saveBase, ...fields });
    expect(fs.readFileSync(summaryFile, 'utf8')).toContain(`<tr><td>${result}</td>`);
  });

  it('names the reason when a tier skipped the save for a reason other than no files', async () => {
    await writeSaveSummary({
      ...saveBase,
      savedTo: [],
      outcome: 'skipped',
      skipReason: 'GitHub Actions Cache did not save this key (see the messages above)',
    });
    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain('<tr><td>skipped</td>');
    expect(content).toContain(
      '<p>Skipped: GitHub Actions Cache did not save this key (see the messages above)</p>'
    );
  });

  it('keeps a multi-line error with a blank line inside one HTML block', async () => {
    const stderr = [
      'Failed to save cache to S3: tar exited with code 2',
      'tar: a|b: Cannot open',
      '',
      'tar: <script>alert(1)</script> `rm -rf` [x](https://e.example)',
    ].join('\n');
    await writeSaveSummary({ ...saveBase, savedTo: [], outcome: 'error', errors: [stderr] });
    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain(
      '<p>Error: Failed to save cache to S3: tar exited with code 2<br>tar: a|b: Cannot open<br><br>tar: &lt;script&gt;alert(1)&lt;/script&gt; `rm -rf` [x](https://e.example)</p>'
    );
    expect(content).not.toContain('<script>');
    const block = content.slice(
      content.indexOf('<p>Error:'),
      content.indexOf('</p>', content.indexOf('<p>Error:'))
    );
    expect(block).not.toMatch(/\n/);
  });

  it('turns a CR LF and a lone CR into a line break too', async () => {
    await writeSaveSummary({
      ...saveBase,
      savedTo: [],
      outcome: 'error',
      errors: ['a\r\n\r\nb\rc'],
    });
    expect(fs.readFileSync(summaryFile, 'utf8')).toContain('<p>Error: a<br><br>b<br>c</p>');
  });

  it('redacts the error lines before they go to the summary', async () => {
    await writeRestoreSummary({
      ...restoreBase,
      cacheHit: false,
      source: 'none',
      errors: ['GET https://user:secret@host.example/k?X-Amz-Signature=sigvalue42 failed'],
    });
    const content = fs.readFileSync(summaryFile, 'utf8');
    expect(content).toContain('<p>Error: GET https://host.example/k?[query removed] failed</p>');
    expect(content).not.toContain('secret');
    expect(content).not.toContain('sigvalue42');
  });

  it('adds no skipped line for no files, because the Result says it', async () => {
    await writeSaveSummary({
      ...saveBase,
      savedTo: [],
      outcome: 'skipped',
      skipReason: 'no paths matched',
    });
    expect(fs.readFileSync(summaryFile, 'utf8')).not.toContain('Skipped');
  });
});

describe('the summary on a host with a text summary (Bitbucket)', () => {
  afterEach(() => {
    setHost(undefined);
  });

  it('prints the Result column and the error line as plain text', async () => {
    let printed = '';
    setHost({
      summary: new TextSummaryWriter((text) => {
        printed += text;
      }),
    } as unknown as CiHost);
    await writeRestoreSummary({
      jobSummary: true,
      primaryKey: 'Linux-npm-abc',
      cacheHit: false,
      source: 'none',
      durationMs: 410,
      errors: ['Restoring from s3 failed, so it counts as a cache miss: HTTP 403 Forbidden'],
    });
    expect(printed).toBe(
      [
        '### Cloud cache restore',
        'Result            Primary key    Matched key  Source  Size  Duration',
        'error (no cache)  Linux-npm-abc  —            none    —     0.41 s',
        'Error: Restoring from s3 failed, so it counts as a cache miss: HTTP 403 Forbidden',
        `Troubleshooting: ${SITE_URL}guide/troubleshooting.html`,
        '',
      ].join('\n')
    );
  });

  it('prints the save table, the error line and the skipped line as plain text', async () => {
    let printed = '';
    setHost({
      summary: new TextSummaryWriter((text) => {
        printed += text;
      }),
    } as unknown as CiHost);
    await writeSaveSummary({
      jobSummary: true,
      key: 'Linux-npm-abc',
      savedTo: [],
      durationMs: 2000,
      outcome: 'error',
      errors: ['Failed to save cache to S3: SlowDown'],
    });
    await writeSaveSummary({
      jobSummary: true,
      key: 'Linux-npm-abc',
      savedTo: [],
      durationMs: 10,
      outcome: 'skipped',
      skipReason: 'GitHub Actions Cache did not save this key (see the messages above)',
    });
    expect(printed).toBe(
      [
        '### Cloud cache save',
        'Result             Key            Saved to  Size  Duration',
        'error (not saved)  Linux-npm-abc  none      —     2.00 s',
        'Error: Failed to save cache to S3: SlowDown',
        `Troubleshooting: ${SITE_URL}guide/troubleshooting.html`,
        '### Cloud cache save',
        'Result   Key            Saved to  Size  Duration',
        'skipped  Linux-npm-abc  none      —     0.01 s',
        'Skipped: GitHub Actions Cache did not save this key (see the messages above)',
        '',
      ].join('\n')
    );
  });
});

describe('redactError', () => {
  it('removes the user info of a URL', () => {
    expect(redactError('connect to http://key:secret@10.1.2.3:9000/bucket failed')).toBe(
      'connect to http://10.1.2.3:9000/bucket failed'
    );
  });

  it('removes all of the user info when the password holds an @', () => {
    expect(redactError('GET http://key:p@ss@host/k failed')).toBe('GET http://host/k failed');
  });

  it('ends the user info at the first slash, so an @ in a path or in later text stays', () => {
    // A raw / in a password makes the URL invalid, so the rule does not look past the first /.
    const texts = [
      'HeadObject s3://ci-cache/octo/app/Linux-node@20-abc/cache.tar.zst returned HTTP 403 Forbidden.',
      'GetObject s3://ci-cache/k/v@1 failed after 3 attempts: socket hang up',
      'request {"url":"https://h.example/a","user":"bot@example.com"}',
      'debug {"a":"https://h.example/x","b":"http://k.example/y/z@w","c":"me@example.com"}',
      'file:///home/u/node_modules/@types/node/index.d.ts',
      'see https://h.example/@scope/pkg',
    ];
    for (const text of texts) {
      expect(redactSecrets(text)).toBe(text);
    }
  });

  it('keeps an s3:// key with @, ?, sig= and signature= as it is', () => {
    const texts = [
      'GetObject s3://ci-cache/k/Linux-node@20/cache.tar.zst returned 404',
      'GetObject s3://ci-cache/k/a?b=1&sig=abc/cache.tar.zst returned 404',
      'GetObject s3://b/k/sig=abc/cache.tar.zst returned 404',
      'tar: /home/runner/work/x/signature=1/file: Cannot open',
    ];
    for (const text of texts) {
      expect(redactSecrets(text)).toBe(text);
    }
  });

  it('keeps prose that names a credential or a signature', () => {
    const texts = [
      'Invalid credential: the key is wrong',
      'Signature: the request signature does not match',
      'bad request: sig=abc X-Amz-Signature=def',
    ];
    for (const text of texts) {
      expect(redactSecrets(text)).toBe(text);
    }
  });

  it('removes the query string of a JSON-escaped URL', () => {
    expect(redactSecrets(String.raw`{"url":"https:\/\/h\/k?sig=abc&se=1"}`)).toBe(
      String.raw`{"url":"https:\/\/h\/k?[query removed]"}`
    );
  });

  it('removes a part of the user info that the length cut leaves with no @', () => {
    const text = `${'x'.repeat(MAX_ERROR_LENGTH - 20)} http://AKIA:secretsecretsecret@host/k`;
    const redacted = redactError(text);
    expect(redacted).not.toContain('AKIA');
    expect(redacted).not.toContain('secret');
    expect(redacted).toContain('http://[cut]...');
  });

  it('removes the query string of a presigned S3 URL', () => {
    expect(
      redactError(
        'GET https://b.s3.amazonaws.com/k?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAX%2F20261118&X-Amz-Signature=deadbeef returned 403'
      )
    ).toBe('GET https://b.s3.amazonaws.com/k?[query removed] returned 403');
  });

  it('removes the query string of an Azure SAS URL', () => {
    expect(
      redactError('PUT https://acct.blob.core.windows.net/c/b?sv=2024&sig=abc%3D&se=2026 failed')
    ).toBe('PUT https://acct.blob.core.windows.net/c/b?[query removed] failed');
  });

  it('keeps a closing quote and a comma after a URL query', () => {
    expect(redactError('url "https://h/k?sig=abc", then (https://h/k?a=b), end')).toBe(
      'url "https://h/k?[query removed]", then (https://h/k?[query removed]), end'
    );
  });

  it('keeps the text after a ? that is not in an HTTP URL', () => {
    expect(redactError('HeadObject s3://bucket/key?v=1 returned 404. Is it there? Check it.')).toBe(
      'HeadObject s3://bucket/key?v=1 returned 404. Is it there? Check it.'
    );
  });

  it('removes Credential= and Signature= of an Authorization header value', () => {
    expect(
      redactError(
        'header AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20261118/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=abcdef was rejected'
      )
    ).toBe(
      'header AWS4-HMAC-SHA256 Credential=[removed], SignedHeaders=host, Signature=[removed] was rejected'
    );
  });

  it('removes the text of an Authorization header to the end of the line', () => {
    expect(redactError('request\nAuthorization: AWS AKIA:c2lnbmF0dXJl\nnext line')).toBe(
      'request\nAuthorization: [removed]\nnext line'
    );
  });

  it('removes the value of an x-amz-security-token header', () => {
    expect(redactError('x-amz-security-token: FwoGZXIvYXdz, host: h')).toBe(
      'x-amz-security-token: [removed], host: h'
    );
  });

  it('removes X-Goog-Signature, X-Goog-Credential and S3 SigV2 values in a URL query', () => {
    expect(
      redactError(
        'GET https://storage.googleapis.com/b/k?X-Goog-Credential=svc%40p.iam%2F2026&X-Goog-Signature=a1b2 and https://b.s3.amazonaws.com/k?AWSAccessKeyId=AKIA&Signature=xyz%3D failed'
      )
    ).toBe(
      'GET https://storage.googleapis.com/b/k?[query removed] and https://b.s3.amazonaws.com/k?[query removed] failed'
    );
  });

  it('removes X-Goog and X-Amz values in a percent-encoded URL query', () => {
    expect(
      redactSecrets(
        'u=https%3A%2F%2Fh%2Fk%3FX-Goog-Credential%3Dsvc%26X-Goog-Signature%3Da1b2%26AWSAccessKeyId%3DAKIA%26Signature%3Dxyz'
      )
    ).toBe(
      'u=https%3A%2F%2Fh%2Fk%3FX-Goog-Credential%3D[removed]%26X-Goog-Signature%3D[removed]%26AWSAccessKeyId%3D[removed]%26Signature%3D[removed]'
    );
  });

  it('removes percent-encoded signature values', () => {
    expect(redactError('bad url https%3A%2F%2Fh%2Fk%3Fsig%3Dabc%26se%3D2026 here')).toBe(
      'bad url https%3A%2F%2Fh%2Fk%3Fsig%3D[removed]%26se%3D2026 here'
    );
    expect(redactError('k%253FX-Amz-Signature%253Ddeadbeef')).toBe(
      'k%253FX-Amz-Signature%253D[removed]'
    );
    // With no encoded ? or & before it, the name is not in a URL query.
    expect(redactError('X-Amz-Signature%253Ddeadbeef')).toBe('X-Amz-Signature%253Ddeadbeef');
  });

  it('keeps a message with no URL and no signature as it is', () => {
    const message =
      'HeadObject s3://ci-cache/k returned HTTP 403 Forbidden. Check access-key, secret-key and region. The request signature we calculated does not match.';
    expect(redactError(message)).toBe(message);
  });

  it('cuts a long message and says how much is left out', () => {
    const long = 'x'.repeat(MAX_ERROR_LENGTH + 25);
    expect(redactError(long)).toBe(
      `${'x'.repeat(MAX_ERROR_LENGTH)}... (25 more characters in the log)`
    );
    expect(redactError('x'.repeat(MAX_ERROR_LENGTH))).toBe('x'.repeat(MAX_ERROR_LENGTH));
  });

  it('redacts a long dotted text quickly', () => {
    const dotted = 'a.'.repeat(40_000);
    const started = performance.now();
    const redacted = redactError(dotted);
    // The bound is generous, so a loaded host does not make the test fail.
    expect(performance.now() - started).toBeLessThan(500);
    expect(redacted.startsWith('a.'.repeat(MAX_ERROR_LENGTH / 2))).toBe(true);
  });

  it('redacts a dotted text at the limit, with schemes in it, quickly', () => {
    const text = 'a.a://'.repeat(Math.floor(MAX_ERROR_LENGTH / 6));
    const started = performance.now();
    redactError(text);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('redactSecrets', () => {
  it('applies the same rules as redactError, with no length cut', () => {
    const long = `${'x'.repeat(MAX_ERROR_LENGTH * 3)} GET https://u:p@h/k?sig=abc failed`;
    expect(redactSecrets(long)).toBe(
      `${'x'.repeat(MAX_ERROR_LENGTH * 3)} GET https://h/k?[query removed] failed`
    );
  });

  it('redacts a long dotted text with no cut quickly', () => {
    const started = performance.now();
    redactSecrets('a.'.repeat(40_000));
    // The bound is generous, so a loaded host does not make the test fail.
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('redactSecrets takes linear time', () => {
  // The bound is generous, so a loaded host does not make the tests fail.
  it.each([
    ['a://', 'a://'.repeat(20_000)],
    ['http://', 'http://'.repeat(Math.ceil(80_000 / 7))],
    [
      'a JSON line of URLs',
      '{"u":"https://h.example/a/b?x=1","v":"http://k.example/c@d","w":"https://e"},'.repeat(1_100),
    ],
    ['a line of URLs with no quotes', 'https://h/a,http://u:p@k/b?s=1,'.repeat(2_600)],
  ])('redacts 80,000 characters of %s in under 500 ms', (_name, text) => {
    expect(text.length).toBeGreaterThanOrEqual(80_000);
    const started = performance.now();
    redactSecrets(text);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
