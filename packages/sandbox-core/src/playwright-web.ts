import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import type {
  ActResult,
  Action,
  Box,
  FrameRecord,
  InteractiveElement,
  LayoutMetrics,
  LogEntry,
  Observation,
  ProbeState,
  SandboxCapabilities,
  SandboxDriver,
  StartOptions,
  Viewport,
} from './types.js';
import { pad, sha1 } from './util.js';

/** Fixed wall-clock origin used for the fake clock: 2026-12-14T00:00:00Z. */
export const CLOCK_ORIGIN = Date.UTC(2026, 11, 14, 0, 0, 0);

export interface PlaywrightWebSandboxOptions {
  /** Share one browser between several sandboxes (one context each). */
  browser?: Browser;
  headless?: boolean;
  /** Virtual ms advanced after every pointer/keyboard action. */
  settleMs?: number;
}

/** Runs inside the page before any app script: seeded RNG + mutation counter. */
export function initScript(seed: number): void {
  let s = seed >>> 0;
  Math.random = function () {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const w = window as unknown as { __PTS__: { mutations: number } };
  w.__PTS__ = { mutations: 0 };
  new MutationObserver((list) => {
    w.__PTS__.mutations += list.length;
  }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
}

interface PageSnapshot {
  url: string;
  elements: InteractiveElement[];
  layout: Omit<LayoutMetrics, 'viewport' | 'overlaps'>;
  hudBoxes: { id: string; box: Box }[];
  text: string;
  values: string;
  mutations: number;
  probe?: ProbeState;
}

/** DOM introspection executed inside the page. Must be self-contained. */
export function snapshotScript(): PageSnapshot {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const doc = document.documentElement;
  const used = new Map<string, number>();
  const selectorOf = (el: Element): string => {
    if (el.id) return `#${CSS.escape(el.id)}`;
    const tid = el.getAttribute('data-testid');
    if (tid) return `[data-testid="${tid}"]`;
    const parts: string[] = [];
    let cur: Element | null = el;
    while (cur && cur !== document.body && parts.length < 5) {
      if (cur.id) {
        parts.unshift(`#${CSS.escape(cur.id)}`);
        break;
      }
      const parent: Element | null = cur.parentElement;
      const tag = cur.tagName.toLowerCase();
      if (!parent) {
        parts.unshift(tag);
        break;
      }
      const same = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
      parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(cur) + 1})` : tag);
      cur = parent;
    }
    return parts.join(' > ');
  };
  const roleOf = (el: Element): InteractiveElement['role'] => {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'canvas') return 'canvas';
    if (tag === 'a') return 'link';
    if (tag === 'select') return 'select';
    if (tag === 'input' && (type === 'checkbox' || type === 'radio')) return 'checkbox';
    if (tag === 'input' && (type === 'submit' || type === 'button')) return 'button';
    if (tag === 'input' || tag === 'textarea') return 'input';
    if (tag === 'button' || el.getAttribute('role') === 'button') return 'button';
    if (el.getAttribute('role') === 'tab') return 'tab';
    return 'other';
  };
  const visibleOf = (el: Element, r: DOMRect): boolean => {
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && parseFloat(cs.opacity) > 0.05;
  };
  const toBox = (r: DOMRect): Box => ({ x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) });
  const nodes = Array.from(
    document.querySelectorAll(
      'button, a[href], input, select, textarea, canvas, [role="button"], [role="tab"], [onclick], [data-action]',
    ),
  );
  const elements: InteractiveElement[] = [];
  for (const el of nodes) {
    const r = el.getBoundingClientRect();
    const visible = visibleOf(el, r);
    if (!visible) continue;
    let sel = selectorOf(el);
    const n = used.get(sel) ?? 0;
    used.set(sel, n + 1);
    const id = n === 0 ? sel : `${sel}@${n}`;
    const cx = r.x + r.width / 2;
    const cy = r.y + r.height / 2;
    const horizontallyClipped = r.right > vw + 1 || r.left < -1;
    const inViewport = r.left >= -1 && r.top >= -1 && r.right <= vw + 1 && r.bottom <= vh + 1;
    let occludedBy: string | undefined;
    let occluderBox: Box | undefined;
    if (cx >= 0 && cx < vw && cy >= 0 && cy < vh && roleOf(el) !== 'canvas') {
      // Hit-test 5 points (centre + inner corners); occluded when >= 3 land on a foreign element.
      const pts: [number, number][] = [
        [cx, cy],
        [r.left + r.width * 0.2, r.top + r.height * 0.25],
        [r.left + r.width * 0.8, r.top + r.height * 0.25],
        [r.left + r.width * 0.2, r.top + r.height * 0.75],
        [r.left + r.width * 0.8, r.top + r.height * 0.75],
      ];
      const hits = new Map<Element, number>();
      for (const [px, py] of pts) {
        if (px < 0 || px >= vw || py < 0 || py >= vh) continue;
        const top = document.elementFromPoint(px, py);
        if (!top || top === el || el.contains(top) || top.contains(el)) continue;
        const owner = top.closest('[data-hud]') ?? top.closest('[id]') ?? top;
        hits.set(owner, (hits.get(owner) ?? 0) + 1);
      }
      let best: Element | undefined;
      let bestN = 0;
      hits.forEach((n, k) => {
        if (n > bestN) {
          best = k;
          bestN = n;
        }
      });
      const total = Array.from(hits.values()).reduce((a, b) => a + b, 0);
      if (best && total >= 3) {
        occludedBy = selectorOf(best);
        occluderBox = toBox(best.getBoundingClientRect());
      }
    }
    const attrs: Record<string, string> = {};
    for (const a of ['type', 'name', 'placeholder', 'aria-label', 'data-testid', 'data-action', 'inputmode']) {
      const v = el.getAttribute(a);
      if (v) attrs[a] = v;
    }
    const disabled = (el as HTMLButtonElement).disabled === true || el.getAttribute('aria-disabled') === 'true';
    elements.push({
      id,
      selector: n === 0 ? sel : `${sel} >> nth=${n}`,
      role: roleOf(el),
      text: ((el as HTMLElement).innerText || (el as HTMLInputElement).value || el.getAttribute('aria-label') || '').trim().slice(0, 60),
      box: toBox(r),
      visible,
      enabled: !disabled,
      inViewport,
      horizontallyClipped,
      occludedBy,
      occluderBox,
      attrs,
    });
  }
  const hudBoxes: { id: string; box: Box }[] = [];
  for (const el of Array.from(document.querySelectorAll('[data-hud], [role="status"], [aria-live]'))) {
    const r = el.getBoundingClientRect();
    if (visibleOf(el, r)) hudBoxes.push({ id: selectorOf(el), box: toBox(r) });
  }
  const bodyCs = getComputedStyle(document.body);
  const htmlCs = getComputedStyle(doc);
  const clipped = ['hidden', 'clip'].includes(bodyCs.overflowX) || ['hidden', 'clip'].includes(htmlCs.overflowX);
  const scrollWidth = Math.max(doc.scrollWidth, document.body.scrollWidth);
  const values = Array.from(document.querySelectorAll('input, select, textarea'))
    .map((e) => `${(e as HTMLInputElement).value}|${(e as HTMLInputElement).checked ? 1 : 0}`)
    .join(';');
  const w = window as unknown as { __PTS__?: { mutations: number }; __PLAYTEST_PROBE__?: unknown };
  let probe: ProbeState | undefined;
  const p = w.__PLAYTEST_PROBE__;
  try {
    const v = typeof p === 'function' ? (p as () => unknown)() : p;
    if (v && typeof v === 'object') probe = JSON.parse(JSON.stringify(v));
  } catch {
    probe = undefined;
  }
  return {
    url: location.href,
    elements,
    layout: {
      scrollWidth,
      scrollHeight: Math.max(doc.scrollHeight, document.body.scrollHeight),
      horizontalOverflow: scrollWidth > vw + 1,
      horizontallyScrollable: scrollWidth > vw + 1 && !clipped,
      hudIds: hudBoxes.map((h) => h.id),
    },
    hudBoxes,
    text: (document.body.innerText || '').slice(0, 20000),
    values,
    mutations: w.__PTS__?.mutations ?? 0,
    probe,
  };
}

/** Browser sandbox for web apps and HTML5 games, driven by Playwright + Chromium. */
export class PlaywrightWebSandbox implements SandboxDriver {
  readonly kind = 'playwright-web';
  readonly capabilities: SandboxCapabilities = {
    keyboard: true,
    pointer: true,
    touch: true,
    deterministicClock: true,
    domIntrospection: true,
    logcat: false,
  };
  private browser?: Browser;
  private ownsBrowser = false;
  private context?: BrowserContext;
  private page?: Page;
  private opts?: StartOptions;
  private viewport!: Viewport;
  private logs: LogEntry[] = [];
  private frames: FrameRecord[] = [];
  private stepNo = 0;
  private t = 0;
  private alive = true;
  private readonly settleMs: number;

  constructor(private readonly options: PlaywrightWebSandboxOptions = {}) {
    this.settleMs = options.settleMs ?? 32;
  }

  get currentPage(): Page | undefined {
    return this.page;
  }

  async start(opts: StartOptions): Promise<void> {
    this.opts = opts;
    this.viewport = opts.viewport;
    if (!this.browser) {
      if (this.options.browser) this.browser = this.options.browser;
      else {
        this.browser = await chromium.launch({ headless: this.options.headless ?? true });
        this.ownsBrowser = true;
      }
    }
    await this.openPage();
  }

  private async openPage(): Promise<void> {
    const o = this.opts!;
    const vp = this.viewport;
    this.context = await this.browser!.newContext({
      viewport: { width: vp.width, height: vp.height },
      isMobile: vp.isMobile ?? false,
      hasTouch: vp.hasTouch ?? false,
      deviceScaleFactor: vp.deviceScaleFactor ?? 1,
      reducedMotion: 'reduce',
    });
    const page = await this.context.newPage();
    this.page = page;
    this.logs = [];
    this.t = 0;
    this.stepNo = 0;
    this.alive = true;
    // install() alone leaves the page clock following real time, so timers would depend on how
    // fast this machine is. Pause it: from here on only step() moves it.
    await page.clock.install({ time: CLOCK_ORIGIN - 3_600_000 });
    await page.clock.pauseAt(CLOCK_ORIGIN);
    await page.addInitScript(initScript, o.seed);
    page.on('console', (msg) => {
      const type = msg.type();
      if (type !== 'error' && type !== 'warning') return;
      const loc = msg.location();
      this.logs.push({
        t: this.t,
        level: type === 'error' ? 'error' : 'warn',
        source: 'console',
        message: msg.text(),
        location: loc.url ? `${loc.url}:${loc.lineNumber + 1}:${loc.columnNumber + 1}` : undefined,
      });
    });
    page.on('pageerror', (err) => {
      this.logs.push({ t: this.t, level: 'pageerror', source: 'pageerror', message: `${err.name}: ${err.message}`, stack: err.stack });
    });
    page.on('crash', () => {
      this.alive = false;
      this.logs.push({ t: this.t, level: 'crash', source: 'sandbox', message: 'page crashed' });
    });
    await page.goto(o.target, { waitUntil: 'load' });
    await page.clock.runFor(100);
    this.t += 100;
  }

  async reset(): Promise<void> {
    await this.context?.close().catch(() => undefined);
    this.frames = [];
    await this.openPage();
  }

  async setViewport(viewport: Viewport): Promise<void> {
    this.viewport = viewport;
    await this.page!.setViewportSize({ width: viewport.width, height: viewport.height });
    await this.step(50);
  }

  async observe(): Promise<Observation> {
    const page = this.page!;
    const snap = await page.evaluate(snapshotScript);
    const png = await page.screenshot({ type: 'png', animations: 'disabled', caret: 'initial' });
    const frameHash = sha1(png);
    const step = this.stepNo++;
    let framePath: string | undefined;
    if (this.opts!.recordDir) {
      const dir = join(this.opts!.recordDir, this.opts!.sessionId);
      mkdirSync(dir, { recursive: true });
      framePath = join(dir, `frame-${pad(step)}.png`);
      writeFileSync(framePath, png);
      this.frames.push({ sessionId: this.opts!.sessionId, step, t: this.t, path: framePath, viewport: { ...this.viewport } });
    }
    // Overlaps between HUD regions and interactive controls.
    const overlaps: LayoutMetrics['overlaps'] = [];
    for (const h of snap.hudBoxes) {
      for (const el of snap.elements) {
        if (el.role === 'canvas') continue;
        const w = Math.min(h.box.x + h.box.width, el.box.x + el.box.width) - Math.max(h.box.x, el.box.x);
        const hh = Math.min(h.box.y + h.box.height, el.box.y + el.box.height) - Math.max(h.box.y, el.box.y);
        if (w > 0 && hh > 0 && !el.id.startsWith(h.id)) overlaps.push({ a: h.id, b: el.id, area: w * hh, boxA: h.box, boxB: el.box });
      }
    }
    const logs = this.logs;
    this.logs = [];
    return {
      sessionId: this.opts!.sessionId,
      step,
      t: this.t,
      url: snap.url,
      viewport: { ...this.viewport },
      frameHash,
      framePath,
      elements: snap.elements,
      logs,
      layout: { ...snap.layout, viewport: { ...this.viewport }, overlaps },
      stateDigest: sha1(`${snap.url}\n${snap.text}\n${snap.values}\n${JSON.stringify(snap.probe ?? null)}`),
      mutationCount: snap.mutations,
      probe: snap.probe,
      alive: this.alive,
    };
  }

  private async resolveTarget(target: string): Promise<{ box: Box } | { error: string }> {
    const page = this.page!;
    const [sel, nth] = target.split('@');
    const loc = page.locator(sel).nth(nth ? Number(nth) : 0);
    if ((await loc.count()) === 0) return { error: `target ${target} not found` };
    // Scroll vertically only, like a thumb would. Horizontal clipping stays unreachable.
    await loc.evaluate((el) => {
      const r = el.getBoundingClientRect();
      if (r.top < 0 || r.bottom > window.innerHeight) window.scrollBy(0, r.top - window.innerHeight / 2 + r.height / 2);
    });
    const box = await loc.boundingBox();
    if (!box) return { error: `target ${target} has no box` };
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    if (cx < 0 || cx >= this.viewport.width || cy < 0 || cy >= this.viewport.height) {
      return { error: `target ${target} centre (${Math.round(cx)},${Math.round(cy)}) is outside the ${this.viewport.width}x${this.viewport.height} viewport` };
    }
    return { box: { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) } };
  }

  private async pointerAt(x: number, y: number): Promise<void> {
    const page = this.page!;
    if (this.viewport.hasTouch) await page.touchscreen.tap(x, y);
    else await page.mouse.click(x, y);
  }

  async act(action: Action): Promise<ActResult> {
    const page = this.page!;
    try {
      switch (action.kind) {
        case 'click':
        case 'burstClick': {
          const r = await this.resolveTarget(action.target);
          if ('error' in r) return { ok: false, error: r.error };
          const x = r.box.x + r.box.width / 2;
          const y = r.box.y + r.box.height / 2;
          const count = action.kind === 'burstClick' ? action.count : 1;
          for (let i = 0; i < count; i++) {
            await this.pointerAt(x, y);
            if (action.kind === 'burstClick' && i < count - 1) await this.step(action.intervalMs);
          }
          await this.step(this.settleMs);
          return { ok: true, point: { x, y }, targetBox: r.box };
        }
        case 'tapXY':
          await this.pointerAt(action.x, action.y);
          await this.step(this.settleMs);
          return { ok: true, point: { x: action.x, y: action.y } };
        case 'key':
          if (action.holdMs) {
            await page.keyboard.down(action.key);
            await this.step(action.holdMs);
            await page.keyboard.up(action.key);
          } else await page.keyboard.press(action.key);
          await this.step(this.settleMs);
          return { ok: true };
        case 'keyBurst':
          for (let i = 0; i < action.count; i++) {
            await page.keyboard.press(action.key);
            await this.step(action.intervalMs);
          }
          return { ok: true };
        case 'keyDown':
          await page.keyboard.down(action.key);
          return { ok: true };
        case 'keyUp':
          await page.keyboard.up(action.key);
          return { ok: true };
        case 'type': {
          const r = await this.resolveTarget(action.target);
          if ('error' in r) return { ok: false, error: r.error };
          await this.pointerAt(r.box.x + r.box.width / 2, r.box.y + r.box.height / 2);
          await page.keyboard.type(action.text);
          await this.step(this.settleMs);
          return { ok: true, targetBox: r.box };
        }
        case 'swipe': {
          await page.mouse.move(action.x1, action.y1);
          await page.mouse.down();
          await page.mouse.move(action.x2, action.y2, { steps: 6 });
          await page.mouse.up();
          await this.step(this.settleMs);
          return { ok: true };
        }
        case 'scroll':
          await page.mouse.wheel(action.dx, action.dy);
          await this.step(this.settleMs);
          return { ok: true };
        case 'back':
          await page.goBack().catch(() => undefined);
          await this.step(this.settleMs);
          return { ok: true };
        case 'wait':
          await this.step(action.ms);
          return { ok: true };
      }
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  async step(ms: number): Promise<void> {
    if (ms <= 0) return;
    const page = this.page!;
    const now = () => page.evaluate(() => Date.now());
    const target = (await now()) + ms;
    // An exception thrown by a timer/rAF callback aborts clock.runFor(). In a real browser it
    // would surface as an uncaught error and time would keep flowing, so record it as a
    // pageerror and resume the clock until the requested virtual time has elapsed.
    for (let guard = 0; guard < 100; guard++) {
      const remaining = target - (await now());
      if (remaining <= 0) break;
      try {
        await page.clock.runFor(remaining);
      } catch (e) {
        const raw = (e as Error).message.replace(/^clock\.runFor:\s*/, '');
        const lines = raw.split('\n');
        const stack = lines.filter((l) => !/ClockController|<anonymous>/.test(l)).join('\n');
        this.logs.push({ t: this.t + ms - remaining, level: 'pageerror', source: 'pageerror', message: lines[0], stack });
      }
    }
    this.t += ms;
  }

  exportRecording(): FrameRecord[] {
    return [...this.frames];
  }

  async close(): Promise<void> {
    await this.context?.close().catch(() => undefined);
    if (this.ownsBrowser) await this.browser?.close().catch(() => undefined);
  }
}
