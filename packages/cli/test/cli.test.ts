import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
