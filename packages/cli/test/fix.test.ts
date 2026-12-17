import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, realpathSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from '@playtest-swarm/sandbox-core';
import {
  assertIsolatedSettings,
  buildClaudeArgs,
  createRunner,
  DEFAULT_NEXUS_SETTINGS,
  MockFixRunner,
  NexusClaudeFixRunner,
  parseClaudeJson,
  redact,
  type FixContext,
} from '../src/runners.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const CLI = join(REPO, 'packages/cli/dist/src/main.js');
const cli = (args: string[], timeoutMs = 400_000) => runProcess(process.execPath, [CLI, ...args], { timeoutMs });

function treeHash(dir: string): string {
  const h = createHash('sha256');
  const walk = (d: string) => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else h.update(relative(dir, p)).update(readFileSync(p));
    }
  };
  walk(dir);
  return h.digest('hex');
}

function ctx(workDir: string, logDir: string, extra: Partial<FixContext> = {}): FixContext {
  const promptPath = join(logDir, 'prompt.md');
  writeFileSync(promptPath, '# fix it');
  return { target: 'vibe-checkout', workDir, promptPath, prompt: '# fix it', reproPath: join(logDir, 'repro.spec.ts'), iteration: 1, logDir, timeoutMs: 30_000, log: () => undefined, ...extra };
}

/* ------------------------------------------------------------------------------ unit */

