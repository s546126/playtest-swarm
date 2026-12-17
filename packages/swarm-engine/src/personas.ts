import { DESKTOP, FUZZ_VIEWPORTS, type Action, type InteractiveElement, type Observation, type Rng, type SandboxCapabilities, type Viewport } from '@playtest-swarm/sandbox-core';

export type SwarmPersonaName = 'speedrunner' | 'chaos-gremlin' | 'clueless-newbie' | 'mobile-viewport-fuzzer';
/** `recorded-flow` is the scripted pseudo-persona used for deterministic flow replay. */
export type PersonaName = SwarmPersonaName | 'recorded-flow';
export const PERSONA_NAMES: SwarmPersonaName[] = ['speedrunner', 'chaos-gremlin', 'clueless-newbie', 'mobile-viewport-fuzzer'];

export interface PersonaMemory {
  held: Set<string>;
  clicks: Map<string, number>;
  typed: Set<string>;
  queue: Action[];
  lastSig?: string;
  sameCount: number;
  turn: number;
}

export function newMemory(): PersonaMemory {
  return { held: new Set(), clicks: new Map(), typed: new Set(), queue: [], sameCount: 0, turn: 0 };
}

export interface DecideContext {
  obs: Observation;
  rng: Rng;
  mem: PersonaMemory;
  caps: SandboxCapabilities;
}

export interface Persona {
  name: PersonaName;
  title: string;
  /** Natural-language style guide used as the system prompt in model mode. */
  style: string;
  /** Virtual ms to let the app settle after each action before observing. */
  settleMs: number;
  /** Viewports this persona plays in (one session per viewport). */
  viewports(native?: Viewport): Viewport[];
  /** Deterministic offline heuristic policy. */
  decide(ctx: DecideContext): Action;
}

/* ------------------------------------------------------------------------------- helpers */

const CTA = /place order|checkout|pay|buy|order|save|submit|continue|next|new|done|start|play/i;
const START = /start|play|again|begin|continue|retry/i;

export const clickable = (o: Observation): InteractiveElement[] =>
  o.elements.filter((e) => e.visible && e.enabled && ['button', 'link', 'tab', 'cell'].includes(e.role));
export const typeable = (o: Observation): InteractiveElement[] => o.elements.filter((e) => e.visible && e.enabled && e.role === 'input');
const isGame = (o: Observation) => o.elements.some((e) => e.role === 'canvas') && typeof o.probe?.scene === 'string';
const isPlaying = (o: Observation) => o.probe?.scene === 'playing';

function leastClicked(els: InteractiveElement[], mem: PersonaMemory, rng: Rng): InteractiveElement | undefined {
  if (els.length === 0) return undefined;
  let min = Infinity;
  for (const e of els) min = Math.min(min, mem.clicks.get(e.id) ?? 0);
  const pool = els.filter((e) => (mem.clicks.get(e.id) ?? 0) === min);
  return rng.pick(pool);
}

function click(mem: PersonaMemory, e: InteractiveElement, label?: string): Action {
  mem.clicks.set(e.id, (mem.clicks.get(e.id) ?? 0) + 1);
  return { kind: 'click', target: e.id, label: label ?? `tap "${e.text || e.id}"` };
}

/** Get back into play from title / pause / game-over screens. */
function resume(o: Observation, mem: PersonaMemory, rng: Rng): Action {
  mem.held.clear();
  const btns = clickable(o).filter((e) => !e.occludedBy && !e.horizontallyClipped);
  const start = btns.find((e) => START.test(e.text));
  if (start) return click(mem, start, `resume via "${start.text}"`);
  if (o.probe?.scene === 'paused') return { kind: 'key', key: 'p', label: 'unpause' };
  const any = leastClicked(btns, mem, rng);
  if (any && rng.chance(0.5)) return click(mem, any);
  return { kind: 'key', key: rng.pick(['Enter', 'p', 'Escape']), label: 'try to resume' };
}

function stateSig(o: Observation): string {
  return JSON.stringify(o.probe ?? o.stateDigest);
}

/** Track whether the observable state changed since the previous turn. */
function track(ctx: DecideContext): void {
  const sig = stateSig(ctx.obs);
  ctx.mem.sameCount = sig === ctx.mem.lastSig ? ctx.mem.sameCount + 1 : 0;
  ctx.mem.lastSig = sig;
  ctx.mem.turn++;
}

function fromQueue(mem: PersonaMemory): Action | undefined {
  return mem.queue.shift();
}

/* ------------------------------------------------------------------------- Speedrunner */

