import type { ActResult, Action, Box, InteractiveElement, LogEntry, Observation, Viewport } from '@playtest-swarm/sandbox-core';

/**
 * PlaytestSwarm fault detectors.
 *
 * Every detector is a pure, deterministic rule over sandbox observations — no model calls,
 * no sampling — so a fault is either provably present in the recorded evidence or not
 * reported at all.
 */

export type FaultType = 'SoftlockFreeze' | 'ConsoleError' | 'DeadClick' | 'LayoutOverflow' | 'MobileCrash';
export type Severity = 'critical' | 'major' | 'minor';

export const FAULT_TYPES: FaultType[] = ['SoftlockFreeze', 'ConsoleError', 'DeadClick', 'LayoutOverflow', 'MobileCrash'];

export interface Fault {
  type: FaultType;
  subtype: string;
  severity: Severity;
  title: string;
  detail: string;
  /** Stable signature used to de-duplicate the same bug found by different agents. */
  signature: string;
  sessionId: string;
  persona: string;
  viewport: Viewport;
  /** Observation step at which the fault became visible. */
  step: number;
  /** Virtual time of that observation. */
  t: number;
  /** Index (into the session action log) of the last action before detection; -1 if none. */
  actionIndex: number;
  /** Areas to highlight on the frame(s), in CSS / device pixels. */
  highlight: Box[];
  evidence: Record<string, unknown>;
}

export interface InspectContext {
  sessionId: string;
  persona: string;
  prev?: Observation;
  obs: Observation;
  action?: Action;
  actResult?: ActResult;
  actionIndex: number;
}

export interface Detector {
  readonly type: FaultType;
  inspect(ctx: InspectContext): Fault[];
}

const normalise = (s: string) =>
  s
    .replace(/\b0x[0-9a-f]+\b/gi, '0x#')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);

const vpBucket = (v: Viewport) => (v.width <= 480 ? 'phone' : v.width <= 900 ? 'tablet' : 'desktop');

function actionLabel(a?: Action): string {
  if (!a) return 'none';
  switch (a.kind) {
    case 'click':
    case 'burstClick':
    case 'type':
      return `${a.kind}:${a.target}`;
    case 'key':
    case 'keyBurst':
    case 'keyDown':
    case 'keyUp':
      return `${a.kind}:${a.key}`;
    default:
      return a.kind;
  }
}

/** Input class used to learn which inputs are effective (key name or tapped target). */
function inputClass(a: Action): string {
  switch (a.kind) {
    case 'click':
    case 'burstClick':
      return `tap:${a.target}`;
    case 'type':
      return `type:${a.target}`;
    case 'key':
    case 'keyBurst':
    case 'keyDown':
    case 'keyUp':
      return `key:${a.key}`;
    default:
      return a.kind;
  }
}

function base(ctx: InspectContext): Pick<Fault, 'sessionId' | 'persona' | 'viewport' | 'step' | 't' | 'actionIndex'> {
  return {
    sessionId: ctx.sessionId,
    persona: ctx.persona,
    viewport: ctx.obs.viewport,
    step: ctx.obs.step,
    t: ctx.obs.t,
    actionIndex: ctx.actionIndex,
  };
}

function clampToViewport(b: Box, v: Viewport): Box {
  const x = Math.max(0, Math.min(b.x, v.width - 12));
  const y = Math.max(0, Math.min(b.y, v.height - 12));
  const r = Math.min(v.width, Math.max(b.x + b.width, x + 12));
  const btm = Math.min(v.height, Math.max(b.y + b.height, y + 12));
  return { x, y, width: r - x, height: btm - y };
}

/* ----------------------------------------------------------------------------- ConsoleError */

export interface ConsoleErrorOptions {
  /** Console.error messages matching any of these are ignored (noise such as favicon 404s). */
  ignore?: RegExp[];
}

