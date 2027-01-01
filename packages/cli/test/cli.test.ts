import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from '@playtest-swarm/sandbox-core';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const CLI = join(REPO, 'packages/cli/dist/src/main.js');
const run = (args: string[]) => runProcess(process.execPath, [CLI, ...args], { timeoutMs: 120000 });

test('--version and --help', async () => {
  const v = await run(['--version']);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.toString().trim(), '0.2.0');
  const h = await run(['--help']);
  assert.equal(h.code, 0);
  assert.match(h.stdout.toString(), /playtestswarm demo/);
  assert.match(h.stdout.toString(), /--offline-heuristic/);
  assert.equal((await run(['bogus'])).code, 64);
});

test('run --mobile-replay --flow with --expect verifies the catalogue', async () => {
  const out = mkdtempSync(join(tmpdir(), 'pts-cli-'));
  try {
    const app = join(REPO, 'examples/idroid-mock-app');
    const r = await run(['run', '--mobile-replay', join(app, 'app.mjs'), '--flow', join(app, 'flows/crash-empty-title.json'), '--out', out, '--name', 'crash', '--no-video', '--offline-heuristic', '--fail-on-fault']);
    assert.equal(r.code, 1, 'fail-on-fault exits 1 when a fault is found');
    assert.match(r.stdout.toString(), /MobileCrash\/crash/);
    for (const f of ['report.html', 'repro.spec.ts', 'fix-prompt.md', 'findings.json']) assert.ok(existsSync(join(out, 'crash', f)), f);
    assert.equal(JSON.parse(readFileSync(join(out, 'crash', 'findings.json'), 'utf8')).faults.length, 1);
    const missing = await run(['run', '--mobile-replay', join(app, 'app.mjs'), '--flow', join(app, 'flows/happy-path.json'), '--out', out, '--no-video', '--no-minimize', '--offline-heuristic', '--expect', join(app, 'expected-faults.json')]);
    assert.equal(missing.code, 2, 'missing expected faults exit 2');
    assert.match(missing.stdout.toString(), /MISSING: save-empty-title-crash/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('a target that no session can open is an error, not "0 faults"', async () => {
  const out = mkdtempSync(join(tmpdir(), 'pts-cli-'));
  try {
    // Nothing can be served on port 1: browsers refuse to open it.
    const r = await run(['run', '--url', 'http://127.0.0.1:1/', '--name', 'dead', '--out', out, '--offline-heuristic', '--no-video']);
    assert.equal(r.code, 1);
    assert.match(r.stderr.toString(), /could not play dead: all \d+ sessions failed/);
    assert.doesNotMatch(r.stderr.toString(), /\n\s+at /, 'no stack trace for a user error');
    assert.equal(existsSync(join(out, 'dead', 'report.html')), false, 'no clean-looking report');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('generated web repros all reproduce, also when a worker gets a second one', async () => {
  const out = mkdtempSync(join(tmpdir(), 'pts-cli-'));
  try {
    const demo = await run(['demo', '--target', 'vibe-checkout', '--out', out, '--offline-heuristic', '--no-video']);
    assert.equal(demo.code, 0, demo.stderr.toString());
    assert.equal(demo.stdout.toString().match(/\(verified, /g)?.length, 3, 'every planted bug replays from a clean start');
    // Two workers, one kept busy: the other must run both groups of the vibe-checkout repros.
    mkdirSync(join(out, 'a-busy'));
    writeFileSync(join(out, 'a-busy', 'repro.spec.ts'), "import { test } from '@playwright/test';\ntest('busy', () => new Promise((r) => setTimeout(r, 8000)));\n");
    const r = spawnSync(
      process.execPath,
      [join(REPO, 'node_modules/@playwright/test/cli.js'), 'test', '-c', join(REPO, 'playwright.repro.config.ts'), '--workers=2'],
      { timeout: 120000, env: { ...process.env, PTS_REPRO_DIR: out, PTS_EXPECT_BUG: '1', NODE_PATH: join(REPO, 'node_modules'), PTS_APP_DIR: join(REPO, 'examples/vibe-checkout') } },
    );
    assert.equal(r.status, 0, r.stdout.toString());
    assert.match(r.stdout.toString(), /4 passed/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