export const Speedrunner: Persona = {
  name: 'speedrunner',
  title: 'Speedrunner',
  style:
    'You are a speedrunner. You take the most direct route to the goal, hold the forward direction, chain jumps, skip optional content and deliberately hug walls, edges and boundaries looking for skips. You commit to primary call-to-action buttons immediately and never read instructions.',
  settleMs: 120,
  viewports: (native) => [native ?? DESKTOP],
  decide(ctx) {
    const { obs, mem, rng } = ctx;
    track(ctx);
    const queued = fromQueue(mem);
    if (queued) return queued;
    if (isGame(obs)) {
      if (!isPlaying(obs)) return resume(obs, mem, rng);
      if (!mem.held.has('ArrowRight')) {
        mem.held.add('ArrowRight');
        return { kind: 'keyDown', key: 'ArrowRight', label: 'hold forward' };
      }
      if (mem.sameCount >= 2) {
        // Not moving: probe the boundary like a runner looking for a clip.
        const probes: Action[] = [
          { kind: 'key', key: 'Space', label: 'jump against boundary' },
          { kind: 'key', key: 'ArrowLeft', holdMs: 200, label: 'back off' },
          { kind: 'key', key: 'ArrowUp', label: 'alt jump' },
          { kind: 'key', key: 'ArrowRight', holdMs: 300, label: 'push forward' },
        ];
        return probes[mem.sameCount % probes.length];
      }
      if (rng.chance(0.5)) return { kind: 'wait', ms: 300 + rng.int(9) * 100, label: 'run' };
      return { kind: 'key', key: 'Space', label: 'jump' };
    }
    // Apps: fill text fields minimally, then hit the primary CTA.
    const inputs = typeable(obs).filter((e) => !mem.typed.has(e.id) && /title|name|email|code/i.test(`${e.text} ${e.id} ${JSON.stringify(e.attrs ?? {})}`));
    if (inputs.length && rng.chance(0.3)) {
      const i = inputs[0];
      mem.typed.add(i.id);
      return { kind: 'type', target: i.id, text: 'x', label: `minimal input into ${i.id}` };
    }
    const btns = clickable(obs);
    const cta = btns.filter((e) => CTA.test(e.text));
    const pick = leastClicked(cta.length && rng.chance(0.75) ? cta : btns, mem, rng);
    if (pick) return click(mem, pick);
    return { kind: 'scroll', dx: 0, dy: 400, label: 'scroll to CTA' };
  },
};

/* ----------------------------------------------------------------------- Chaos Gremlin */

const GARBAGE = ['💥💥💥', "'; DROP TABLE carts;--", '-1', '9999999999', '<script>x</script>', '   ', 'ÆØÅ漢字', 'NaN'];

export const ChaosGremlin: Persona = {
  name: 'chaos-gremlin',
  title: 'Chaos Gremlin',
  style:
    'You are a chaos gremlin. You mash buttons at inhuman speed, double- and triple-tap everything, press keys in absurd orders, paste garbage into inputs and interrupt every animation. Your goal is to break the app with race conditions and unexpected sequences.',
  settleMs: 60,
  viewports: (native) => [native ?? DESKTOP],
  decide(ctx) {
    const { obs, mem, rng } = ctx;
    track(ctx);
    const queued = fromQueue(mem);
    if (queued) return queued;
    const btns = clickable(obs).filter((e) => !e.horizontallyClipped);
    // Even a gremlin pauses when nothing reacts any more ("is it frozen?").
    if (mem.sameCount >= 3 && rng.chance(0.5)) return { kind: 'wait', ms: 1500, label: 'stares at the frozen screen' };
    if (isGame(obs)) {
      if (!isPlaying(obs)) return resume(obs, mem, rng);
      const r = rng.next();
      if (r < 0.45) return { kind: 'keyBurst', key: 'Space', count: 5 + rng.int(4), intervalMs: 30 + rng.int(4) * 10, label: 'jump spam' };
      if (r < 0.65) return { kind: 'keyBurst', key: rng.pick(['ArrowLeft', 'ArrowRight']), count: 6, intervalMs: 25, label: 'direction jitter' };
      if (r < 0.8) return { kind: 'key', key: rng.pick(['ArrowRight', 'ArrowLeft']), holdMs: 200 + rng.int(6) * 100, label: 'dash' };
      if (r < 0.9) return { kind: 'key', key: rng.pick(['p', 'P', 'Escape', 'Tab', 'Enter']), label: 'random key' };
      const any = btns.length ? rng.pick(btns) : undefined;
      return any ? { kind: 'burstClick', target: any.id, count: 4, intervalMs: 30, label: `mash "${any.text}"` } : { kind: 'key', key: 'Space' };
    }
    const r = rng.next();
    const inputs = typeable(obs);
    if (r < 0.55 && btns.length) {
      const b = leastClicked(btns, mem, rng)!;
      mem.clicks.set(b.id, (mem.clicks.get(b.id) ?? 0) + 1);
      return { kind: 'burstClick', target: b.id, count: 3 + rng.int(4), intervalMs: 25 + rng.int(4) * 10, label: `mash "${b.text || b.id}"` };
    }
    if (r < 0.7 && inputs.length) {
      const i = rng.pick(inputs);
      return { kind: 'type', target: i.id, text: rng.pick(GARBAGE), label: 'paste garbage' };
    }
    if (r < 0.85 && btns.length) return click(mem, rng.pick(btns));
    if (r < 0.93) return { kind: 'tapXY', x: rng.int(obs.viewport.width), y: rng.int(obs.viewport.height), label: 'random tap' };
    return { kind: 'scroll', dx: 0, dy: rng.chance(0.5) ? 600 : -600, label: 'fling' };
  },
};

