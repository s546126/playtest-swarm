import type { Action } from '@playtest-swarm/sandbox-core';
import type { AggregatedFault, ReproResult, SessionRecord, SwarmResult } from '@playtest-swarm/swarm-engine';

export interface ReproOptions {
  /** Local directory that serves the web app (used when PTS_TARGET_URL is not set). */
  appDir?: string;
  /** Absolute path of the mobile app model module (replay targets). */
  appModule?: string;
  /** Virtual settle ms the web sandbox applies inside every pointer/keyboard action. */
  driverSettleMs?: number;
}

const q = (v: unknown) => JSON.stringify(v);
const indent = (s: string, n: number) => s.split('\n').map((l) => (l ? ' '.repeat(n) + l : l)).join('\n');

function testTitle(f: AggregatedFault): string {
  return `${f.id} [${f.type}/${f.subtype}] ${f.title}`.replace(/[`\\]/g, '');
}

/* ------------------------------------------------------------------------------------ web */

const WEB_RUNTIME = String.raw`
// ---- PlaytestSwarm replay runtime (mirrors PlaywrightWebSandbox; no PlaytestSwarm dependency) ----
const CLOCK_ORIGIN = Date.UTC(2026, 11, 14, 0, 0, 0);
const EXPECT_BUG = process.env.PTS_EXPECT_BUG === '1';

type Vp = { width: number; height: number; isMobile?: boolean; hasTouch?: boolean };
type Run = { page: Page; vp: Vp; errors: string[]; close: () => Promise<void> };

function initScript(seed: number): void {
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

let server: Server | undefined;
let baseUrl = process.env.PTS_TARGET_URL ?? '';

test.beforeAll(async () => {
  // Do not test baseUrl here: a worker that runs a second test from this file still holds the URL of the
  // server that afterAll closed.
  if (process.env.PTS_TARGET_URL) return;
  const root = resolve(APP_DIR);
  server = createServer((req, res) => {
    const rel = normalize(decodeURIComponent((req.url ?? '/').split('?')[0]) === '/' ? '/index.html' : decodeURIComponent((req.url ?? '/').split('?')[0])).replace(/^[/\\]+/, '');
    const file = join(root, rel);
    if (!file.startsWith(root) || !existsSync(file)) return void res.writeHead(404).end();
    const type = ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' } as Record<string, string>)[extname(file)] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': type }).end(readFileSync(file));
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/';
});
test.afterAll(async () => {
  await new Promise((r) => (server ? server.close(r) : r(undefined)));
});

async function open(browser: Browser, vp: Vp, seed: number): Promise<Run> {
  const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, isMobile: !!vp.isMobile, hasTouch: !!vp.hasTouch, deviceScaleFactor: 1, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.name + ': ' + e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  // Paused, so that only runFor() moves the page clock and real time never leaks in.
  await page.clock.install({ time: CLOCK_ORIGIN - 3_600_000 });
  await page.clock.pauseAt(CLOCK_ORIGIN);
  await page.addInitScript(initScript, seed);
  await page.goto(baseUrl, { waitUntil: 'load' });
  await page.clock.runFor(100);
  return { page, vp, errors, close: () => context.close() };
}

async function step(r: Run, ms: number): Promise<void> {
  if (ms <= 0) return;
  const now = () => r.page.evaluate(() => Date.now());
  const target = (await now()) + ms;
  for (let guard = 0; guard < 100; guard++) {
    const remaining = target - (await now());
    if (remaining <= 0) break;
    try {
      await r.page.clock.runFor(remaining);
    } catch (e) {
      r.errors.push((e as Error).message.replace(/^clock\.runFor:\s*/, '').split('\n')[0]);
    }
  }
}

function loc(r: Run, target: string) {
  const [sel, nth] = target.split('@');
  return r.page.locator(sel).nth(nth ? Number(nth) : 0);
}

/** Pointer at the centre of the target, scrolling vertically only (like a thumb). */
async function point(r: Run, target: string): Promise<{ x: number; y: number } | undefined> {
  const l = loc(r, target);
  await l.evaluate((el) => {
    const b = el.getBoundingClientRect();
    if (b.top < 0 || b.bottom > window.innerHeight) window.scrollBy(0, b.top - window.innerHeight / 2 + b.height / 2);
  });
  const b = await l.boundingBox();
  if (!b) return undefined;
  const x = b.x + b.width / 2;
  const y = b.y + b.height / 2;
  if (x < 0 || x >= r.vp.width || y < 0 || y >= r.vp.height) return undefined; // unreachable for a human
  return { x, y };
}

async function press(r: Run, x: number, y: number) {
  if (r.vp.hasTouch) await r.page.touchscreen.tap(x, y);
  else await r.page.mouse.click(x, y);
}

type A = { kind: string; [k: string]: any };
/** Returns false when a pointer action could not be delivered (target gone or out of reach). */
async function act(r: Run, a: A, settle: number): Promise<boolean> {
  let delivered = true;
  const k = r.page.keyboard;
  switch (a.kind) {
    case 'click':
    case 'burstClick': {
      const p = await point(r, a.target);
      if (!p) { delivered = false; break; }
      const n = a.kind === 'burstClick' ? a.count : 1;
      for (let i = 0; i < n; i++) {
        await press(r, p.x, p.y);
        if (a.kind === 'burstClick' && i < n - 1) await step(r, a.intervalMs);
      }
      await step(r, DRIVER_SETTLE);
      break;
    }
    case 'tapXY': await press(r, a.x, a.y); await step(r, DRIVER_SETTLE); break;
    case 'key':
      if (a.holdMs) { await k.down(a.key); await step(r, a.holdMs); await k.up(a.key); } else await k.press(a.key);
      await step(r, DRIVER_SETTLE);
      break;
    case 'keyBurst': for (let i = 0; i < a.count; i++) { await k.press(a.key); await step(r, a.intervalMs); } break;
    case 'keyDown': await k.down(a.key); break;
    case 'keyUp': await k.up(a.key); break;
    case 'type': { const p = await point(r, a.target); if (!p) { delivered = false; break; } await press(r, p.x, p.y); await k.type(a.text); await step(r, DRIVER_SETTLE); break; }
    case 'scroll': await r.page.mouse.wheel(a.dx, a.dy); await step(r, DRIVER_SETTLE); break;
    case 'swipe': await r.page.mouse.move(a.x1, a.y1); await r.page.mouse.down(); await r.page.mouse.move(a.x2, a.y2, { steps: 6 }); await r.page.mouse.up(); await step(r, DRIVER_SETTLE); break;
    case 'back': await r.page.goBack().catch(() => undefined); await step(r, DRIVER_SETTLE); break;
    case 'wait': await step(r, a.ms); return true;
  }
  await step(r, settle);
  return delivered;
}

async function snapshot(r: Run) {
  return r.page.evaluate(() => {
    const w = window as unknown as { __PTS__?: { mutations: number }; __PLAYTEST_PROBE__?: unknown };
    const p = w.__PLAYTEST_PROBE__;
    const probe = typeof p === 'function' ? (p as () => unknown)() : p;
    const values = Array.from(document.querySelectorAll('input,select,textarea')).map((e) => (e as HTMLInputElement).value).join(';');
    return { now: Date.now(), mutations: w.__PTS__?.mutations ?? 0, url: location.href, digest: JSON.stringify(probe ?? null) + '\n' + document.body.innerText + '\n' + values };
  });
}

/** Passes when the app behaves correctly; with PTS_EXPECT_BUG=1 it passes when the bug reproduces. */
function check(ok: boolean, expectation: string) {
  if (EXPECT_BUG) expect(ok, 'expected the bug to reproduce: ' + expectation).toBe(false);
  else expect(ok, expectation).toBe(true);
}
`;

function webAssertion(f: AggregatedFault, actions: Action[]): string {
  const ev = f.evidence as Record<string, any>;
  switch (f.type) {
    case 'ConsoleError': {
      const msg = String(ev.message ?? f.detail).split('\n')[0];
      return `await step(r, 250);\ncheck(!r.errors.some((e) => e.includes(${q(msg)})), ${q(`no uncaught "${msg}"`)});`;
    }
    case 'DeadClick':
      return `// The last action is the click on ${ev.selector}; compare the UI around it. A click that could not be\n// delivered (the flow moved elsewhere, e.g. because an earlier step now works) is not a dead click.\nif (!delivered) test.info().annotations.push({ type: 'note', description: ${q(`${ev.selector} was not reachable at the end of the sequence; nothing to judge`)} });\ncheck(!delivered || after.mutations > before.mutations || after.url !== before.url || after.digest !== before.digest, ${q(`clicking ${ev.selector} ("${ev.text}") must change the UI`)});`;
    case 'LayoutOverflow':
      if (f.subtype === 'offscreen-control') {
        return `const box = await loc(r, ${q(ev.selector)}).boundingBox();\ncheck(!!box && box.x >= 0 && box.x + box.width <= VIEWPORT.width, ${q(`${ev.selector} fits inside the ${f.viewport.width}px viewport`)});`;
      }
      if (f.subtype === 'hud-overlap' || f.subtype === 'occluded-control') {
        const sels = ((ev.controls as { selector: string }[]) ?? []).map((c) => c.selector);
        return `const covered = await r.page.evaluate((sels: string[]) => sels.filter((s) => {\n  const el = document.querySelector(s);\n  if (!el) return false;\n  const b = el.getBoundingClientRect();\n  const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);\n  return !!top && top !== el && !el.contains(top);\n}), ${q(sels)});\ncheck(covered.length === 0, ${q(`controls ${sels.join(', ')} are not covered by ${ev.occludedBy}`)} + ' (covered: ' + covered.join(', ') + ')');`;
      }
      return `const sw = await r.page.evaluate(() => document.documentElement.scrollWidth);\ncheck(sw <= VIEWPORT.width, 'document fits the viewport width');`;
    case 'SoftlockFreeze': {
      const window = Math.max(3000, Math.min(Number(ev.stallMs ?? 3000), 6000));
      return `// Inputs during the final ${window} ms of virtual time must change the game/app state.\nconst tEnd = timeline[timeline.length - 1].t;\nconst tail = timeline.filter((s) => s.t >= tEnd - ${window});\ncheck(new Set(tail.map((s) => s.digest)).size > 1, ${q(`state keeps responding to input (${f.title})`)});`;
    }
    default:
      return `check(true, 'no assertion for ${f.type}');`;
  }
}

function webTest(f: AggregatedFault, s: SessionRecord, r: ReproResult): string {
  const actions = r.actions;
  const needsTimeline = f.type === 'SoftlockFreeze';
  const isDead = f.type === 'DeadClick';
  const lines: string[] = [];
  lines.push(`test(${q(testTitle(f))}, async ({ browser }) => {`);
  lines.push(`  // Found by ${f.persona} in ${s.sessionId}; minimised ${r.originalLength} → ${actions.length} actions${r.verified ? ' (verified by clean replay)' : ''}.`);
  lines.push(`  const VIEWPORT: Vp = ${q({ width: s.viewport.width, height: s.viewport.height, isMobile: !!s.viewport.isMobile, hasTouch: !!s.viewport.hasTouch })};`);
  lines.push(`  const r = await open(browser, VIEWPORT, ${s.seed});`);
  lines.push(`  try {`);
  lines.push(`    const actions: A[] = ${q(actions.map(({ label: _l, ...a }) => a))};`);
  if (needsTimeline) lines.push(`    const timeline: { t: number; digest: string }[] = [];`);
  if (isDead) lines.push(`    let before = await snapshot(r);\n    let delivered = false;`);
  lines.push(`    for (const a of actions) {`);
  if (isDead) lines.push(`      before = await snapshot(r);`);
  lines.push(isDead ? `      delivered = await act(r, a, ${s.settleMs});` : `      await act(r, a, ${s.settleMs});`);
  if (needsTimeline) lines.push(`      const sn = await snapshot(r);\n      timeline.push({ t: sn.now, digest: sn.digest });`);
  lines.push(`    }`);
  if (isDead) lines.push(`    const after = await snapshot(r);`);
  lines.push(indent(webAssertion(f, actions), 4));
  lines.push(`  } finally {\n    await r.close();\n  }\n});`);
  return lines.join('\n');
}

export function buildWebReproSpec(result: SwarmResult, repros: ReproResult[], opts: ReproOptions): string {
  const head = `// repro.spec.ts — generated by PlaytestSwarm on ${result.startedAt}
// Target: ${result.entry}
//
// Each test replays the minimal action sequence that triggers one fault, on the same viewport,
// the same seeded Math.random and the same fake clock the swarm used.
//
//   npx playwright test -c playwright.repro.config.ts            # fails until the bugs are fixed
//   PTS_EXPECT_BUG=1 npx playwright test -c playwright.repro.config.ts   # passes while the bugs reproduce
//
// Env: PTS_TARGET_URL (use a running server), PTS_APP_DIR (directory to serve).
import { test, expect, type Browser, type Page } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const APP_DIR = process.env.PTS_APP_DIR ?? ${q(opts.appDir ?? '.')};
const DRIVER_SETTLE = ${opts.driverSettleMs ?? 32};
`;
  const tests = result.faults
    .map((f) => {
      const r = repros.find((x) => x.faultId === f.id);
      const s = result.sessions.find((x) => x.sessionId === f.sessionId);
      return r && s ? webTest(f, s, r) : `// ${f.id}: no repro available`;
    })
    .join('\n\n');
  return `${head}${WEB_RUNTIME}\n// ---- Faults ----\n\n${tests}\n`;
}

/* --------------------------------------------------------------------------------- mobile */

function mobileTest(f: AggregatedFault, s: SessionRecord, r: ReproResult): string {
  return `test(${q(testTitle(f))}, async () => {
  // Found by ${f.persona} in ${s.sessionId}; minimised ${r.originalLength} → ${r.actions.length} actions${r.verified ? ' (verified by clean replay)' : ''}.
  // Oracle: the same deterministic detectors the swarm used, matched on the fault signature.
  const SIGNATURE = ${q(f.signature)};
  const sb = new IDroidBridgeSandbox({ mode: 'replay' });
  await sb.start({ target: APP_MODULE, viewport: ${q(s.viewport)}, sessionId: ${q(`${s.sessionId}-repro`)}, seed: ${s.seed} });
  const detectors = createDetectors();
  const found: Fault[] = [];
  try {
    let prev = await sb.observe();
    found.push(...inspectAll(detectors, { sessionId: 'repro', persona: ${q(f.persona)}, obs: prev, actionIndex: -1 }));
    const actions: Action[] = ${q(r.actions.map(({ label: _l, ...a }) => a))};
    for (const [i, a] of actions.entries()) {
      const res = await sb.act(a);
      if (a.kind !== 'wait') await sb.step(${s.settleMs});
      const obs = await sb.observe();
      found.push(...inspectAll(detectors, { sessionId: 'repro', persona: ${q(f.persona)}, prev, obs, action: a, actResult: res, actionIndex: i }));
      prev = obs;
      if (!obs.alive) break;
    }
    const hit = found.find((x) => x.signature === SIGNATURE);
    check(!hit, ${q(`no ${f.type}/${f.subtype}: ${f.title}`)} + (hit ? ' — ' + hit.detail.split('\\n')[0] : ''));
  } finally {
    await sb.close();
  }
});`;
}

export function buildMobileReproSpec(result: SwarmResult, repros: ReproResult[], opts: ReproOptions): string {
  const head = `// repro.spec.ts — generated by PlaytestSwarm on ${result.startedAt}
// Target: ${result.entry} (IDroidBridgeSandbox, deterministic replay mode)
//
//   npx playwright test -c playwright.repro.config.ts                   # fails until the bugs are fixed
//   PTS_EXPECT_BUG=1 npx playwright test -c playwright.repro.config.ts  # passes while the bugs reproduce
import { test, expect } from '@playwright/test';
import { IDroidBridgeSandbox, type Action } from '@playtest-swarm/sandbox-core';
import { createDetectors, inspectAll, type Fault } from '@playtest-swarm/fault-detectors';

const APP_MODULE = process.env.PTS_APP_MODULE ?? ${q(opts.appModule ?? result.entry)};
const EXPECT_BUG = process.env.PTS_EXPECT_BUG === '1';

function check(ok: boolean, expectation: string) {
  if (EXPECT_BUG) expect(ok, 'expected the bug to reproduce: ' + expectation).toBe(false);
  else expect(ok, expectation).toBe(true);
}
`;
  const tests = result.faults
    .map((f) => {
      const r = repros.find((x) => x.faultId === f.id);
      const s = result.sessions.find((x) => x.sessionId === f.sessionId);
      return r && s ? mobileTest(f, s, r) : `// ${f.id}: no repro available`;
    })
    .join('\n\n');
  return `${head}\n${tests}\n`;
}

export function buildReproSpec(result: SwarmResult, repros: ReproResult[], opts: ReproOptions): string {
  return result.target.kind === 'web' ? buildWebReproSpec(result, repros, opts) : buildMobileReproSpec(result, repros, opts);
}
