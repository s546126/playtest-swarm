import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runProcess } from './ffmpeg.js';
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
import { pad, sha1, sleep } from './util.js';

export interface AdbOptions {
  /** Path to the adb binary (default: `adb` on PATH, or $ADB). */
  adbPath?: string;
  /** Device serial (default: $ANDROID_SERIAL or the single attached device). */
  serial?: string;
  /** Launch activity, e.g. `com.example/.MainActivity`. Falls back to `monkey -p <pkg> 1`. */
  activity?: string;
  /** Real ms to wait after each input (devices are not virtual-time). */
  settleMs?: number;
  /** Logcat tags to keep; empty = keep everything at W and above. */
  logcatFilter?: string[];
  /** Capture `uiautomator dump` hot zones on each observation (slow on some devices). */
  uiDump?: boolean;
}

export interface AdbExec {
  (args: string[], input?: Buffer): Promise<{ code: number; stdout: Buffer; stderr: string }>;
}

/** Parse `threadtime` logcat lines into normalised log entries. */
export function parseLogcat(text: string, t: number, pkg?: string): LogEntry[] {
  const out: LogEntry[] = [];
  const lines = text.split(/\r?\n/);
  const re = /^\d\d-\d\d\s+[\d:.]+\s+(\d+)\s+(\d+)\s+([VDIWEFA])\s+([^:]*?)\s*:\s?(.*)$/;
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (!m) continue;
    const [, , , pri, tag, msg] = m;
    let level: LogEntry['level'] = pri === 'E' ? 'error' : pri === 'W' ? 'warn' : pri === 'F' || pri === 'A' ? 'fatal' : 'info';
    if (tag === 'AndroidRuntime' && /FATAL EXCEPTION/.test(msg)) level = 'crash';
    if (tag === 'ActivityManager' && /^ANR in /.test(msg)) level = 'anr';
    if (tag === 'DEBUG' && /Fatal signal|\*\*\* \*\*\*/.test(msg)) level = 'crash';
    if (/Fatal signal \d+/.test(msg)) level = 'crash';
    if (level === 'info') continue;
    if (pkg && level === 'error' && !msg.includes(pkg) && tag !== 'AndroidRuntime') {
      // keep unrelated errors as warnings so they do not drown the app's own failures
      level = 'warn';
    }
    // Attach the stack trace that follows a FATAL EXCEPTION header.
    let stack: string | undefined;
    if (level === 'crash' && tag === 'AndroidRuntime') {
      const st: string[] = [];
      for (let j = i + 1; j < lines.length && j < i + 40; j++) {
        const n = re.exec(lines[j]);
        if (!n || n[4] !== 'AndroidRuntime') break;
        st.push(n[5]);
      }
      stack = st.join('\n');
    }
    out.push({ t, level, source: 'logcat', message: `${tag}: ${msg}`, stack });
  }
  return out;
}

/** Parse a `uiautomator dump` XML into interactive hot-zones. */
export function parseUiDump(xml: string, viewport: Viewport): InteractiveElement[] {
  const out: InteractiveElement[] = [];
  const nodeRe = /<node\b([^>]*?)\/?>/g;
  const attr = (s: string, k: string) => {
    const m = new RegExp(`\\b${k}="([^"]*)"`).exec(s);
    return m ? m[1] : '';
  };
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = nodeRe.exec(xml))) {
    const a = m[1];
    const clickable = attr(a, 'clickable') === 'true';
    const cls = attr(a, 'class');
    const isInput = /EditText/.test(cls);
    if (!clickable && !isInput) continue;
    const b = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(attr(a, 'bounds'));
    if (!b) continue;
    const box: Box = { x: +b[1], y: +b[2], width: +b[3] - +b[1], height: +b[4] - +b[2] };
    if (box.width <= 0 || box.height <= 0) continue;
    const rid = attr(a, 'resource-id');
    const text = attr(a, 'text') || attr(a, 'content-desc');
    const id = rid || `node-${idx}`;
    idx++;
    out.push({
      id: out.some((e) => e.id === id) ? `${id}@${idx}` : id,
      selector: rid ? `resource-id=${rid}` : `text=${text}`,
      role: isInput ? 'input' : 'button',
      text,
      box,
      visible: true,
      enabled: attr(a, 'enabled') !== 'false',
      inViewport: box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height,
      horizontallyClipped: box.x < 0 || box.x + box.width > viewport.width,
      attrs: { class: cls },
    });
  }
  return out;
}