export class ConsoleErrorDetector implements Detector {
  readonly type = 'ConsoleError' as const;
  private readonly ignore: RegExp[];
  private readonly seen = new Map<string, number>();
  constructor(opts: ConsoleErrorOptions = {}) {
    this.ignore = opts.ignore ?? [/favicon\.ico/i, /Failed to load resource: the server responded with a status of 404/];
  }
  inspect(ctx: InspectContext): Fault[] {
    const out: Fault[] = [];
    for (const log of ctx.obs.logs) {
      const echoed = log.level === 'error' && log.source === 'console' && UNCAUGHT_RE.test(log.message);
      const isPageError = log.level === 'pageerror' || echoed;
      const isConsoleError = log.level === 'error' && log.source === 'console' && !echoed;
      const isRendererCrash = log.level === 'crash' && log.source === 'sandbox';
      if (!isPageError && !isConsoleError && !isRendererCrash) continue;
      if (isConsoleError && this.ignore.some((r) => r.test(log.message))) continue;
      const message = log.message.split('\n')[0].replace(/^Uncaught\s+/, '');
      const frame = firstStackFrame(log.stack) ?? log.location ?? '';
      // Uncaught exceptions are keyed by message only: the same error may surface both as a
      // pageerror and as a console echo with a different location format.
      const signature = isPageError ? `ConsoleError|uncaught|${normalise(message)}` : `ConsoleError|${normalise(message)}|${normalise(stripOrigin(frame))}`;
      const n = (this.seen.get(signature) ?? 0) + 1;
      this.seen.set(signature, n);
      if (n > 1) continue;
      out.push({
        ...base(ctx),
        type: 'ConsoleError',
        subtype: isPageError ? 'uncaught-exception' : isRendererCrash ? 'renderer-crash' : 'console-error',
        severity: isPageError || isRendererCrash ? 'critical' : 'major',
        title: isPageError ? `Uncaught ${message.split(':')[0]}` : isRendererCrash ? 'Renderer crashed' : 'console.error',
        detail: message,
        signature,
        highlight: ctx.actResult?.targetBox ? [ctx.actResult.targetBox] : [],
        evidence: { message, stack: log.stack, location: frame, trigger: actionLabel(ctx.action), logT: log.t },
      });
    }
    return out;
  }
}

const UNCAUGHT_RE = /^(Uncaught\s+)?(TypeError|ReferenceError|RangeError|SyntaxError|EvalError|URIError|Error):/;

function stripOrigin(s: string): string {
  return s.replace(/https?:\/\/[^/]+/g, '').replace(/file:\/\/\S*\//g, '');
}

export function firstStackFrame(stack?: string): string | undefined {
  if (!stack) return undefined;
  for (const line of stack.split('\n')) {
    const m = /at (?:.*?\()?((?:https?|file):\/\/[^)\s]+:\d+:\d+)\)?/.exec(line);
    if (m) return m[1];
  }
  return undefined;
}

/* -------------------------------------------------------------------------------- DeadClick */

export class DeadClickDetector implements Detector {
  readonly type = 'DeadClick' as const;
  private readonly seen = new Set<string>();
  inspect(ctx: InspectContext): Fault[] {
    const { prev, obs, action, actResult } = ctx;
    if (!prev || !action || action.kind !== 'click' || !actResult?.ok || actResult.error) return [];
    const el = prev.elements.find((e) => e.id === action.target);
    if (!el) return [];
    if (!['button', 'link', 'tab', 'cell'].includes(el.role)) return [];
    if (!el.enabled || el.occludedBy || el.horizontallyClipped) return [];
    if (!obs.alive) return [];
    const unchanged =
      obs.mutationCount === prev.mutationCount &&
      obs.url === prev.url &&
      obs.stateDigest === prev.stateDigest &&
      obs.logs.length === 0 &&
      JSON.stringify(obs.probe ?? null) === JSON.stringify(prev.probe ?? null);
    if (!unchanged) return [];
    const signature = `DeadClick|${el.selector}`;
    if (this.seen.has(signature)) return [];
    this.seen.add(signature);
    return [
      {
        ...base(ctx),
        type: 'DeadClick',
        subtype: 'no-response',
        severity: 'major',
        title: `Dead click on "${el.text || el.selector}"`,
        detail: `Clicking ${el.selector} (visible, enabled, unobstructed) produced no DOM mutation, no navigation, no state change and no log within ${obs.t - prev.t} ms.`,
        signature,
        highlight: [actResult.targetBox ?? el.box],
        evidence: {
          selector: el.selector,
          text: el.text,
          box: actResult.targetBox ?? el.box,
          mutationsBefore: prev.mutationCount,
          mutationsAfter: obs.mutationCount,
          stateDigest: obs.stateDigest,
          url: obs.url,
          settleMs: obs.t - prev.t,
        },
      },
    ];
  }
}

/* --------------------------------------------------------------------------- LayoutOverflow */

