import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { InteractiveElement, Observation } from '@playtest-swarm/sandbox-core';
import {
  ConsoleErrorDetector,
  createDetectors,
  DeadClickDetector,
  firstStackFrame,
  LayoutOverflowDetector,
  MobileCrashDetector,
  SoftlockFreezeDetector,
  type InspectContext,
} from '../src/index.js';

const VP = { width: 390, height: 844, label: 'mobile-390x844' };

function el(id: string, extra: Partial<InteractiveElement> = {}): InteractiveElement {
  return { id, selector: id, role: 'button', text: id, box: { x: 10, y: 10, width: 80, height: 40 }, visible: true, enabled: true, inViewport: true, horizontallyClipped: false, ...extra };
}

function obs(step: number, extra: Partial<Observation> = {}): Observation {
  return {
    sessionId: 's',
    step,
    t: step * 500,
    url: 'http://app/',
    viewport: VP,
    frameHash: 'f',
    elements: [],
    logs: [],
    layout: { viewport: VP, scrollWidth: 390, scrollHeight: 844, horizontalOverflow: false, horizontallyScrollable: false, hudIds: [], overlaps: [] },
    stateDigest: 'd',
    mutationCount: 0,
    alive: true,
    ...extra,
  };
}

const ctx = (o: Partial<InspectContext> & { obs: Observation }): InspectContext => ({ sessionId: 's', persona: 'p', actionIndex: 0, ...o });

test('ConsoleError: uncaught exception is critical, echo and noise are deduplicated', () => {
  const d = new ConsoleErrorDetector();
  const stack = "TypeError: x\n    at jump (http://127.0.0.1:5555/game.js:65:14)";
  const f = d.inspect(ctx({ obs: obs(1, { logs: [
    { t: 1, level: 'pageerror', source: 'pageerror', message: 'TypeError: x', stack },
    { t: 1, level: 'error', source: 'console', message: 'Uncaught TypeError: x' },
    { t: 1, level: 'error', source: 'console', message: 'Failed to load resource: the server responded with a status of 404 (favicon.ico)' },
  ] }) }));
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'critical');
  assert.equal(f[0].subtype, 'uncaught-exception');
  assert.equal(firstStackFrame(stack), 'http://127.0.0.1:5555/game.js:65:14');
  const plain = d.inspect(ctx({ obs: obs(2, { logs: [{ t: 2, level: 'error', source: 'console', message: 'payment widget failed' }] }) }));
  assert.equal(plain[0].severity, 'major');
  assert.equal(d.inspect(ctx({ obs: obs(3, { logs: [{ t: 3, level: 'warn', source: 'console', message: 'deprecated' }] }) })).length, 0);
});

test('DeadClick fires only for a visible, enabled, unobstructed control that changed nothing', () => {
  const prev = obs(1, { elements: [el('#apply'), el('#off', { enabled: false }), el('#hidden', { occludedBy: '#hud' }), el('#name', { role: 'input' })] });
  const click = (target: string, after: Partial<Observation> = {}) =>
    new DeadClickDetector().inspect(ctx({ prev, obs: obs(2, { elements: prev.elements, ...after }), action: { kind: 'click', target }, actResult: { ok: true, targetBox: prev.elements[0].box } }));
  const f = click('#apply');
  assert.equal(f.length, 1);
  assert.equal(f[0].type, 'DeadClick');
  assert.equal(click('#apply', { mutationCount: 3 }).length, 0, 'DOM mutation = response');
  assert.equal(click('#apply', { url: 'http://app/next' }).length, 0, 'navigation = response');
  assert.equal(click('#apply', { stateDigest: 'other' }).length, 0, 'state change = response');
  assert.equal(click('#off').length, 0, 'disabled control is not a dead click');
  assert.equal(click('#hidden').length, 0, 'occluded control is a layout fault, not a dead click');
  assert.equal(click('#name').length, 0, 'focusing an input is not a dead click');
});

test('LayoutOverflow: unreachable CTA, grouped HUD occlusion, scrollable overflow', () => {
  const d = new LayoutOverflowDetector();
  const o = obs(1, {
    elements: [
      el('#cta', { box: { x: 348, y: 600, width: 170, height: 48 }, horizontallyClipped: true, inViewport: false }),
      el('#left', { box: { x: 10, y: 760, width: 80, height: 64 }, occludedBy: '#hud', occluderBox: { x: 0, y: 768, width: 390, height: 56 } }),
      el('#jump', { box: { x: 100, y: 760, width: 80, height: 64 }, occludedBy: '#hud' }),
    ],
    layout: { viewport: VP, scrollWidth: 518, scrollHeight: 844, horizontalOverflow: true, horizontallyScrollable: false, hudIds: ['#hud'], overlaps: [] },
  });
  const f = d.inspect(ctx({ obs: o }));
  assert.deepEqual(f.map((x) => x.subtype).sort(), ['hud-overlap', 'offscreen-control']);
  assert.equal(f.find((x) => x.subtype === 'offscreen-control')!.severity, 'critical');
  assert.equal((f.find((x) => x.subtype === 'hud-overlap')!.evidence.controls as unknown[]).length, 2);
  assert.equal(d.inspect(ctx({ obs: { ...o, step: 2 } })).length, 0, 'reported once per signature');
  const scroll = new LayoutOverflowDetector().inspect(ctx({ obs: obs(1, { layout: { ...o.layout, hudIds: [], horizontallyScrollable: true } }) }));
  assert.deepEqual(scroll.map((x) => [x.subtype, x.severity]), [['horizontal-scroll', 'minor']]);
  assert.equal(new LayoutOverflowDetector().inspect(ctx({ obs: obs(1, { elements: [el('#ok')] }) })).length, 0);
});