test('nexus-claude runner refuses the global ~/.claude/settings.json and always passes an isolated --settings', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pts-home-')));
  try {
    assert.throws(() => assertIsolatedSettings(join(home, '.claude/settings.json'), home), /isolated settings/);
    assert.throws(() => assertIsolatedSettings(join(home, '.claude/../.claude/settings.json'), home), /isolated settings/);
    assert.throws(() => assertIsolatedSettings(join(home, '.claude/other.json'), home), /never ~\/\.claude/);
    assert.throws(() => new NexusClaudeFixRunner({ settingsPath: join(home, '.claude/settings.json'), home }), /isolated/);
    const iso = join(home, '.nexus-playtest-claude/settings.json');
    assert.equal(assertIsolatedSettings(iso, home), iso);
    assert.match(DEFAULT_NEXUS_SETTINGS, /\.nexus-playtest-claude\/settings\.json$/);

    const args = buildClaudeArgs({ workDir: '/w/app' }, iso, { model: 'm' });
    assert.equal(args[0], '-p');
    assert.equal(args[args.indexOf('--settings') + 1], iso);
    assert.equal(args[args.indexOf('--setting-sources') + 1], 'project,local', 'user settings are not loaded');
    assert.equal(args[args.indexOf('--add-dir') + 1], '/w/app');
    assert.equal(args[args.indexOf('--output-format') + 1], 'json');
    assert.ok(!args.join(' ').includes('.claude/settings.json'));
    assert.equal(args[args.indexOf('--model') + 1], 'm');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('redact masks credentials; parseClaudeJson reads the result object', () => {
  const s = redact('Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123 key=fw_ABCDEFGHIJKLMNOPQRST api_key="sk-ant-api03-ZZZZZZZZZZZZZZZZZZZZ"');
  assert.ok(!/abcdefghijklmnop|ABCDEFGHIJKLMNOP|ZZZZZZZZZZZZ/.test(s), s);
  const j = parseClaudeJson('noise\n{"type":"result","subtype":"success","is_error":false,"num_turns":4,"duration_ms":1200,"usage":{"input_tokens":10,"output_tokens":20}}');
  assert.equal(j?.num_turns, 4);
  assert.equal(parseClaudeJson('not json'), undefined);
  assert.throws(() => createRunner({ runner: 'command' }), /runner-cmd/);
});

test('NexusClaudeFixRunner drives a claude binary with the isolated settings, prompt on stdin, cwd = work copy', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pts-fakeclaude-')));
  try {
    const work = join(root, 'app');
    const logs = join(root, 'logs');
    mkdirSync(work);
    mkdirSync(logs);
    writeFileSync(join(work, 'app.js'), 'const x = 1; // BUG\n');
    const settings = join(root, 'iso/settings.json');
    mkdirSync(dirname(settings));
    writeFileSync(settings, '{}');
    const record = join(root, 'record.json');
    const fake = join(root, 'claude');
    writeFileSync(
      fake,
      `#!/usr/bin/env node
const fs = require('fs');
let input = '';
process.stdin.on('data', (b) => (input += b)).on('end', () => {
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), stdin: input }));
  fs.writeFileSync('app.js', fs.readFileSync('app.js', 'utf8').replace('// BUG', '// fixed'));
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 3, duration_ms: 900, duration_api_ms: 700, total_cost_usd: 0.0123, usage: { input_tokens: 111, output_tokens: 22 }, modelUsage: { 'accounts/fireworks/models/x': {} }, result: 'F1: fixed' }));
});
`,
    );
    chmodSync(fake, 0o755);
    const runner = new NexusClaudeFixRunner({ settingsPath: settings, claudeBin: fake });
    const r = await runner.run(ctx(work, logs));
    assert.equal(r.ok, true, r.summary);
    assert.equal(r.telemetryStatus, 'live');
    assert.equal(r.telemetry.turns, 3);
    assert.equal(r.telemetry['input tokens'], 111);
    assert.equal(r.telemetry.models, 'accounts/fireworks/models/x');
    const rec = JSON.parse(readFileSync(record, 'utf8')) as { argv: string[]; cwd: string; stdin: string };
    assert.equal(rec.cwd, work);
    assert.equal(rec.argv[rec.argv.indexOf('--settings') + 1], settings);
    assert.equal(rec.stdin, '# fix it');
    assert.match(readFileSync(join(work, 'app.js'), 'utf8'), /fixed/);
    assert.ok(existsSync(r.logPath!));

    const missing = await new NexusClaudeFixRunner({ settingsPath: join(root, 'nope/settings.json'), claudeBin: fake }).run(ctx(work, logs));
    assert.equal(missing.ok, false);
    assert.match(missing.summary, /nexus claude on --settings-path/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('MockFixRunner applies scripted edits inside the work dir only and reports no model telemetry', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pts-mock-')));
  try {
    cpSync(join(REPO, 'examples/vibe-checkout'), join(root, 'app'), { recursive: true });
    mkdirSync(join(root, 'logs'));
    const r = await new MockFixRunner().run(ctx(join(root, 'app'), join(root, 'logs')));
    assert.equal(r.ok, true);
    assert.equal(r.telemetryStatus, 'mock');
    assert.equal(r.telemetry['model calls'], 0);
    assert.match(readFileSync(join(root, 'app/app.js'), 'utf8'), /#apply-coupon'\);/);
    const evil = join(root, 'evil.json');
    writeFileSync(evil, JSON.stringify({ edits: [{ file: '../outside.txt', find: '', replace: 'x' }] }));
    await assert.rejects(new MockFixRunner({ patchFile: evil }).run(ctx(join(root, 'app'), join(root, 'logs'))), /escapes the work dir/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------------------ integration */

test('fix --runner mock: swarm → repro FAIL → patch copy → repro PASS → swarm 0 faults; examples/ untouched', async () => {
  const out = realpathSync(mkdtempSync(join(tmpdir(), 'pts-fix-it-')));
  const before = treeHash(join(REPO, 'examples'));
  try {
    const r = await cli(['fix', '--target', 'vibe-checkout', '--runner', 'mock', '--offline-heuristic', '--no-video', '--steps', '24', '--out', out, '--cleanup']);
    const stdout = r.stdout.toString();
    assert.equal(r.code, 0, stdout + r.stderr.toString());
    const dir = join(out, 'fix/vibe-checkout');
    const s = JSON.parse(readFileSync(join(dir, 'fix-summary.json'), 'utf8'));
    assert.equal(s.status, 'fixed');
    assert.deepEqual(s.verified, { reproPassAfter: true, swarmCleanAfter: true, reproFailedBefore: true, sourceUntouched: true });
    assert.ok(s.before.swarm.faults.length >= 3);
    assert.ok(s.before.repro.failed >= 3);
    assert.equal(s.iterations[0].repro.failed, 0);
    assert.ok(s.iterations[0].repro.tests.length >= 3 && s.iterations[0].repro.tests.every((t: { status: string }) => t.status === 'passed'), JSON.stringify(s.iterations[0].repro.tests));
    assert.ok(s.before.repro.tests.every((t: { status: string }) => t.status !== 'passed'));
    assert.equal(s.iterations[0].swarm.faults.length, 0);
    assert.equal(s.iterations[0].runner.telemetryStatus, 'mock');
    assert.deepEqual(s.diff.files.map((f: { file: string }) => f.file).sort(), ['app.js', 'style.css']);
    const patch = readFileSync(join(dir, 'fix.diff'), 'utf8');
    assert.match(patch, /^\+.*#apply-coupon/m);
    const html = readFileSync(join(dir, 'fix-report.html'), 'utf8');
    assert.match(html, /FIXED ✓/);
    assert.ok(!/class="bad">FAIL<\/td><\/tr>/.test(html), 'after-fix column must not show FAIL');
    for (const f of ['before/repro.spec.ts', 'before/fix-prompt.md', 'after/report.html', 'prompt-1.md']) assert.ok(existsSync(join(dir, f)), f);
    assert.ok(!existsSync(s.workDir), '--cleanup removes the working copy');
    assert.equal(treeHash(join(REPO, 'examples')), before, 'examples/ must not change');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('fix --runner command on the mobile replay target; partial mock patch is reported as not-fixed', async () => {
  const out = realpathSync(mkdtempSync(join(tmpdir(), 'pts-fix-cmd-')));
  try {
    const apply = join(out, 'apply.mjs');
    writeFileSync(
      apply,
      `import fs from 'node:fs';
const p = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
for (const e of p.edits) { const s = fs.readFileSync(e.file, 'utf8'); fs.writeFileSync(e.file, s.replace(e.find, e.replace)); }
fs.writeFileSync(process.argv[3], JSON.stringify({ prompt: fs.existsSync(process.env.PTS_FIX_PROMPT), workdir: fs.realpathSync(process.env.PTS_WORKDIR) === fs.realpathSync(process.cwd()) }));
`,
    );
    const seen = join(out, 'seen.json');
    const cmd = `node ${apply} ${join(REPO, 'packages/cli/fixtures/mock-fixes/idroid-mock-app.json')} ${seen}`;
    const r = await cli(['fix', '--target', 'idroid-mock-app', '--runner', 'command', '--runner-cmd', cmd, '--offline-heuristic', '--no-video', '--out', out, '--cleanup']);
    assert.equal(r.code, 0, r.stdout.toString() + r.stderr.toString());
    assert.deepEqual(JSON.parse(readFileSync(seen, 'utf8')), { prompt: true, workdir: true });
    const s = JSON.parse(readFileSync(join(out, 'fix/idroid-mock-app/fix-summary.json'), 'utf8'));
    assert.equal(s.status, 'fixed');
    assert.equal(s.iterations[0].runner.telemetryStatus, 'command');

    const partial = join(out, 'partial.json');
    const full = JSON.parse(readFileSync(join(REPO, 'packages/cli/fixtures/mock-fixes/vibe-checkout.json'), 'utf8'));
    writeFileSync(partial, JSON.stringify({ edits: full.edits.slice(0, 1) }));
    const p = await cli(['fix', '--target', 'vibe-checkout', '--runner', 'mock', '--mock-patch', partial, '--max-iterations', '1', '--offline-heuristic', '--no-video', '--steps', '24', '--out', out, '--cleanup']);
    assert.equal(p.code, 1, 'not fixed → exit 1');
    const ps = JSON.parse(readFileSync(join(out, 'fix/vibe-checkout/fix-summary.json'), 'utf8'));
    assert.equal(ps.status, 'not-fixed');
    assert.ok(ps.iterations[0].repro.failed > 0);
    assert.ok(ps.iterations[0].swarm.faults.length > 0);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('fix refuses a working copy inside examples/ (before creating anything)', async () => {
  const wd = join(REPO, 'examples/vibe-checkout/.pts-should-not-exist');
  const r = await cli(['fix', '--target', 'vibe-checkout', '--runner', 'mock', '--workdir', wd, '--offline-heuristic']);
  assert.equal(r.code, 1);
  assert.match(r.stderr.toString(), /refusing to work in/);
  assert.ok(!existsSync(wd));
});
