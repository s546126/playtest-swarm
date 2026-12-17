import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AdbMobileSandbox, type AdbExec, type AdbOptions } from './adb-mobile.js';
import { Raster } from './raster.js';
import type {
  ActResult,
  Action,
  Box,
  FrameRecord,
  InteractiveElement,
  LogEntry,
  Observation,
  SandboxCapabilities,
  SandboxDriver,
  StartOptions,
  Viewport,
} from './types.js';
import { createRng, pad, sha1, type Rng } from './util.js';

/* ------------------------------------------------------------------------------------------
 * Mobile app model used by the Deterministic Replay Sandbox.
 * A model is a plain ES module exporting `default: MobileAppModel`. It describes screens as
 * view trees and reacts to taps / text / ticks on a virtual main thread.
 * ---------------------------------------------------------------------------------------- */

export type MobileNodeKind = 'button' | 'input' | 'label' | 'cell' | 'navbar' | 'banner' | 'spinner' | 'tabbar';

export interface MobileNode {
  id: string;
  kind: MobileNodeKind;
  text: string;
  box: Box;
  color?: string;
  textColor?: string;
  enabled?: boolean;
}

export interface MobileScreen {
  name: string;
  background?: string;
  nodes: MobileNode[];
}

export interface MobileAppContext {
  /** Virtual time (ms). */
  readonly now: number;
  log(level: 'info' | 'warn' | 'error', message: string): void;
  random(): number;
  /** Block the virtual main thread for `ms` (models a synchronous call on the UI thread). */
  blockMainThread(ms: number, reason: string): void;
}

export interface MobileAppModel<S = unknown> {
  bundleId: string;
  displayName: string;
  viewport: { width: number; height: number };
  init(ctx: MobileAppContext): S;
  render(state: S, ctx: MobileAppContext): MobileScreen;
  onTap(state: S, nodeId: string, ctx: MobileAppContext): S;
  onText?(state: S, nodeId: string, text: string, ctx: MobileAppContext): S;
  onTick?(state: S, dtMs: number, ctx: MobileAppContext): S;
  onBack?(state: S, ctx: MobileAppContext): S;
}

/** Throw from a model to emulate a native exception with a specific type. */
export class NativeException extends Error {
  constructor(readonly exceptionName: string, reason: string) {
    super(reason);
    this.name = exceptionName;
  }
}

export async function loadMobileAppModel(modulePath: string): Promise<MobileAppModel> {
  // Key the ESM cache on the file content so an edited model (e.g. after `playtestswarm fix`)
  // is re-imported instead of served from the module cache of this process.
  const abs = resolve(modulePath);
  const url = `${pathToFileURL(abs).href}?v=${sha1(readFileSync(abs)).slice(0, 12)}`;
  const mod = (await import(url)) as { default?: MobileAppModel };
  if (!mod.default || typeof mod.default.render !== 'function') throw new Error(`${modulePath} does not export a MobileAppModel as default`);
  return mod.default;
}

/** Watchdog threshold after which a blocked main thread with pending input is reported as ANR. */
export const MAIN_THREAD_WATCHDOG_MS = 5000;

/**
 * Deterministic Replay Sandbox — runs a MobileAppModel on a virtual clock and virtual main
 * thread, renders every screen with the built-in rasteriser and emits iOS/ikernel-style
 * crash and watchdog logs. Needs no KVM, no ARM phone and no browser.
 */
export class DeterministicReplaySandbox implements SandboxDriver {
  readonly kind = 'idroid-replay';
  readonly capabilities: SandboxCapabilities = {
    keyboard: false,
    pointer: true,
    touch: true,
    deterministicClock: true,
    domIntrospection: true,
    logcat: true,
  };
  private model?: MobileAppModel;
  private opts?: StartOptions;
  private viewport!: Viewport;
  private state: unknown;
  private t = 0;
  private stepNo = 0;
  private logs: LogEntry[] = [];
  private frames: FrameRecord[] = [];
  private alive = true;
  private pid = 4100;
  private rng!: Rng;
  private blockedUntil = 0;
  private blockedSince = -1;
  private blockReason = '';
  private pendingInputs = 0;
  private anrReported = false;
  private lastScreen?: MobileScreen;
  private mutations = 0;
  private lastDigest = '';