test('SoftlockFreeze needs a long stall under inputs that are expected to work', () => {
  const play = (digest: (i: number) => string, keys: string[], probeScene = 'playing') => {
    const d = new SoftlockFreezeDetector();
    const faults = [];
    let prev: Observation | undefined;
    for (let i = 0; i < keys.length; i++) {
      const o = obs(i, { stateDigest: digest(i), frameHash: 'same', probe: { scene: probeScene, idleScenes: ['paused'] } });
      faults.push(...d.inspect(ctx({ prev, obs: o, action: i ? { kind: 'key', key: keys[i] } : undefined, actResult: { ok: true }, actionIndex: i - 1 })));
      prev = o;
    }
    return faults;
  };
  // Space and ArrowRight changed the state early on (proven), then nothing changes any more.
  const stuck = play((i) => (i < 3 ? `s${i}` : 'stuck'), ['-', 'Space', 'ArrowRight', 'Space', 'ArrowRight', 'Space', 'ArrowRight', 'Space', 'ArrowRight', 'Space']);
  assert.equal(stuck.length, 1);
  assert.equal(stuck[0].type, 'SoftlockFreeze');
  assert.equal(stuck[0].subtype, 'ui-freeze');
  // Keys that never did anything (unmapped keys) do not count.
  assert.equal(play((i) => (i < 2 ? `s${i}` : 's1'), ['-', 'Space', 'q', 'Shift', 'q', 'Shift', 'q', 'Shift', 'q', 'Shift']).length, 0);
  // Idle scenes (pause menu) are never softlocks.
  assert.equal(play((i) => (i < 3 ? `s${i}` : 'stuck'), ['-', 'Space', 'ArrowRight', 'Space', 'ArrowRight', 'Space', 'ArrowRight', 'Space', 'ArrowRight', 'Space'], 'paused').length, 0);
  // A responsive app never trips the detector.
  assert.equal(play((i) => `s${i}`, ['-', 'Space', 'ArrowRight', 'Space', 'ArrowRight', 'Space', 'ArrowRight', 'Space', 'ArrowRight', 'Space']).length, 0);
});

test('MobileCrash: crash, ANR and silent process exit', () => {
  const d = new MobileCrashDetector();
  const crash = d.inspect(ctx({ obs: obs(1, { alive: false, logs: [
    { t: 1, level: 'crash', source: 'replay', message: "*** Terminating app due to uncaught exception 'NSInvalidArgumentException', reason: 'nil'" },
    { t: 1, level: 'crash', source: 'ikernel', message: 'ikernel: process x (pid 1) exited on signal 6 (SIGABRT)' },
  ] }) }));
  assert.equal(crash.length, 1);
  assert.equal(crash[0].title, 'App crashed: NSInvalidArgumentException');
  const anr = new MobileCrashDetector().inspect(ctx({ obs: obs(1, { logs: [{ t: 1, level: 'anr', source: 'logcat', message: 'ActivityManager: ANR in com.x (com.x/.Main)' }] }) }));
  assert.equal(anr[0].subtype, 'anr');
  const exit = new MobileCrashDetector();
  exit.inspect(ctx({ obs: obs(0) }));
  const gone = exit.inspect(ctx({ prev: obs(0), obs: obs(1, { alive: false }) }));
  assert.equal(gone[0].subtype, 'unexpected-exit');
  assert.equal(new MobileCrashDetector().inspect(ctx({ obs: obs(1, { logs: [{ t: 1, level: 'crash', source: 'console', message: 'web' }] }) })).length, 0, 'web logs are not mobile crashes');
});

test('createDetectors returns the five detectors and supports filtering', () => {
  assert.deepEqual(createDetectors().map((d) => d.type), ['SoftlockFreeze', 'ConsoleError', 'DeadClick', 'LayoutOverflow', 'MobileCrash']);
  assert.deepEqual(createDetectors({ enabled: ['DeadClick'] }).map((d) => d.type), ['DeadClick']);
});