/* --------------------------------------------------------------------- Clueless Newbie */

const NEWBIE_TEXT = ['SAVE50', 'free shipping?', 'make it pop', 'hello', 'my notes', '10% off pls', 'idk'];

export const CluelessNewbie: Persona = {
  name: 'clueless-newbie',
  title: 'Clueless Newbie',
  style:
    'You are a first-time user who does not read instructions. You move slowly, miss hints, tap labels and empty space, type the wrong thing into fields (or forget to type at all), press the wrong keys and click buttons in reading order to see what they do.',
  settleMs: 400,
  viewports: (native) => [native ?? DESKTOP],
  decide(ctx) {
    const { obs, mem, rng } = ctx;
    track(ctx);
    const queued = fromQueue(mem);
    if (queued) return queued;
    if (rng.chance(mem.sameCount >= 2 ? 0.6 : 0.3)) return { kind: 'wait', ms: 600 + rng.int(14) * 100, label: 'reads the screen (slowly)' };
    if (isGame(obs)) {
      if (!isPlaying(obs)) {
        if (rng.chance(0.3)) return { kind: 'key', key: rng.pick(['Escape', 'a', 'Enter']), label: 'presses a random key' };
        return resume(obs, mem, rng);
      }
      const r = rng.next();
      if (r < 0.5) return { kind: 'key', key: 'ArrowRight', holdMs: 300 + rng.int(7) * 100, label: 'walks forward' };
      if (r < 0.65) return { kind: 'key', key: 'ArrowLeft', holdMs: 300, label: 'walks the wrong way' };
      if (r < 0.85) return { kind: 'key', key: 'Space', label: 'jumps (once)' };
      return { kind: 'key', key: rng.pick(['s', 'Shift', 'ArrowDown']), label: 'wrong key' };
    }
    const inputs = typeable(obs).filter((e) => !mem.typed.has(e.id));
    // Forgets to fill fields half of the time.
    if (inputs.length && rng.chance(0.5)) {
      const i = inputs[0];
      mem.typed.add(i.id);
      return { kind: 'type', target: i.id, text: rng.pick(NEWBIE_TEXT), label: `types into ${i.id}` };
    }
    if (rng.chance(0.12)) return { kind: 'tapXY', x: 20 + rng.int(obs.viewport.width - 40), y: 60 + rng.int(Math.max(1, obs.viewport.height - 120)), label: 'taps a label / empty space' };
    // Reading order: top-to-bottom, left-to-right, least-tried first.
    const btns = clickable(obs).sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
    let min = Infinity;
    for (const b of btns) min = Math.min(min, mem.clicks.get(b.id) ?? 0);
    const next = btns.find((b) => (mem.clicks.get(b.id) ?? 0) === min);
    if (next) return click(mem, next);
    return { kind: 'scroll', dx: 0, dy: 300, label: 'scrolls looking for help' };
  },
};

/* --------------------------------------------------------------- Mobile Viewport Fuzzer */

export const MobileViewportFuzzer: Persona = {
  name: 'mobile-viewport-fuzzer',
  title: 'Mobile Viewport Fuzzer',
  style:
    'You are a responsive-layout fuzzer. On a 390x844 portrait phone (and other sizes) you systematically tap every control, including ones near or past the screen edge, scroll, and check that HUDs, sticky bars and CTAs stay reachable.',
  settleMs: 200,
  viewports: (native) => (native ? [native] : FUZZ_VIEWPORTS),
  decide(ctx) {
    const { obs, mem, rng } = ctx;
    track(ctx);
    const queued = fromQueue(mem);
    if (queued) return queued;
    const all = clickable(obs);
    if (isGame(obs) && !isPlaying(obs)) {
      const start = all.find((e) => START.test(e.text) && !e.occludedBy);
      if (start) return click(mem, start);
    }
    // Systematic sweep: every control once (edge-most first), then random taps on controls.
    const unvisited = all.filter((e) => !mem.clicks.has(e.id)).sort((a, b) => b.box.x + b.box.width - (a.box.x + a.box.width));
    if (unvisited.length) return click(mem, unvisited[0], `sweep "${unvisited[0].text || unvisited[0].id}"`);
    const r = rng.next();
    if (r < 0.2) return { kind: 'scroll', dx: 0, dy: rng.chance(0.5) ? 500 : -500, label: 'scroll' };
    if (r < 0.6 && all.length) {
      const e = rng.pick(all);
      return { kind: 'tapXY', x: Math.round(e.box.x + e.box.width / 2), y: Math.round(e.box.y + e.box.height / 2), label: `thumb tap on "${e.text || e.id}"` };
    }
    const e = leastClicked(all, mem, rng);
    return e ? click(mem, e) : { kind: 'wait', ms: 300 };
  },
};

export const PERSONAS: Record<SwarmPersonaName, Persona> = {
  speedrunner: Speedrunner,
  'chaos-gremlin': ChaosGremlin,
  'clueless-newbie': CluelessNewbie,
  'mobile-viewport-fuzzer': MobileViewportFuzzer,
};