  constructor(private readonly preloaded?: MobileAppModel) {}

  private ctx(): MobileAppContext {
    const self = this;
    return {
      get now() {
        return self.t;
      },
      log: (level, message) => this.logs.push({ t: this.t, level, source: 'replay', message: `${this.model!.bundleId}[${this.pid}]: ${message}` }),
      random: () => this.rng.next(),
      blockMainThread: (ms, reason) => {
        if (this.blockedUntil <= this.t) {
          this.blockedSince = this.t;
          this.anrReported = false;
        }
        this.blockedUntil = Math.max(this.blockedUntil, this.t + ms);
        this.blockReason = reason;
      },
    };
  }

  async start(opts: StartOptions): Promise<void> {
    this.opts = opts;
    this.model = this.preloaded ?? (await loadMobileAppModel(opts.target));
    this.viewport = {
      width: this.model.viewport.width,
      height: this.model.viewport.height,
      label: opts.viewport.label ?? `ios-${this.model.viewport.width}x${this.model.viewport.height}`,
      isMobile: true,
      hasTouch: true,
    };
    this.boot();
  }

  private boot(): void {
    this.t = 0;
    this.stepNo = 0;
    this.logs = [];
    this.alive = true;
    this.blockedUntil = 0;
    this.blockedSince = -1;
    this.pendingInputs = 0;
    this.anrReported = false;
    this.mutations = 0;
    this.lastDigest = '';
    this.lastScreen = undefined;
    this.pid = 4100 + (this.opts!.seed % 500);
    this.rng = createRng(this.opts!.seed);
    this.logs.push({ t: 0, level: 'info', source: 'ikernel', message: `ikernel: spawn ${this.model!.bundleId} pid=${this.pid}` });
    this.state = this.model!.init(this.ctx());
  }

  async reset(): Promise<void> {
    this.frames = [];
    this.boot();
  }

  async setViewport(viewport: Viewport): Promise<void> {
    // iOS app runs at the model's native resolution; only the label is tracked.
    this.viewport = { ...this.viewport, label: viewport.label ?? this.viewport.label };
  }

  private get blocked(): boolean {
    return this.alive && this.blockedUntil > this.t;
  }

  private crash(err: unknown): void {
    const e = err as Error & { exceptionName?: string };
    const name = e.exceptionName ?? e.name ?? 'Error';
    this.alive = false;
    const bundle = this.model!.bundleId;
    this.logs.push({
      t: this.t,
      level: 'crash',
      source: 'replay',
      message: `*** Terminating app due to uncaught exception '${name}', reason: '${e.message}'`,
      stack: (e.stack ?? '').split('\n').slice(1, 8).join('\n'),
    });
    this.logs.push({ t: this.t, level: 'crash', source: 'ikernel', message: `ikernel: process ${bundle} (pid ${this.pid}) exited on signal 6 (SIGABRT)` });
  }

  private screen(): MobileScreen {
    if (!this.alive) {
      return {
        name: 'springboard',
        background: '#1c1c28',
        nodes: [
          { id: 'springboard.icon', kind: 'button', text: this.model!.displayName, box: { x: 40, y: 120, width: 140, height: 140 }, color: '#3a3a55' },
        ],
      };
    }
    if (this.blocked && this.lastScreen) return this.lastScreen; // frozen UI
    this.lastScreen = this.model!.render(this.state, this.ctx());
    return this.lastScreen;
  }

