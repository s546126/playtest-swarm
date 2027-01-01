import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import {
  AdbMobileSandbox,
  composeHighlightVideo,
  crc32,
  createRng,
  DESKTOP,
  escapeInputText,
  hashString,
  IDroidBridgeSandbox,
  intersectArea,
  MOBILE_PORTRAIT,
  parseDumpsysWindow,
  parseIkernelLog,
  parseLogcat,
  parseUiDump,
  PlaywrightWebSandbox,
  Raster,
  runProcess,
  serveStatic,
  type AdbExec,
} from '../src/index.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const MOCK_APP = join(REPO, 'examples/idroid-mock-app/app.mjs');

test('rng and hashing are deterministic', () => {
  const a = createRng(42);
  const b = createRng(42);
  const xs = Array.from({ length: 5 }, () => a.next());
  assert.deepEqual(xs, Array.from({ length: 5 }, () => b.next()));
  assert.ok(xs.every((x) => x >= 0 && x < 1));
  assert.equal(hashString('speedrunner'), hashString('speedrunner'));
  assert.notEqual(hashString('a'), hashString('b'));
  assert.equal(intersectArea({ x: 0, y: 0, width: 10, height: 10 }, { x: 5, y: 5, width: 10, height: 10 }), 25);
  assert.equal(intersectArea({ x: 0, y: 0, width: 10, height: 10 }, { x: 20, y: 0, width: 5, height: 5 }), 0);
});

test('raster encodes a valid PNG', () => {
  assert.equal(crc32(Buffer.from('IEND')), 0xae426082);
  const r = new Raster(40, 20, '#102030');
  r.fillRect({ x: 0, y: 0, width: 10, height: 10 }, '#ff0000');
  r.text(12, 2, 'OK', '#ffffff', 1);
  const png = r.toPNG();
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(png.readUInt32BE(16), 40);
  assert.equal(png.readUInt32BE(20), 20);
  const idatLen = png.readUInt32BE(33);
  const raw = inflateSync(png.subarray(41, 41 + idatLen));
  assert.equal(raw.length, (40 * 3 + 1) * 20);
  assert.deepEqual([...raw.subarray(1, 4)], [255, 0, 0]);
});

test('logcat / uiautomator / dumpsys parsers', () => {
  const logcat = [
    '12-14 10:00:00.000  1234  1234 I ActivityManager: Start proc',
    '12-14 10:00:01.000  1234  1234 E AndroidRuntime: FATAL EXCEPTION: main',
    '12-14 10:00:01.000  1234  1234 E AndroidRuntime: Process: com.example, PID: 1234',
    '12-14 10:00:01.000  1234  1234 E AndroidRuntime: java.lang.NullPointerException: boom',
    '12-14 10:00:02.000   500   520 E ActivityManager: ANR in com.example (com.example/.Main)',
  ].join('\n');
  const logs = parseLogcat(logcat, 99, 'com.example');
  const crash = logs.find((l) => l.level === 'crash');
  assert.ok(crash);
  assert.match(crash.stack ?? '', /NullPointerException/);
  assert.ok(logs.some((l) => l.level === 'anr'));
  assert.ok(logs.every((l) => l.t === 99 && l.source === 'logcat'));
  const xml = `<hierarchy><node class="android.widget.Button" resource-id="com.example:id/buy" text="Buy" clickable="true" enabled="true" bounds="[300,700][500,780]"/><node class="android.widget.TextView" text="x" clickable="false" bounds="[0,0][10,10]"/><node class="android.widget.EditText" resource-id="com.example:id/q" text="" clickable="true" bounds="[0,100][390,160]"/></hierarchy>`;
  const els = parseUiDump(xml, { width: 390, height: 844 });
  assert.equal(els.length, 2);
  assert.equal(els[0].id, 'com.example:id/buy');
  assert.equal(els[0].horizontallyClipped, true);
  assert.equal(els[1].role, 'input');
  assert.deepEqual(parseDumpsysWindow('Physical size: 1080x2400'), { width: 1080, height: 2400, focus: undefined });
  assert.equal(parseDumpsysWindow('  mCurrentFocus=Window{abc u0 com.example/com.example.Main}').focus, 'com.example/com.example.Main');
  assert.equal(escapeInputText("a b'c"), "a%sb\\'c");
});