export class LayoutOverflowDetector implements Detector {
  readonly type = 'LayoutOverflow' as const;
  private readonly seen = new Set<string>();
  inspect(ctx: InspectContext): Fault[] {
    const { obs } = ctx;
    const out: Fault[] = [];
    const vp = obs.viewport;
    const bucket = vpBucket(vp);
    const emit = (f: Omit<Fault, keyof ReturnType<typeof base> | 'type'>) => {
      if (this.seen.has(f.signature)) return;
      this.seen.add(f.signature);
      out.push({ ...base(ctx), type: 'LayoutOverflow', ...f });
    };
    const interactive = obs.elements.filter((e: InteractiveElement) => e.visible && e.role !== 'canvas');
    for (const el of interactive) {
      if (el.horizontallyClipped && !obs.layout.horizontallyScrollable) {
        const visibleFrac = Math.max(0, Math.min(el.box.x + el.box.width, vp.width) - Math.max(el.box.x, 0)) / el.box.width;
        emit({
          subtype: 'offscreen-control',
          severity: visibleFrac < 0.5 ? 'critical' : 'major',
          title: `"${el.text || el.selector}" pushed outside the ${vp.width}px viewport`,
          detail: `${el.selector} spans x=${el.box.x}..${el.box.x + el.box.width} but the viewport is ${vp.width}px wide and horizontal scrolling is clipped; only ${Math.round(visibleFrac * 100)}% of the control is reachable.`,
          signature: `LayoutOverflow|offscreen|${el.selector}|${bucket}`,
          highlight: [clampToViewport(el.box, vp)],
          evidence: { selector: el.selector, box: el.box, viewport: vp, scrollWidth: obs.layout.scrollWidth, visibleFraction: visibleFrac },
        });
      }
    }
    const covered = new Map<string, InteractiveElement[]>();
    for (const el of interactive) {
      if (!el.occludedBy || el.box.y < 0 || el.box.y + el.box.height > vp.height) continue;
      covered.set(el.occludedBy, [...(covered.get(el.occludedBy) ?? []), el]);
    }
    for (const [occluder, els] of covered) {
      const isHud = obs.layout.hudIds.some((h) => occluder.startsWith(h) || h.startsWith(occluder));
      const names = els.map((e) => `"${e.text || e.selector}"`).join(', ');
      emit({
        subtype: isHud ? 'hud-overlap' : 'occluded-control',
        severity: 'major',
        title: `${els.length} control(s) covered by ${occluder}${isHud ? ' (HUD)' : ''}`,
        detail: `Hit-testing ${names} at ${vp.width}x${vp.height} lands on ${occluder}; taps on these controls are swallowed.`,
        signature: `LayoutOverflow|occluded|${occluder}|${bucket}`,
        highlight: [...els.map((e) => e.box), ...(els[0].occluderBox ? [els[0].occluderBox] : [])],
        evidence: { occludedBy: occluder, occluderBox: els[0].occluderBox, controls: els.map((e) => ({ selector: e.selector, text: e.text, box: e.box })), viewport: vp, hud: isHud },
      });
    }
    if (obs.layout.horizontalOverflow && obs.layout.horizontallyScrollable) {
      emit({
        subtype: 'horizontal-scroll',
        severity: 'minor',
        title: `Page is wider than the ${vp.width}px viewport`,
        detail: `document scrollWidth=${obs.layout.scrollWidth}px > viewport ${vp.width}px.`,
        signature: `LayoutOverflow|hscroll|${bucket}|${obs.url.replace(/[?#].*$/, '')}`,
        highlight: [{ x: vp.width - 16, y: 0, width: 16, height: vp.height }],
        evidence: { scrollWidth: obs.layout.scrollWidth, viewport: vp },
      });
    }
    return out;
  }
}

/* --------------------------------------------------------------------------- SoftlockFreeze */

export interface SoftlockOptions {
  /** Minimum virtual time the state must stay frozen. */
  minStallMs?: number;
  /** Minimum number of delivered (non-wait) inputs during the stall. */
  minInputs?: number;
  /** Minimum number of distinct inputs during the stall. */
  minDistinctInputs?: number;
}

export class SoftlockFreezeDetector implements Detector {
  readonly type = 'SoftlockFreeze' as const;
  private readonly minStallMs: number;
  private readonly minInputs: number;
  private readonly minDistinct: number;
  private stateSig = '';
  private frameSig = '';
  private stallStart?: Observation;
  private frameStallStart?: Observation;
  private inputs: string[] = [];
  private frameInputs: string[] = [];
  private reported = false;
  private frameReported = false;
  /** Inputs that changed the state at least once in this session. */
  private readonly proven = new Set<string>();
  private lastSig?: string;