  private rasterise(s: MobileScreen): Buffer {
    const r = new Raster(this.viewport.width, this.viewport.height, s.background ?? '#f2f2f7');
    // status bar
    r.fillRect({ x: 0, y: 0, width: this.viewport.width, height: 44 }, '#000000');
    r.text(16, 16, '9:41', '#ffffff', 2);
    r.text(this.viewport.width - 70, 16, 'IOS', '#ffffff', 2);
    for (const n of s.nodes) {
      const base = n.color ?? (n.kind === 'button' ? '#0a84ff' : n.kind === 'input' ? '#ffffff' : n.kind === 'navbar' ? '#f9f9fb' : n.kind === 'banner' ? '#ff9f0a' : 'transparent');
      if (base !== 'transparent') r.fillRect(n.box, base);
      if (n.kind === 'input' || n.kind === 'cell') r.strokeRect(n.box, '#c7c7cc', 2);
      if (n.kind === 'spinner') r.strokeRect(n.box, '#8e8e93', 3);
      const fg = n.textColor ?? (n.kind === 'button' ? '#ffffff' : '#111111');
      if (n.text) r.textIn(n.box, n.text, n.enabled === false ? '#8e8e93' : fg, n.kind === 'navbar' ? 3 : 2);
    }
    return r.toPNG();
  }

  async observe(): Promise<Observation> {
    const s = this.screen();
    const png = this.rasterise(s);
    const step = this.stepNo++;
    let framePath: string | undefined;
    if (this.opts!.recordDir) {
      const dir = join(this.opts!.recordDir, this.opts!.sessionId);
      mkdirSync(dir, { recursive: true });
      framePath = join(dir, `frame-${pad(step)}.png`);
      writeFileSync(framePath, png);
      this.frames.push({ sessionId: this.opts!.sessionId, step, t: this.t, path: framePath, viewport: { ...this.viewport } });
    }
    const elements: InteractiveElement[] = s.nodes
      .filter((n) => n.kind === 'button' || n.kind === 'input' || n.kind === 'cell')
      .map((n) => ({
        id: n.id,
        selector: `accessibility-id=${n.id}`,
        role: n.kind === 'input' ? 'input' : n.kind === 'cell' ? 'cell' : 'button',
        text: n.text,
        box: n.box,
        visible: true,
        enabled: n.enabled !== false,
        inViewport: n.box.x >= 0 && n.box.y >= 0 && n.box.x + n.box.width <= this.viewport.width && n.box.y + n.box.height <= this.viewport.height,
        horizontallyClipped: n.box.x < 0 || n.box.x + n.box.width > this.viewport.width,
      }));
    const digest = sha1(JSON.stringify({ alive: this.alive, name: s.name, nodes: s.nodes.map((n) => [n.id, n.text, n.enabled]) }));
    if (digest !== this.lastDigest) this.mutations++;
    this.lastDigest = digest;
    const logs = this.logs;
    this.logs = [];
    return {
      sessionId: this.opts!.sessionId,
      step,
      t: this.t,
      url: `idroid-replay://${this.model!.bundleId}/${s.name}`,
      viewport: { ...this.viewport },
      frameHash: sha1(png),
      framePath,
      elements,
      logs,
      layout: {
        viewport: { ...this.viewport },
        scrollWidth: this.viewport.width,
        scrollHeight: this.viewport.height,
        horizontalOverflow: false,
        horizontallyScrollable: false,
        hudIds: [],
        overlaps: [],
      },
      stateDigest: digest,
      mutationCount: this.mutations,
      probe: { scene: s.name, idleScenes: ['springboard'] },
      alive: this.alive,
      focus: this.alive ? `${this.model!.bundleId}/${s.name}` : 'SpringBoard',
    };
  }

  private deliver(fn: () => unknown): ActResult {
    if (!this.alive) return { ok: false, error: 'app is not running' };
    if (this.blocked) {
      this.pendingInputs++;
      return { ok: true, error: 'input queued: main thread busy' };
    }
    try {
      this.state = fn();
      return { ok: true };
    } catch (e) {
      this.crash(e);
      return { ok: true, error: 'app crashed' };
    }
  }