/** Fake adb that records every invocation and answers like a device. */
function fakeAdb(state: { calls: string[]; alive: boolean; logcat: string; ikernel?: string }): AdbExec {
  const png = new Raster(8, 8, '#000000').toPNG();
  return async (args) => {
    const cmd = args.join(' ');
    state.calls.push(cmd);
    const ok = (s: string | Buffer) => ({ code: 0, stdout: Buffer.isBuffer(s) ? s : Buffer.from(s), stderr: '' });
    if (cmd === 'get-state') return ok('device\n');
    if (cmd === 'shell wm size') return ok('Physical size: 1080x2400\n');
    if (cmd === 'exec-out screencap -p') return ok(png);
    if (cmd.startsWith('logcat -d')) return ok(state.logcat);
    if (cmd.startsWith('exec-out uiautomator dump'))
      return ok('<hierarchy><node class="android.widget.Button" resource-id="app:id/go" text="Go" clickable="true" bounds="[100,200][300,260]"/></hierarchy>');
    if (cmd.startsWith('shell pidof')) return state.alive ? ok('4321\n') : { code: 1, stdout: Buffer.alloc(0), stderr: '' };
    if (cmd.startsWith('shell run-as')) return ok(state.ikernel ?? '');
    return ok('');
  };
}

test('AdbMobileSandbox drives a device through adb commands', async () => {
  const state = { calls: [] as string[], alive: true, logcat: '' };
  const sb = new AdbMobileSandbox({ settleMs: 0 }, fakeAdb(state));
  await sb.start({ target: 'com.example', viewport: MOBILE_PORTRAIT, sessionId: 'adb', seed: 1 });
  assert.ok(state.calls.includes('shell am force-stop com.example'));
  assert.ok(state.calls.some((c) => c.startsWith('shell monkey -p com.example')));
  const o1 = await sb.observe();
  assert.equal(o1.viewport.width, 1080);
  assert.equal(o1.elements[0].id, 'app:id/go');
  assert.equal(o1.alive, true);
  const r = await sb.act({ kind: 'click', target: 'app:id/go' });
  assert.deepEqual(r.point, { x: 200, y: 230 });
  assert.ok(state.calls.includes('shell input tap 200 230'));
  await sb.act({ kind: 'type', target: 'app:id/go', text: 'hi there' });
  assert.ok(state.calls.includes('shell input text "hi%sthere"'));
  await sb.act({ kind: 'swipe', x1: 1, y1: 2, x2: 3, y2: 4 });
  assert.ok(state.calls.includes('shell input swipe 1 2 3 4 250'));
  state.alive = false;
  state.logcat = '12-14 10:00:01.000  1  1 E AndroidRuntime: FATAL EXCEPTION: main';
  const o2 = await sb.observe();
  assert.equal(o2.alive, false);
  assert.equal(o2.logs[0].level, 'crash');
  assert.ok(state.calls.includes('shell dumpsys window windows | grep -E "mCurrentFocus"'));
});

test('IDroidBridgeSandbox device mode tails ikernel.log over run-as', async () => {
  const state = { calls: [] as string[], alive: true, logcat: '', ikernel: 'boot ok\nikernel: process com.demo (pid 77) exited on signal 11 (SIGSEGV)\n' };
  const sb = new IDroidBridgeSandbox({ mode: 'device', settleMs: 0 }, fakeAdb(state));
  await sb.start({ target: 'ignored', viewport: MOBILE_PORTRAIT, sessionId: 'dev', seed: 1 });
  assert.ok(state.calls.some((c) => c.startsWith('shell monkey -p dev.idroid.panel')));
  const o = await sb.observe();
  assert.ok(state.calls.includes('shell run-as dev.idroid.panel cat files/ikernel.log'));
  assert.equal(o.logs.filter((l) => l.source === 'ikernel' && l.level === 'crash').length, 1);
  const again = await sb.observe();
  assert.equal(again.logs.filter((l) => l.source === 'ikernel').length, 0, 'log offset advances');
  assert.equal(parseIkernelLog('watchdog: x failed, exception code 0x8badf00d', 1)[0].level, 'anr');
});

test('Deterministic Replay Sandbox: crash, freeze and ANR are reproducible', async () => {
  const run = async () => {
    const sb = new IDroidBridgeSandbox({ mode: 'replay' });
    await sb.start({ target: MOCK_APP, viewport: MOBILE_PORTRAIT, sessionId: 'r', seed: 3 });
    const first = await sb.observe();
    assert.equal(first.probe?.scene, 'onboarding');
    await sb.act({ kind: 'click', target: 'onb.continue' });
    await sb.act({ kind: 'click', target: 'home.sync' });
    await sb.act({ kind: 'click', target: 'home.sync' }); // re-entrant sync → main thread blocked
    const frozen = await sb.observe();
    await sb.act({ kind: 'click', target: 'home.settings' });
    const still = await sb.observe();
    assert.equal(still.frameHash, frozen.frameHash, 'UI is frozen');
    await sb.step(6000);
    const after = await sb.observe();
    assert.ok(after.logs.some((l) => l.level === 'anr' && /0x8badf00d/.test(l.message)));
    await sb.close();
    return after.frameHash;
  };
  assert.equal(await run(), await run(), 'replay is bit-for-bit deterministic');

  const sb = new IDroidBridgeSandbox({ mode: 'replay' });
  await sb.start({ target: MOCK_APP, viewport: MOBILE_PORTRAIT, sessionId: 'c', seed: 3 });
  await sb.act({ kind: 'click', target: 'onb.continue' });
  await sb.act({ kind: 'click', target: 'home.new' });
  await sb.act({ kind: 'click', target: 'compose.save' });
  const o = await sb.observe();
  assert.equal(o.alive, false);
  assert.ok(o.logs.some((l) => l.level === 'crash' && /NSInvalidArgumentException/.test(l.message)));
  assert.ok(o.logs.some((l) => l.source === 'ikernel' && /SIGABRT/.test(l.message)));
  assert.equal((await sb.act({ kind: 'click', target: 'home.new' })).ok, false);
});