  constructor(opts: SoftlockOptions = {}) {
    this.minStallMs = opts.minStallMs ?? 3000;
    this.minInputs = opts.minInputs ?? 4;
    this.minDistinct = opts.minDistinctInputs ?? 2;
  }

  /** UI-state digest; for web targets it already folds in the Playtest Probe. */
  private static signature(o: Observation): string {
    return o.stateDigest;
  }

  inspect(ctx: InspectContext): Fault[] {
    const { obs, action, actResult } = ctx;
    const idle = !obs.alive || (obs.probe?.scene !== undefined && (obs.probe.idleScenes ?? []).includes(obs.probe.scene));
    const out: Fault[] = [];
    const sig = SoftlockFreezeDetector.signature(obs);
    const label = action && action.kind !== 'wait' && actResult?.ok ? inputClass(action) : undefined;
    if (label && this.lastSig !== undefined && sig !== this.lastSig) this.proven.add(label);
    this.lastSig = sig;
    // Only inputs that are *expected* to have an effect count towards a stall: inputs proven
    // effective earlier in this session, or taps on visible, enabled, unobstructed controls.
    let input: string | undefined;
    if (label) {
      const el = action && 'target' in action ? ctx.prev?.elements.find((e) => e.id === action.target) : undefined;
      const liveControl = !!el && el.enabled && !el.occludedBy && !el.horizontallyClipped && ['button', 'link', 'tab', 'cell'].includes(el.role);
      if (this.proven.has(label) || liveControl) input = label;
    }

    // Semantic stall (probe / UI-state digest unchanged).
    const stateChanged = sig !== this.stateSig;
    if (idle || stateChanged || !this.stallStart) {
      this.stateSig = sig;
      this.stallStart = obs;
      this.inputs = [];
      this.reported = false;
    } else if (input) this.inputs.push(input);

    // Visual stall (identical frames).
    // A changing UI state means the app is responding, even if the pixels happen to match.
    if (idle || stateChanged || obs.frameHash !== this.frameSig || !this.frameStallStart) {
      this.frameSig = obs.frameHash;
      this.frameStallStart = obs;
      this.frameInputs = [];
      this.frameReported = false;
    } else if (input) this.frameInputs.push(input);

    const fire = (start: Observation, inputs: string[], kind: 'state' | 'frame'): Fault | undefined => {
      const dur = obs.t - start.t;
      const distinct = new Set(inputs);
      if (dur < this.minStallMs || inputs.length < this.minInputs || distinct.size < this.minDistinct) return undefined;
      const canvas = obs.elements.find((e) => e.role === 'canvas');
      const area = canvas ? clampToViewport(canvas.box, obs.viewport) : { x: 4, y: 4, width: obs.viewport.width - 8, height: obs.viewport.height - 8 };
      const scene = obs.probe?.scene ?? obs.focus ?? obs.url;
      return {
        ...base(ctx),
        type: 'SoftlockFreeze',
        subtype: kind === 'frame' ? 'ui-freeze' : 'softlock',
        severity: 'critical',
        title: kind === 'frame' ? `UI frozen in "${scene}" for ${Math.round(dur / 100) / 10}s` : `Softlock in "${scene}" — state stuck for ${Math.round(dur / 100) / 10}s`,
        detail:
          kind === 'frame'
            ? `${inputs.length} inputs (${distinct.size} distinct: ${[...distinct].slice(0, 6).join(', ')}) were delivered but not a single pixel changed between step ${start.step} and ${obs.step}.`
            : `${inputs.length} inputs (${distinct.size} distinct: ${[...distinct].slice(0, 6).join(', ')}) were delivered but the game/app state ${obs.probe ? `(probe ${JSON.stringify(obs.probe).slice(0, 160)})` : '(UI digest)'} did not change between step ${start.step} and ${obs.step}.`,
        signature: `SoftlockFreeze|${kind}|${normalise(String(scene))}|${obs.probe ? normalise(String(obs.probe.mode ?? '')) : ''}`,
        highlight: [area],
        evidence: { stallFromStep: start.step, stallToStep: obs.step, stallMs: dur, inputs, probe: obs.probe, frameHash: obs.frameHash },
      };
    };

    if (!this.reported && this.stallStart && !idle) {
      const f = fire(this.stallStart, this.inputs, obs.frameHash === this.stallStart.frameHash ? 'frame' : 'state');
      if (f) {
        this.reported = true;
        this.frameReported = true; // one stall → one fault
        out.push(f);
      }
    }
    if (!this.frameReported && this.frameStallStart && !idle) {
      const f = fire(this.frameStallStart, this.frameInputs, 'frame');
      if (f) {
        this.frameReported = true;
        this.reported = true;
        out.push(f);
      }
    }
    return out;
  }
}