  async act(action: Action): Promise<ActResult> {
    const m = this.model!;
    const hit = (x: number, y: number) => {
      const s = this.screen();
      return [...s.nodes].reverse().find((n) => (n.kind === 'button' || n.kind === 'input' || n.kind === 'cell') && x >= n.box.x && x < n.box.x + n.box.width && y >= n.box.y && y < n.box.y + n.box.height);
    };
    const tapNode = (id: string): ActResult => {
      const node = this.screen().nodes.find((n) => n.id === id);
      if (!node && !this.blocked) return { ok: false, error: `target ${id} not on screen` };
      const r = this.deliver(() => (node && node.enabled === false ? this.state : m.onTap(this.state, id, this.ctx())));
      return { ...r, targetBox: node?.box };
    };
    let res: ActResult = { ok: true };
    switch (action.kind) {
      case 'click':
        res = tapNode(action.target);
        await this.step(120);
        break;
      case 'burstClick':
        for (let i = 0; i < action.count; i++) {
          res = tapNode(action.target);
          await this.step(action.intervalMs);
        }
        break;
      case 'tapXY': {
        const n = hit(action.x, action.y);
        res = n ? tapNode(n.id) : this.blocked ? (this.pendingInputs++, { ok: true }) : { ok: true };
        await this.step(120);
        break;
      }
      case 'type': {
        const node = this.screen().nodes.find((n) => n.id === action.target);
        if (!node && !this.blocked) return { ok: false, error: `target ${action.target} not on screen` };
        res = this.deliver(() => (m.onText ? m.onText(this.state, action.target, action.text, this.ctx()) : this.state));
        await this.step(120);
        break;
      }
      case 'back':
        res = this.deliver(() => (m.onBack ? m.onBack(this.state, this.ctx()) : this.state));
        await this.step(120);
        break;
      case 'swipe':
      case 'scroll':
        if (this.blocked) this.pendingInputs++;
        await this.step(200);
        break;
      case 'wait':
        await this.step(action.ms);
        break;
      default:
        await this.step(50);
    }
    return res;
  }

  async step(ms: number): Promise<void> {
    if (ms <= 0) return;
    const m = this.model!;
    let remaining = ms;
    while (remaining > 0) {
      const dt = Math.min(remaining, 100);
      this.t += dt;
      remaining -= dt;
      if (!this.alive) continue;
      if (this.blocked) {
        if (!this.anrReported && this.pendingInputs > 0 && this.t - this.blockedSince >= MAIN_THREAD_WATCHDOG_MS) {
          this.anrReported = true;
          this.logs.push({
            t: this.t,
            level: 'anr',
            source: 'replay',
            message: `ANR: ${m.bundleId} main thread unresponsive for ${this.t - this.blockedSince}ms with ${this.pendingInputs} pending input event(s) (${this.blockReason})`,
          });
          this.logs.push({ t: this.t, level: 'anr', source: 'ikernel', message: `ikernel: watchdog: ${m.bundleId} (pid ${this.pid}) failed to respond, exception code 0x8badf00d` });
        }
        continue;
      }
      if (this.blockedSince >= 0) {
        this.blockedSince = -1;
        this.pendingInputs = 0;
      }
      if (m.onTick) {
        try {
          this.state = m.onTick(this.state, dt, this.ctx());
        } catch (e) {
          this.crash(e);
        }
      }
    }
  }

  exportRecording(): FrameRecord[] {
    return [...this.frames];
  }

  async close(): Promise<void> {
    /* nothing to release */
  }
}

/* ------------------------------------------------------------------------------------------
 * Device mode: iDroid running on a real Android host, reached over ADB.
 * ---------------------------------------------------------------------------------------- */

