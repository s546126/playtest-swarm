import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRng, type Observation } from '@playtest-swarm/sandbox-core';
import {
  aggregateFaults,
  minimizeAll,
  ModelPlanner,
  newMemory,
  PERSONAS,
  resolveModelConfig,
  runFlow,
  runSwarm,
  validateAction,
  type RecordedFlow,
  type SwarmEvent,
  type TargetSpec,
} from '../src/index.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const APP = join(REPO, 'examples/idroid-mock-app');
const target: TargetSpec = { kind: 'idroid-replay', name: 'idroid-mock-app', module: join(APP, 'app.mjs') };
const flow = (name: string) => JSON.parse(readFileSync(join(APP, 'flows', `${name}.json`), 'utf8')) as RecordedFlow;

const VP = { width: 390, height: 844 };
const OBS: Observation = {
  sessionId: 's', step: 0, t: 0, url: 'u', viewport: VP, frameHash: 'f', logs: [], stateDigest: 'd', mutationCount: 0, alive: true,
  layout: { viewport: VP, scrollWidth: 390, scrollHeight: 844, horizontalOverflow: false, horizontallyScrollable: false, hudIds: [], overlaps: [] },
  elements: [
    { id: '#buy', selector: '#buy', role: 'button', text: 'Place order', box: { x: 0, y: 0, width: 100, height: 40 }, visible: true, enabled: true, inViewport: true, horizontallyClipped: false },
    { id: '#q', selector: '#q', role: 'input', text: '', box: { x: 0, y: 50, width: 100, height: 40 }, visible: true, enabled: true, inViewport: true, horizontallyClipped: false },
  ],
};

test('model config: offline by default, Fireworks/Nexus endpoint when configured', () => {
  assert.equal(resolveModelConfig({}, false).mode, 'offline-heuristic');
  assert.equal(resolveModelConfig({ FIREWORKS_API_KEY: 'k', PLAYTEST_MODEL: 'm' }, true).mode, 'offline-heuristic');
  assert.match((resolveModelConfig({ FIREWORKS_API_KEY: 'k' }, false) as { reason: string }).reason, /PLAYTEST_MODEL/);
  const m = resolveModelConfig({ FIREWORKS_API_KEY: 'k', PLAYTEST_MODEL: 'm', NEXUS_BASE_URL: 'http://gw.local/v1/' }, false);
  assert.equal(m.mode, 'model');
  if (m.mode === 'model') assert.equal(m.config.baseUrl, 'http://gw.local/v1');
  const d = resolveModelConfig({ FIREWORKS_API_KEY: 'k', PLAYTEST_MODEL: 'm' }, false);
  if (d.mode === 'model') assert.equal(d.config.baseUrl, 'https://api.fireworks.ai/inference/v1');
});

test('validateAction only accepts known targets and clamps numbers', () => {
  assert.deepEqual(validateAction({ kind: 'click', target: '#buy' }, OBS), { kind: 'click', target: '#buy', label: 'model' });
  assert.equal(validateAction({ kind: 'click', target: '#nope' }, OBS), undefined, 'hallucinated element rejected');
  assert.equal(validateAction({ kind: 'eval', code: 'x' }, OBS), undefined);
  assert.deepEqual(validateAction({ kind: 'burstClick', target: '#buy', count: 99, intervalMs: 1 }, OBS), { kind: 'burstClick', target: '#buy', count: 8, intervalMs: 20, label: 'model' });
  assert.equal(validateAction({ kind: 'key', key: 'rm -rf /' }, OBS), undefined);
  assert.deepEqual(validateAction({ kind: 'tapXY', x: 9999, y: -5 }, OBS), { kind: 'tapXY', x: 389, y: 0, label: 'model' });
});

test('ModelPlanner speaks OpenAI-compatible chat completions and falls back safely', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  let reply = '{"action":{"kind":"click","target":"#buy"},"why":"cta"}';
  const fake = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ choices: [{ message: { content: reply } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
  }) as unknown as typeof fetch;
  const p = new ModelPlanner({ baseUrl: 'http://gw/v1', apiKey: 'test-key', model: 'test-model' }, fake);
  const a = await p.decide(PERSONAS.speedrunner, OBS, []);
  assert.deepEqual(a, { kind: 'click', target: '#buy', label: 'model' });
  assert.equal(calls[0].url, 'http://gw/v1/chat/completions');
  assert.equal((calls[0].init.headers as Record<string, string>).authorization, 'Bearer test-key');
  const body = JSON.parse(String(calls[0].init.body));
  assert.equal(body.model, 'test-model');
  assert.equal(body.temperature, 0);
  assert.ok(!String(calls[0].init.body).includes('test-key'), 'key is never put in the prompt');
  reply = 'I think you should click the shiny thing';
  assert.equal(await p.decide(PERSONAS.speedrunner, OBS, []), undefined);
  assert.deepEqual(p.usage, { calls: 2, failures: 1, promptTokens: 20, completionTokens: 10 });
});