/** Parse `wm size` / `dumpsys window` output for the display size and focused window. */
export function parseDumpsysWindow(text: string): { width?: number; height?: number; focus?: string } {
  const size = /(?:Override size|Physical size|cur=|init=)\s*:?\s*(\d+)x(\d+)/.exec(text);
  const focus = /mCurrentFocus=Window\{[^ ]+ [^ ]+ ([^}]+)\}/.exec(text);
  return {
    width: size ? Number(size[1]) : undefined,
    height: size ? Number(size[2]) : undefined,
    focus: focus ? focus[1].trim() : undefined,
  };
}

/** Escape text for `adb shell input text`. */
export function escapeInputText(s: string): string {
  return s.replace(/ /g, '%s').replace(/(["'`\\$&|;<>()*?!#~])/g, '\\$1');
}

const KEYCODES: Record<string, number> = {
  Enter: 66, Back: 4, Home: 3, Tab: 61, Backspace: 67, ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22, Space: 62, ' ': 62,
};

/**
 * Android sandbox backed by a real device / emulator / Redroid container over ADB.
 * Uses `screencap`, `input tap|swipe|text|keyevent`, `logcat`, `dumpsys window` and
 * (optionally) `uiautomator dump` — no instrumentation APK required.
 */
export class AdbMobileSandbox implements SandboxDriver {
  readonly kind: string = 'adb-mobile';
  readonly capabilities: SandboxCapabilities = {
    keyboard: true,
    pointer: true,
    touch: true,
    deterministicClock: false,
    domIntrospection: true,
    logcat: true,
  };
  protected opts?: StartOptions;
  protected viewport!: Viewport;
  protected frames: FrameRecord[] = [];
  protected stepNo = 0;
  protected t0 = 0;
  protected pkg = '';
  protected mutationCount = 0;
  protected lastDigest = '';
  protected lastElements: InteractiveElement[] = [];
  readonly exec: AdbExec;

  constructor(protected readonly adbOptions: AdbOptions = {}, exec?: AdbExec) {
    const adb = adbOptions.adbPath ?? process.env.ADB ?? 'adb';
    const serial = adbOptions.serial ?? process.env.ANDROID_SERIAL;
    this.exec = exec ?? ((args, input) => runProcess(adb, serial ? ['-s', serial, ...args] : args, { input, timeoutMs: 30000 }));
  }

  protected async shell(cmd: string): Promise<string> {
    const r = await this.exec(['shell', cmd]);
    if (r.code !== 0) throw new Error(`adb shell ${cmd} failed (${r.code}): ${r.stderr.trim()}`);
    return r.stdout.toString();
  }

  protected now(): number {
    return Date.now() - this.t0;
  }

  async start(opts: StartOptions): Promise<void> {
    this.opts = opts;
    this.pkg = opts.target;
    this.t0 = Date.now();
    const state = await this.exec(['get-state']);
    if (state.code !== 0 || !/device/.test(state.stdout.toString())) {
      throw new Error(`no ADB device available: ${state.stderr.trim() || state.stdout.toString().trim()}`);
    }
    const wm = parseDumpsysWindow(await this.shell('wm size'));
    this.viewport = {
      ...opts.viewport,
      width: wm.width ?? opts.viewport.width,
      height: wm.height ?? opts.viewport.height,
      isMobile: true,
      hasTouch: true,
    };
    await this.launch();
  }

  protected async launch(): Promise<void> {
    await this.exec(['logcat', '-c']);
    await this.shell(`am force-stop ${this.pkg}`);
    if (this.adbOptions.activity) await this.shell(`am start -W -n ${this.adbOptions.activity}`);
    else await this.shell(`monkey -p ${this.pkg} -c android.intent.category.LAUNCHER 1`);
    await sleep(this.adbOptions.settleMs ?? 800);
  }

  async reset(): Promise<void> {
    this.frames = [];
    this.stepNo = 0;
    this.t0 = Date.now();
    await this.shell(`pm clear ${this.pkg}`).catch(() => '');
    await this.launch();
  }

  async setViewport(viewport: Viewport): Promise<void> {
    await this.shell(`wm size ${viewport.width}x${viewport.height}`);
    this.viewport = { ...viewport, isMobile: true, hasTouch: true };
  }

  async observe(): Promise<Observation> {
    const shot = await this.exec(['exec-out', 'screencap', '-p']);
    const png = shot.stdout;
    const step = this.stepNo++;
    let framePath: string | undefined;
    if (this.opts!.recordDir && png.length > 0) {
      const dir = join(this.opts!.recordDir, this.opts!.sessionId);
      mkdirSync(dir, { recursive: true });
      framePath = join(dir, `frame-${pad(step)}.png`);
      writeFileSync(framePath, png);
      this.frames.push({ sessionId: this.opts!.sessionId, step, t: this.now(), path: framePath, viewport: { ...this.viewport } });
    }
    const t = this.now();
    const logcat = await this.exec(['logcat', '-d', '-v', 'threadtime', '*:W']);
    await this.exec(['logcat', '-c']);
    const logs = parseLogcat(logcat.stdout.toString(), t, this.pkg);
    const win = parseDumpsysWindow(await this.shell('dumpsys window windows | grep -E "mCurrentFocus"').catch(() => ''));
    let elements: InteractiveElement[] = [];
    let xml = '';
    if (this.adbOptions.uiDump !== false) {
      const dump = await this.exec(['exec-out', 'uiautomator', 'dump', '/dev/tty']);
      xml = dump.stdout.toString();
      elements = parseUiDump(xml, this.viewport);
      this.lastElements = elements;
    }
    const pid = (await this.shell(`pidof ${this.pkg}`).catch(() => '')).trim();
    const digest = sha1(`${win.focus}\n${xml.replace(/ bounds="[^"]*"/g, '')}`);
    if (digest !== this.lastDigest) this.mutationCount++;
    this.lastDigest = digest;
    return {
      sessionId: this.opts!.sessionId,
      step,
      t,
      url: `android://${this.pkg}/${win.focus ?? ''}`,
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
      mutationCount: this.mutationCount,
      alive: pid.length > 0,
      focus: win.focus,
    };
  }

  protected boxOf(target: string, elements?: InteractiveElement[]): Box | undefined {
    return elements?.find((e) => e.id === target)?.box;
  }

  async act(action: Action): Promise<ActResult> {
    const settle = this.adbOptions.settleMs ?? 400;
    const center = (b: Box) => ({ x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) });
    try {
      switch (action.kind) {
        case 'click':
        case 'burstClick':
        case 'type': {
          let box = this.boxOf(action.target, this.lastElements);
          if (!box) {
            const dump = await this.exec(['exec-out', 'uiautomator', 'dump', '/dev/tty']);
            this.lastElements = parseUiDump(dump.stdout.toString(), this.viewport);
            box = this.boxOf(action.target, this.lastElements);
          }
          if (!box) return { ok: false, error: `target ${action.target} not found in view hierarchy` };
          const p = center(box);
          const n = action.kind === 'burstClick' ? action.count : 1;
          for (let i = 0; i < n; i++) await this.shell(`input tap ${p.x} ${p.y}`);
          if (action.kind === 'type') await this.shell(`input text "${escapeInputText(action.text)}"`);
          await sleep(settle);
          return { ok: true, point: p, targetBox: box };
        }
        case 'tapXY':
          await this.shell(`input tap ${Math.round(action.x)} ${Math.round(action.y)}`);
          await sleep(settle);
          return { ok: true, point: { x: action.x, y: action.y } };
        case 'swipe':
          await this.shell(`input swipe ${action.x1} ${action.y1} ${action.x2} ${action.y2} ${action.durationMs ?? 250}`);
          await sleep(settle);
          return { ok: true };
        case 'scroll': {
          const cx = Math.round(this.viewport.width / 2);
          const cy = Math.round(this.viewport.height / 2);
          await this.shell(`input swipe ${cx} ${cy} ${cx - action.dx} ${cy - action.dy} 200`);
          await sleep(settle);
          return { ok: true };
        }
        case 'key':
        case 'keyDown':
        case 'keyBurst': {
          const code = KEYCODES[action.key] ?? action.key;
          const n = action.kind === 'keyBurst' ? action.count : 1;
          for (let i = 0; i < n; i++) await this.shell(`input keyevent ${code}`);
          await sleep(settle);
          return { ok: true };
        }
        case 'keyUp':
          return { ok: true };
        case 'back':
          await this.shell('input keyevent 4');
          await sleep(settle);
          return { ok: true };
        case 'wait':
          await this.step(action.ms);
          return { ok: true };
      }
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  /** Real devices cannot be paused; step() simply waits wall-clock time. */
  async step(ms: number): Promise<void> {
    await sleep(ms);
  }

  exportRecording(): FrameRecord[] {
    return [...this.frames];
  }

  async close(): Promise<void> {
    await this.shell(`am force-stop ${this.pkg}`).catch(() => '');
  }
}