export interface IDroidDeviceOptions extends AdbOptions {
  /** Android package of the iDroid host app. */
  hostPackage?: string;
  /** Path (relative to the app data dir, read through `run-as`) of the ikernel log. */
  ikernelLog?: string;
}

/** Patterns that indicate an iOS process died or hung inside iDroid. */
export const IKERNEL_CRASH_PATTERNS: RegExp[] = [/exited on signal/i, /Terminating app due to uncaught exception/i, /EXC_(BAD_ACCESS|CRASH|BREAKPOINT)/, /SIGABRT|SIGSEGV|SIGBUS/];
export const IKERNEL_HANG_PATTERNS: RegExp[] = [/0x8badf00d/i, /watchdog/i];

export function parseIkernelLog(text: string, t: number): LogEntry[] {
  const out: LogEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (IKERNEL_CRASH_PATTERNS.some((r) => r.test(line))) out.push({ t, level: 'crash', source: 'ikernel', message: line.trim() });
    else if (IKERNEL_HANG_PATTERNS.some((r) => r.test(line))) out.push({ t, level: 'anr', source: 'ikernel', message: line.trim() });
  }
  return out;
}

class IDroidDeviceSandbox extends AdbMobileSandbox {
  override readonly kind = 'idroid-device';
  private logOffset = 0;
  constructor(private readonly idroid: IDroidDeviceOptions, exec?: AdbExec) {
    super({ uiDump: false, ...idroid }, exec);
  }
  override async start(opts: StartOptions): Promise<void> {
    await super.start({ ...opts, target: this.idroid.hostPackage ?? 'dev.idroid.panel' });
  }
  override async observe(): Promise<Observation> {
    const obs = await super.observe();
    const host = this.idroid.hostPackage ?? 'dev.idroid.panel';
    const logPath = this.idroid.ikernelLog ?? 'files/ikernel.log';
    const r = await this.exec(['shell', `run-as ${host} cat ${logPath}`]);
    if (r.code === 0) {
      const text = r.stdout.toString();
      const fresh = text.length >= this.logOffset ? text.slice(this.logOffset) : text;
      this.logOffset = text.length;
      obs.logs.push(...parseIkernelLog(fresh, obs.t));
    }
    obs.url = `idroid://${host}/${obs.focus ?? ''}`;
    return obs;
  }
}

export type IDroidBridgeOptions =
  | { mode: 'replay'; model?: MobileAppModel }
  | ({ mode: 'device' } & IDroidDeviceOptions);

/**
 * Bridge to iOS apps running inside iDroid (github.com/tiann/iDroid — iOS userland on
 * Android via the `ikernel` syscall layer).
 *
 * - `device` mode drives a real Android host over ADB (screencap / input / logcat) and tails
 *   iDroid's `ikernel.log` through `run-as` for crash / watchdog signatures.
 * - `replay` mode is the zero-hardware Deterministic Replay Sandbox.
 */
export class IDroidBridgeSandbox implements SandboxDriver {
  readonly kind: string;
  readonly capabilities: SandboxCapabilities;
  private readonly inner: SandboxDriver;

  constructor(options: IDroidBridgeOptions = { mode: 'replay' }, exec?: AdbExec) {
    this.inner = options.mode === 'replay' ? new DeterministicReplaySandbox(options.model) : new IDroidDeviceSandbox(options, exec);
    this.kind = `idroid-bridge:${options.mode}`;
    this.capabilities = this.inner.capabilities;
  }
  start(o: StartOptions) {
    return this.inner.start(o);
  }
  reset() {
    return this.inner.reset();
  }
  setViewport(v: Viewport) {
    return this.inner.setViewport(v);
  }
  observe() {
    return this.inner.observe();
  }
  act(a: Action) {
    return this.inner.act(a);
  }
  step(ms: number) {
    return this.inner.step(ms);
  }
  exportRecording() {
    return this.inner.exportRecording();
  }
  close() {
    return this.inner.close();
  }
}
