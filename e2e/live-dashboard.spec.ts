import { test, expect, type Browser, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Drives `playtestswarm live` in a real browser: SSE updates while a swarm runs, filters,
 * per-fault replay, stream replay, and a browser-triggered fix loop (mock runner).
 * High-DPI screenshots go to $PTS_E2E_OUT (default playtest-out/e2e).
 */
const REPO = resolve(import.meta.dirname, '..');
const SHOTS = resolve(process.env.PTS_E2E_OUT ?? join(REPO, 'playtest-out/e2e'));
let cli: ChildProcess;
let url = '';
let out = '';
let page: Page;
let browserRef: Browser;
const HD = { viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 };

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ browser }) => {
  mkdirSync(SHOTS, { recursive: true });
  out = mkdtempSync(join(tmpdir(), 'pts-e2e-'));
  cli = spawn(process.execPath, [join(REPO, 'packages/cli/dist/src/main.js'), 'live', '--port', '0', '--out', out, '--offline-heuristic', '--no-video', '--runner', 'mock'], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
  url = await new Promise<string>((res, rej) => {
    let buf = '';
    const t = setTimeout(() => rej(new Error(`dashboard did not start: ${buf}`)), 30_000);
    cli.stdout!.on('data', (b: Buffer) => {
      buf += b.toString();
      const m = /Live Swarm Dashboard: (http:\/\/\S+)/.exec(buf);
      if (m) {
        clearTimeout(t);
        res(m[1]);
      }
    });
    cli.stderr!.on('data', (b: Buffer) => (buf += b.toString()));
  });
  browserRef = browser;
  page = await browser.newPage(HD);
});

test.afterAll(async () => {
  await page?.close();
  cli?.kill('SIGINT');
  await new Promise((r) => cli?.once('exit', r) ?? r(undefined));
  rmSync(out, { recursive: true, force: true });
});

const num = async (sel: string) => Number((await page.locator(sel).textContent())?.split(' ')[0] ?? 0);

test('dashboard loads, connects over SSE and shows honest telemetry slots', async () => {
  await page.goto(url);
  await expect(page.getByTestId('conn')).toContainText('live · SSE');
  await expect(page.getByTestId('run-status')).toContainText('idle');
  await expect(page.getByTestId('trigger-target').locator('option')).toHaveCount(6);
  await expect(page.locator('#tele-nx-s')).toHaveText('not-invoked');
  const state = await (await page.request.get(url + 'api/state')).json();
  expect(state.triggers).toContain('vibe-checkout');
  expect(state.clients).toBeGreaterThanOrEqual(1);
});

test('a browser-triggered swarm streams frames, actions, lanes and faults live', async () => {
  await page.getByTestId('trigger-target').selectOption('vibe-checkout');
  await page.getByTestId('trigger').click();
  await expect(page.getByTestId('run-status')).toContainText('running');
  await expect.poll(() => num('#m-actions'), { timeout: 60_000 }).toBeGreaterThan(5);
  const first = await num('#m-actions');
  await expect.poll(() => num('#m-actions'), { timeout: 60_000 }).toBeGreaterThan(first); // SSE keeps updating
  await expect.poll(() => page.getByTestId('feed').count()).toBeGreaterThanOrEqual(4);
  await expect(page.getByTestId('feed').first().locator('img')).toBeVisible();
  await page.screenshot({ path: join(SHOTS, '01-live-running.png') });

  await expect(page.getByTestId('run-status')).toContainText('done', { timeout: 180_000 });
  await expect.poll(() => page.getByTestId('fault-card').count()).toBeGreaterThanOrEqual(3);
  for (const t of ['DeadClick', 'ConsoleError', 'LayoutOverflow']) await expect(page.locator(`[data-testid=fault-card][data-type=${t}]`).first()).toBeVisible();
  await expect(page.getByTestId('fault-card').first().locator('.box').first()).toBeVisible(); // red highlight box
  await expect(page.getByTestId('mode')).toContainText('offline-heuristic');
  await expect(page.locator('#tele-fw-s')).toHaveText('offline-heuristic');
  await expect(page.locator('#tele-fw-l')).toContainText('no model calls');
  await expect(page.getByTestId('lane-fault').first()).toBeVisible();
  await expect(page.getByTestId('artifact').filter({ hasText: 'report.html' }).first()).toBeVisible();
  await page.screenshot({ path: join(SHOTS, '02-live-faults.png'), fullPage: true });
});

