// Runs each action entry in dist/ once, with minimal GitHub Actions inputs and no bucket. A good
// bundle stops at the missing bucket or another input check. A broken bundle crashes when it
// loads or when it makes the CI host, for example with "X is not a constructor". The dist
// check in CI runs this file after `npm run build`, so a broken bundle fails that job and not
// only the integration jobs.
//
// Usage: node scripts/smokeDist.ts
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TIMEOUT_MS = 20_000;

// Text that a good entry never prints. A JavaScript error can be caught by the action and
// printed as a warning, so the check reads all output and not only the exit code.
const CRASH =
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError)\b|is not a (?:constructor|function)|Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND|ERR_REQUIRE_ESM|Unhandled|^\s+at .+:\d+:\d+\)?$/m;

interface Result {
  entry: string;
  ok: boolean;
  reason: string;
  output: string;
}

const dist = join(import.meta.dirname, '..', 'dist');
const entries = readdirSync(dist, { withFileTypes: true })
  .filter((d) => d.isDirectory() && d.name !== 'lib' && existsSync(join(dist, d.name, 'index.js')))
  .map((d) => d.name)
  .sort();

function run(entry: string): Promise<Result> {
  const work = mkdtempSync(join(tmpdir(), `smoke-dist-${entry}-`));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: work,
    GITHUB_ACTIONS: 'true',
    GITHUB_WORKSPACE: work,
    RUNNER_TEMP: work,
    INPUT_PATH: 'x',
    INPUT_KEY: 'k',
  };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(dist, entry, 'index.js')], { cwd: work, env });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      rmSync(work, { recursive: true, force: true });
      let reason = '';
      if (signal) reason = `stopped by ${signal} (time limit ${TIMEOUT_MS} ms)`;
      else if (code !== 0 && code !== 1) reason = `exit code ${code}`;
      else if (CRASH.test(output)) reason = `crash text in output: ${output.match(CRASH)?.[0]}`;
      else if (output.trim() === '') reason = 'no output';
      resolve({ entry, ok: reason === '', reason, output });
    });
  });
}

if (entries.length === 0) {
  console.error(`No entries found in ${dist}. Run npm run build first.`);
  process.exit(1);
}

const results = await Promise.all(entries.map(run));
for (const r of results) {
  console.log(`${r.ok ? 'ok  ' : 'FAIL'} dist/${r.entry}${r.ok ? '' : `: ${r.reason}`}`);
  if (!r.ok) console.log(r.output.replace(/^/gm, '    '));
}
if (results.some((r) => !r.ok)) {
  console.error('::error::A dist bundle crashed. Rebuild dist from a clean npm ci install.');
  process.exit(1);
}