test('heuristic personas are deterministic for a given seed', () => {
  for (const persona of Object.values(PERSONAS)) {
    const run = () => {
      const rng = createRng(99);
      const mem = newMemory();
      return Array.from({ length: 12 }, () => persona.decide({ obs: OBS, rng, mem, caps: { keyboard: true, pointer: true, touch: true, deterministicClock: true, domIntrospection: true, logcat: false } }));
    };
    assert.deepEqual(run(), run(), persona.name);
  }
  assert.equal(PERSONAS['mobile-viewport-fuzzer'].viewports()[0].width, 390);
  assert.equal(PERSONAS['mobile-viewport-fuzzer'].viewports()[0].height, 844);
});

test('recorded flows replay deterministically: happy path is clean, bad flows fault', async () => {
  const happy = await runFlow(target, flow('happy-path'));
  assert.deepEqual(happy.faults, [], 'no false positives on the happy path');
  const crash = await runFlow(target, flow('crash-empty-title'));
  assert.deepEqual(crash.faults.map((f) => `${f.type}/${f.subtype}`), ['MobileCrash/crash']);
  const sync = await runFlow(target, flow('sync-double-tap'));
  assert.deepEqual(sync.faults.map((f) => `${f.type}/${f.subtype}`).sort(), ['MobileCrash/anr', 'SoftlockFreeze/ui-freeze']);
});

test('swarm on the replay sandbox is reproducible and its repros verify', async () => {
  const opts = { target, steps: 30, seed: 1337, model: { mode: 'offline-heuristic' as const, reason: 'test' } };
  const a = await runSwarm(opts);
  const b = await runSwarm(opts);
  assert.deepEqual(a.faults.map((f) => f.signature), b.faults.map((f) => f.signature));
  assert.deepEqual(new Set(a.sessions.map((s) => s.persona)), new Set(['speedrunner', 'chaos-gremlin', 'clueless-newbie', 'mobile-viewport-fuzzer']));
  assert.ok(a.faults.some((f) => f.type === 'MobileCrash'));
  const repros = await minimizeAll(a, { budget: 8 });
  assert.equal(repros.length, a.faults.length);
  assert.ok(repros.every((r) => r.verified && r.actions.length <= r.originalLength));
  assert.deepEqual(aggregateFaults(a.sessions).map((f) => f.id), a.faults.map((f) => f.id));
});

test('onEvent streams swarm-start → session/action/fault → swarm-end, consistent with the result', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'pts-events-'));
  try {
    const events: SwarmEvent[] = [];
    const res = await runFlow(target, flow('crash-empty-title'), { recordDir: dir, onEvent: (e) => events.push(e), runId: 'r1' });
    const types = events.map((e) => e.type);
    assert.equal(types[0], 'swarm-start');
    assert.equal(types.at(-1), 'swarm-end');
    assert.ok(types.indexOf('session-start') < types.indexOf('action'));
    assert.ok(events.every((e) => e.runId === 'r1'));
    const actions = events.filter((e) => e.type === 'action' && e.index >= 0);
    assert.equal(actions.length, res.sessions[0].actions.length);
    assert.ok(actions.every((e) => e.type === 'action' && e.framePath?.startsWith(dir)), 'every action carries its recorded frame');
    const faults = events.filter((e) => e.type === 'fault');
    assert.deepEqual(faults.map((e) => e.type === 'fault' && `${e.fault.type}/${e.fault.subtype}`), ['MobileCrash/crash']);
    const end = events.at(-1)!;
    assert.ok(end.type === 'swarm-end' && end.faults.length === res.faults.length);
    // A throwing consumer must never break the swarm.
    const again = await runFlow(target, flow('happy-path'), { onEvent: () => { throw new Error('boom'); } });
    assert.deepEqual(again.faults, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