test('fault-type and persona filters', async () => {
  const dead = page.locator('[data-testid=fault-card][data-type=DeadClick]');
  await page.getByTestId('chip-DeadClick').click();
  await expect(dead.first()).toBeHidden();
  await expect(page.locator('[data-testid=fault-card][data-type=ConsoleError]').first()).toBeVisible();
  await page.getByTestId('chip-DeadClick').click();
  await expect(dead.first()).toBeVisible();

  const feeds = await page.getByTestId('feed').count();
  await page.getByTestId('pchip-mobile-viewport-fuzzer').click();
  await expect.poll(async () => page.locator('[data-testid=feed]:visible').count()).toBeLessThan(feeds);
  await page.getByTestId('pchip-mobile-viewport-fuzzer').click();
  await expect.poll(async () => page.locator('[data-testid=feed]:visible').count()).toBe(feeds);
});

test('per-fault replay walks the frames up to the red-boxed fault', async () => {
  const card = page.locator('[data-testid=fault-card][data-type=LayoutOverflow]').first();
  await card.getByTestId('fault-replay').click();
  await expect(page.getByTestId('viewer')).toBeVisible();
  await expect(page.getByTestId('viewer-caption')).toContainText('◆ LayoutOverflow', { timeout: 30_000 });
  await expect(page.locator('#v-shot .box').first()).toBeVisible();
  await page.screenshot({ path: join(SHOTS, '03-fault-replay.png') });
  await page.getByTestId('viewer-close').click();
  await expect(page.getByTestId('viewer')).toBeHidden();
});

test('stream replay rebuilds the run from the recorded SSE events', async () => {
  const faults = await num('#m-faults');
  await page.getByTestId('speed').selectOption('64');
  await page.getByTestId('replay').click();
  await expect(page.getByTestId('replay-banner')).toBeVisible();
  await expect(page.getByTestId('replay-banner')).toContainText('Replay finished', { timeout: 120_000 });
  expect(await num('#m-faults')).toBe(faults);
  await page.getByTestId('live-btn').click();
  await expect(page.getByTestId('replay-banner')).toBeHidden();
});

test('a browser-triggered fix loop goes red → green (mock runner, labelled as such)', async () => {
  await page.getByTestId('trigger-target').selectOption('fix:vibe-checkout');
  await page.getByTestId('trigger').click();
  await expect(page.locator('[data-testid=fix-step][data-phase="repro before fix"]')).toHaveAttribute('data-status', 'fail', { timeout: 120_000 });
  await expect(page.locator('[data-testid=fix-step][data-phase="fix #1 · mock"]')).toHaveAttribute('data-status', 'pass', { timeout: 120_000 });
  await expect(page.locator('#tele-nx-s')).toHaveText('mock');
  await expect(page.locator('#tele-nx-l')).toContainText('no Nexus Auto / model telemetry');
  await expect(page.locator('[data-testid=fix-step][data-phase="repro after fix #1"]')).toHaveAttribute('data-status', 'pass', { timeout: 120_000 });
  await expect(page.locator('[data-testid=fix-step][data-phase="swarm re-run #1"]')).toHaveAttribute('data-status', 'pass', { timeout: 180_000 });
  await expect(page.getByTestId('run-status')).toContainText('done ✓');
  await expect(page.getByTestId('m-faults')).toHaveText('0'); // the re-run after the fix is clean
  await expect(page.getByTestId('artifact').filter({ hasText: 'fix-report.html' })).toBeVisible();
  await page.screenshot({ path: join(SHOTS, '04-fix-loop-green.png'), fullPage: true });

  const href = await page.getByTestId('artifact').filter({ hasText: 'fix-report.html' }).getAttribute('href');
  const report = await browserRef.newPage(HD);
  await report.goto(new URL(href!, url).href);
  await expect(report.getByTestId('fix-status')).toContainText('FIXED');
  await report.screenshot({ path: join(SHOTS, '05-fix-report.png'), fullPage: true });
  await report.close();
});

test('trigger API validates input and refuses concurrent runs', async () => {
  const bad = await page.request.post(url + 'api/trigger', { data: { target: '../../etc' } });
  expect(bad.status()).toBe(400);
  const ok = await page.request.post(url + 'api/trigger', { data: { target: 'idroid-mock-app' } });
  expect(ok.status()).toBe(202);
  const busy = await page.request.post(url + 'api/trigger', { data: { target: 'idroid-mock-app' } });
  expect(busy.status()).toBe(409);
  await expect(page.getByTestId('run-status')).toContainText('done', { timeout: 120_000 });
  expect((await page.request.get(url + 'frames/nope.png')).status()).toBe(404);
  expect((await page.request.get(url + 'files/..%2F..%2Fetc%2Fpasswd')).status()).toBe(404);
});