/* ------------------------------------------------------------------------------ MobileCrash */

const MOBILE_SOURCES = new Set<LogEntry['source']>(['logcat', 'replay', 'ikernel']);

export class MobileCrashDetector implements Detector {
  readonly type = 'MobileCrash' as const;
  private wasAlive = true;
  inspect(ctx: InspectContext): Fault[] {
    const { obs, prev } = ctx;
    const out: Fault[] = [];
    const crashLogs = obs.logs.filter((l) => MOBILE_SOURCES.has(l.source) && (l.level === 'crash' || l.level === 'fatal'));
    const anrLogs = obs.logs.filter((l) => MOBILE_SOURCES.has(l.source) && l.level === 'anr');
    const hl = ctx.actResult?.targetBox ? [ctx.actResult.targetBox] : [{ x: 4, y: 4, width: obs.viewport.width - 8, height: obs.viewport.height - 8 }];
    if (crashLogs.length) {
      const primary = crashLogs.find((l) => /Terminating app|FATAL EXCEPTION|Fatal signal/.test(l.message)) ?? crashLogs[0];
      const exc = /exception '([^']+)'/.exec(primary.message)?.[1] ?? /([A-Za-z.]+(?:Exception|Error))/.exec(`${primary.message}\n${primary.stack ?? ''}`)?.[1] ?? 'crash';
      out.push({
        ...base(ctx),
        type: 'MobileCrash',
        subtype: 'crash',
        severity: 'critical',
        title: `App crashed: ${exc}`,
        detail: crashLogs.map((l) => l.message).join('\n'),
        signature: `MobileCrash|crash|${normalise(primary.message)}`,
        highlight: hl,
        evidence: { logs: crashLogs, trigger: actionLabel(ctx.action), focus: obs.focus, alive: obs.alive },
      });
    }
    if (anrLogs.length) {
      out.push({
        ...base(ctx),
        type: 'MobileCrash',
        subtype: 'anr',
        severity: 'critical',
        title: 'Application Not Responding (main-thread watchdog)',
        detail: anrLogs.map((l) => l.message).join('\n'),
        signature: `MobileCrash|anr|${normalise(anrLogs[0].message.replace(/\(.*$/, ''))}`,
        highlight: hl,
        evidence: { logs: anrLogs, trigger: actionLabel(ctx.action), focus: obs.focus },
      });
    }
    if (prev && this.wasAlive && !obs.alive && crashLogs.length === 0) {
      out.push({
        ...base(ctx),
        type: 'MobileCrash',
        subtype: 'unexpected-exit',
        severity: 'critical',
        title: 'App process exited unexpectedly',
        detail: `Process disappeared after ${actionLabel(ctx.action)} without a crash log.`,
        signature: `MobileCrash|exit|${normalise(prev.focus ?? prev.url)}`,
        highlight: hl,
        evidence: { trigger: actionLabel(ctx.action), lastFocus: prev.focus },
      });
    }
    this.wasAlive = obs.alive;
    return out;
  }
}

/* ---------------------------------------------------------------------------------- factory */

export interface DetectorSetOptions {
  enabled?: FaultType[];
  softlock?: SoftlockOptions;
  console?: ConsoleErrorOptions;
}

/** Create a fresh, per-session set of detectors. */
export function createDetectors(opts: DetectorSetOptions = {}): Detector[] {
  const all: Detector[] = [
    new SoftlockFreezeDetector(opts.softlock),
    new ConsoleErrorDetector(opts.console),
    new DeadClickDetector(),
    new LayoutOverflowDetector(),
    new MobileCrashDetector(),
  ];
  return opts.enabled ? all.filter((d) => opts.enabled!.includes(d.type)) : all;
}

export function inspectAll(detectors: Detector[], ctx: InspectContext): Fault[] {
  return detectors.flatMap((d) => d.inspect(ctx));
}
