import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from '@playtest-swarm/sandbox-core';
import { minimizeAll, runFlow, type RecordedFlow } from '@playtest-swarm/swarm-engine';
import { buildFixPrompt, buildReproSpec, writeArtifacts } from '../src/index.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const APP = join(REPO, 'examples/idroid-mock-app');

test('writes report.html, repro.spec.ts, fix-prompt.md, replay.mp4 and findings.json', async () => {
  const flow = JSON.parse(readFileSync(join(APP, 'flows/sync-double-tap.json'), 'utf8')) as RecordedFlow;
  const out = mkdtempSync(join(tmpdir(), 'pts-rep-'));
  try {
    const result = await runFlow({ kind: 'idroid-replay', name: 'idroid-mock-app', module: join(APP, 'app.mjs') }, flow, { recordDir: join(out, 'frames') });
    const repros = await minimizeAll(result, { budget: 6 });
    const p = await writeArtifacts(result, repros, { outDir: out, appModule: join(APP, 'app.mjs'), sourceDir: APP, repoRoot: REPO, reproPath: 'repro.spec.ts' });
    for (const f of [p.report, p.repro, p.prompt, p.video!, p.findings]) assert.ok(existsSync(f), f);

    const html = readFileSync(p.report, 'utf8');
    assert.match(html, /<script id="data" type="application\/json">/);
    assert.ok(!/<(script|link|img)[^>]+(src|href)="https?:/i.test(html), 'no external resources');
    assert.match(html, /data:image\/jpeg;base64,/);
    const data = JSON.parse(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(html)![1]);
    assert.equal(data.faults.length, result.faults.length);

    const spec = readFileSync(p.repro, 'utf8');
    for (const f of result.faults) assert.ok(spec.includes(`${f.id} [${f.type}/${f.subtype}]`));
    assert.match(spec, /const SIGNATURE = /);

    const prompt = readFileSync(p.prompt, 'utf8');
    assert.match(prompt, /# Fix request: 2 deterministic fault\(s\)/);
    assert.match(prompt, /examples\/idroid-mock-app\/app\.mjs:\d+/, 'points at source lines');
    assert.match(prompt, /## Definition of done/);

    const probe = await runProcess('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'csv=p=0', p.video!]);
    assert.equal(probe.stdout.toString().trim(), 'h264,1280,720');
    const findings = JSON.parse(readFileSync(p.findings, 'utf8'));
    assert.equal(findings.faults.length, 2);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('web repro spec maps every fault type to an assertion and is self-contained', () => {
  const vp = { width: 390, height: 844, label: 'mobile-390x844', isMobile: true, hasTouch: true };
  const base = { sessionId: 's1', persona: 'chaos-gremlin', viewport: vp, step: 3, t: 900, actionIndex: 0, highlight: [], occurrences: [] };
  const faults = [
    { ...base, id: 'F1', type: 'ConsoleError', subtype: 'uncaught-exception', severity: 'critical', title: 'Uncaught TypeError', detail: 'TypeError: boom', signature: 'a', evidence: { message: 'TypeError: boom', stack: 'TypeError: boom\n    at f (http://127.0.0.1:1/app.js:3:1)' } },
    { ...base, id: 'F2', type: 'DeadClick', subtype: 'no-response', severity: 'major', title: 'Dead click', detail: 'x', signature: 'b', evidence: { selector: '#apply', text: 'Apply' } },
    { ...base, id: 'F3', type: 'LayoutOverflow', subtype: 'offscreen-control', severity: 'critical', title: 'cta', detail: 'x', signature: 'c', evidence: { selector: '#cta' } },
    { ...base, id: 'F4', type: 'SoftlockFreeze', subtype: 'softlock', severity: 'critical', title: 'stuck', detail: 'x', signature: 'd', evidence: { stallMs: 3700 } },
  ];
  const result = {
    target: { kind: 'web', name: 'demo', url: 'http://127.0.0.1:1/' }, entry: 'http://127.0.0.1:1/', startedAt: 'now', durationMs: 1, mode: 'offline-heuristic', seed: 1,
    sessions: [{ sessionId: 's1', persona: 'chaos-gremlin', viewport: vp, seed: 5, settleMs: 60, entry: '', actions: [], observations: [], frames: [], faults: [], endedBy: 'budget' }],
    faults,
  } as never;
  const repros = faults.map((f) => ({ faultId: f.id, sessionId: 's1', persona: 'p', originalLength: 2, actions: [{ kind: 'click', target: '#apply' }], verified: true, runs: 1 })) as never;
  const spec = buildReproSpec(result, repros, { appDir: '/tmp/app' });
  assert.match(spec, /from '@playwright\/test'/);
  assert.ok(!spec.includes('@playtest-swarm'), 'web repro has no PlaytestSwarm dependency');
  assert.match(spec, /clock\.pauseAt\(/, 'web repro does not depend on real time');
  assert.match(spec, /e\.includes\("TypeError: boom"\)/);
  assert.match(spec, /after\.mutations > before\.mutations/);
  assert.match(spec, /box\.x \+ box\.width <= VIEWPORT\.width/);
  assert.match(spec, /final 3700 ms of virtual time/);
  assert.match(spec, /page\.clock\.install/);
  const prompt = buildFixPrompt(result, repros, {});
  assert.match(prompt, /### F2 · DeadClick\/no-response/);
});