test('PlaywrightWebSandbox: seeded RNG, fake clock, logs, layout metrics', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pts-web-'));
  writeFileSync(
    join(dir, 'index.html'),
    `<!doctype html><html><head><style>body{margin:0;overflow-x:hidden}#row{display:flex;white-space:nowrap}#wide{min-width:330px}
     #hud{position:fixed;bottom:0;left:0;right:0;height:60px;background:#000;z-index:9}#under{position:fixed;bottom:5px;left:10px;width:100px;height:40px}</style></head>
     <body><div id="row"><div id="wide">wide</div><button id="cta">Buy now</button></div>
     <button id="under">Jump</button><div id="hud" data-hud>HUD</div><p id="r"></p>
     <button id="boom" onclick="setTimeout(()=>{null.x},100)">Boom</button>
     <script>document.getElementById('r').textContent=String(Math.random());console.error('hello error');</script></body></html>`,
  );
  const srv = await serveStatic(dir);
  const vp = { width: 340, height: 600, label: 'narrow' };
  const a = new PlaywrightWebSandbox();
  const b = new PlaywrightWebSandbox();
  try {
    await a.start({ target: srv.url, viewport: vp, sessionId: 'a', seed: 9 });
    const o = await a.observe();
    await b.start({ target: srv.url, viewport: vp, sessionId: 'b', seed: 9 });
    const ob = await b.observe();
    assert.equal(o.stateDigest, ob.stateDigest, 'same seed → same Math.random output');
    assert.ok(o.logs.some((l) => l.level === 'error' && l.message === 'hello error'));
    const cta = o.elements.find((e) => e.id === '#cta')!;
    assert.equal(cta.horizontallyClipped, true);
    assert.equal(o.layout.horizontallyScrollable, false);
    assert.equal(o.elements.find((e) => e.id === '#under')!.occludedBy, '#hud');
    assert.deepEqual(o.layout.hudIds, ['#hud']);
    const miss = await a.act({ kind: 'click', target: '#cta' });
    assert.equal(miss.ok, false, 'off-screen CTA is unreachable');
    assert.match(miss.error ?? '', /outside the 340x600 viewport/);
    const now = () => a.currentPage!.evaluate(() => Date.now());
    const frozen = await now();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await now(), frozen, 'real time does not move the page clock');
    const before = (await a.observe()).t;
    assert.ok((await a.act({ kind: 'click', target: '#boom' })).ok);
    await a.step(200);
    const o2 = await a.observe();
    assert.ok(o2.logs.some((l) => l.level === 'pageerror' && /TypeError/.test(l.message)), 'timer exception captured');
    assert.equal(o2.t - before, 32 + 200, 'virtual time advanced exactly');
  } finally {
    await a.close();
    await b.close();
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('static server refuses path traversal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pts-srv-'));
  writeFileSync(join(dir, 'index.html'), 'ok');
  const srv = await serveStatic(dir);
  try {
    assert.equal(await (await fetch(srv.url)).text(), 'ok');
    const r = await fetch(srv.url + '..%2f..%2fetc%2fpasswd');
    assert.notEqual(r.status, 200);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('composeHighlightVideo produces an H.264 mp4', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pts-vid-'));
  try {
    const frames = [0, 1, 2].map((i) => {
      const p = join(dir, `f${i}.png`);
      writeFileSync(p, new Raster(390, 844, ['#111111', '#222222', '#333333'][i]).toPNG());
      return { path: p, highlights: i === 2 ? [{ x: 10, y: 10, width: 100, height: 50 }] : [] };
    });
    const out = join(dir, 'out.mp4');
    const r = await composeHighlightVideo([{ frames }], out, { fps: 4 });
    assert.equal(r.frames, 3 + 4);
    const probe = await runProcess('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'csv=p=0', out]);
    assert.equal(probe.stdout.toString().trim(), 'h264,1280,720');
    assert.ok(readFileSync(out).length > 1000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('viewport presets', () => {
  assert.equal(MOBILE_PORTRAIT.width, 390);
  assert.equal(MOBILE_PORTRAIT.height, 844);
  assert.equal(DESKTOP.width, 1280);
});
