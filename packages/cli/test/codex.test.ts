import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, realpathSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertIsolatedCodexHome, buildCodexArgs, createRunner, NexusCodexFixRunner, parseCodexJsonl, redact, type FixContext } from '../src/runners.js';

test('Codex isolation refuses global, descendants, symlink ancestors and config symlinks', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pts-codex-home-')));
  try {
    mkdirSync(join(home, '.codex'));
    writeFileSync(join(home, '.codex/config.toml'), '');
    symlinkSync(join(home, '.codex'), join(home, 'alias'));
    for (const p of ['.codex', '.codex/child', 'alias', 'alias/missing/child']) assert.throws(() => assertIsolatedCodexHome(join(home, p), home), /isolated/);
    mkdirSync(join(home, 'iso'));
    symlinkSync(join(home, '.codex/config.toml'), join(home, 'iso/config.toml'));
    assert.throws(() => assertIsolatedCodexHome(join(home, 'iso'), home), /isolated/);
    assert.equal(assertIsolatedCodexHome(join(home, 'safe/new'), home), join(home, 'safe/new'));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('Codex args use supported 0.178.0 options and stdin', () => {
  assert.deepEqual(buildCodexArgs({ workDir: '/work dir' }, '/last', { model: 'test-model' }), ['exec', '-s', 'workspace-write', '-C', '/work dir', '--skip-git-repo-check', '--ephemeral', '--json', '-o', '/last', '-m', 'test-model', '-']);
  assert.ok(!buildCodexArgs({ workDir: '/w' }, '/last').includes('-m'));
  assert.equal(createRunner({ runner: 'nexus-codex', nexusCodexHome: '/tmp/pts-isolated' }).name, 'nexus-codex');
});

test('Codex JSONL tolerates noise and malformed events, sums usage, redacts reply/errors', () => {
  const j = parseCodexJsonl(['noise', '{', 'null', JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 3, cached_input_tokens: 2 } }), JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 4, output_tokens: 'bad' } }), JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'person@example.test sk-abcdefghijklmnop' } }), JSON.stringify({ type: 'turn.failed', error: { message: 'worker.internal' } }), JSON.stringify({ type: 'error', message: 'token=abcdefghijk' })].join('\n'));
  assert.equal(j.telemetry.turns, 2);
  assert.equal(j.telemetry.items, 1);
  assert.equal(j.telemetry['input tokens'], 16);
  assert.equal(j.telemetry['output tokens'], 3);
  assert.equal(j.telemetry['cache read tokens'], 2);
  assert.equal(j.errors.length, 2);
  assert.ok(!/person@|abcdefghijklmnop|worker.internal|abcdefghijk/.test(JSON.stringify(j)));
  assert.equal(parseCodexJsonl('garbage').completed, false);
  assert.ok(!redact('10.2.3.4 192.168.1.2 172.16.4.5').includes('10.2'));
});

test('Codex fake executable verifies env/stdin/cwd, sanitized artifacts, missing config and failures', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pts-codex-run-')));
  try {
    const iso = join(root, 'iso'); mkdirSync(iso);
    const work = join(root, 'work'); mkdirSync(work);
    const logs = join(root, 'logs'); mkdirSync(logs);
    const ctx: FixContext = { target: 'fixture', workDir: work, logDir: logs, promptPath: '', prompt: 'fix fixture', reproPath: '', iteration: 1, timeoutMs: 5000, log: () => {} };
    const fake = join(root, 'fake.cjs');
    const runner = new NexusCodexFixRunner({ codexHome: iso, codexBin: fake });
    const missing = await runner.run(ctx);
    assert.equal(missing.telemetryStatus, 'error');
    assert.match(missing.summary, /nexus codex on --config-path .*config.toml.* --data-dir/);
    writeFileSync(join(iso, 'config.toml'), '');
    writeFileSync(fake, `#!/usr/bin/env node
const fs = require('node:fs');
let input = ''; process.stdin.on('data', b => input += b).on('end', () => {
fs.writeFileSync(${JSON.stringify(join(root, 'record.json'))}, JSON.stringify({ home: process.env.CODEX_HOME, input, cwd: process.cwd(), args: process.argv.slice(2) }));
fs.writeFileSync(process.argv[process.argv.indexOf('-o')+1], 'person@example.test token=abcdefghijklmnop');
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:8,output_tokens:2}}));
});`);
    chmodSync(fake, 0o755);
    const r = await runner.run(ctx);
    assert.equal(r.ok, true); assert.equal(r.telemetryStatus, 'live');
    const rec = JSON.parse(readFileSync(join(root, 'record.json'), 'utf8'));
    assert.equal(rec.home, iso); assert.equal(rec.cwd, work); assert.equal(rec.input, ctx.prompt);
    assert.equal(rec.args.at(-1), '-');
    for (const file of readdirSync(logs)) assert.ok(!/person@|abcdefghijklmnop/.test(readFileSync(join(logs, file), 'utf8')));
    assert.equal(readdirSync(logs).length, 2);
    writeFileSync(fake, '#!/usr/bin/env node\nconsole.log(JSON.stringify({type:"turn.failed",error:{message:"failed"}}));');
    const failed = await runner.run(ctx);
    assert.equal(failed.ok, false); assert.equal(failed.telemetryStatus, 'error');
    const absent = await new NexusCodexFixRunner({ codexHome: iso, codexBin: join(root, 'absent') }).run(ctx);
    assert.equal(absent.ok, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
