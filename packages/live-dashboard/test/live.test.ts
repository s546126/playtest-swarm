import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LiveHub, startLiveServer, type LiveEnvelope } from '../src/index.js';

/** Minimal SSE reader over fetch. */
async function readSse(url: string, want: number, headers: Record<string, string> = {}): Promise<LiveEnvelope[]> {
  const ctrl = new AbortController();
  const res = await fetch(url, { signal: ctrl.signal, headers });
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const out: LiveEnvelope[] = [];
  const dec = new TextDecoder();
  let buf = '';
  const reader = res.body!.getReader();
  while (out.length < want) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const data = chunk.split('\n').find((l) => l.startsWith('data: '));
      if (data) out.push(JSON.parse(data.slice(6)) as LiveEnvelope);
    }
  }
  ctrl.abort();
  return out;
}

test('LiveHub rewrites frame paths to allow-listed URLs and never leaks absolute paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pts-hub-'));
  try {
    const frame = join(dir, 'frame-0001.png');
    writeFileSync(frame, 'png');
    const hub = new LiveHub();
    hub.swarmSink({ type: 'action', runId: 'r', sessionId: 's', persona: 'speedrunner', index: 0, step: 1, t: 10, tBefore: 0, action: { kind: 'key', key: 'ArrowRight' }, ok: true, source: 'heuristic', framePath: frame, viewport: { width: 10, height: 10 } });
    const env = hub.history[0];
    assert.ok(!JSON.stringify(env).includes(dir), 'absolute path must not be published');
    const url = (env.event as { frameUrl: string }).frameUrl;
    assert.match(url, /^\/frames\/1-frame-0001\.png$/);
    assert.equal(hub.lookupFile(url)?.path, frame);
    assert.equal(hub.registerFile(frame), url, 'same file → same id');
    assert.equal(hub.lookupFile('/frames/../../etc/passwd'), undefined);
    assert.deepEqual(hub.stats(), { events: 1, lastSeq: 1, sessions: 0, actions: 1, faultEvents: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('server: dashboard HTML, SSE history + live push, Last-Event-ID resume, files, trigger validation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pts-live-'));
  const hub = new LiveHub();
  let resolveRun: () => void = () => undefined;
  const triggered: string[] = [];
  const srv = await startLiveServer({
    hub,
    port: 0,
    triggerTargets: ['vibe-checkout'],
    onTrigger: (r) => {
      triggered.push(r.target);
      return new Promise<void>((res) => (resolveRun = res));
    },
  });
  try {
    assert.match(srv.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const html = await (await fetch(srv.url)).text();
    assert.match(html, /Live Swarm Dashboard/);
    assert.match(html, /new EventSource\('\/events'\)/);

    hub.publish({ type: 'phase', phase: 'swarm', status: 'running' });
    const pending = readSse(srv.url + 'events', 3);
    setTimeout(() => hub.publish({ type: 'phase', phase: 'swarm', status: 'pass' }), 50);
    const got = await pending;
    assert.deepEqual(got.map((e) => e.event.type), ['triggers', 'phase', 'phase']);
    assert.equal((got[2].event as { status: string }).status, 'pass', 'live event pushed after connect');
    const resumed = await readSse(srv.url + 'events', 1, { 'last-event-id': String(got[1].seq) });
    assert.equal(resumed[0].seq, got[2].seq, 'resume skips already-seen events');

    const file = join(dir, 'report.html');
    writeFileSync(file, '<h1>r</h1>');
    hub.artifact('report.html', file, 'job');
    const art = hub.history.at(-1)!.event as { url: string };
    const r = await fetch(srv.url.replace(/\/$/, '') + art.url);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal((await fetch(srv.url + 'files/x')).status, 404);

    const post = (body: unknown) => fetch(srv.url + 'api/trigger', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    assert.equal((await post({ target: 'nope' })).status, 400);
    assert.equal((await post({ target: 'vibe-checkout' })).status, 202);
    assert.equal((await post({ target: 'vibe-checkout' })).status, 409, 'one run at a time');
    assert.equal(srv.busy, true);
    resolveRun();
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(srv.busy, false);
    assert.deepEqual(triggered, ['vibe-checkout']);
    const state = (await (await fetch(srv.url + 'api/state')).json()) as { busy: boolean; triggers: string[] };
    assert.deepEqual(state.triggers, ['vibe-checkout']);
    const events = (await (await fetch(srv.url + 'api/events?since=0')).json()) as LiveEnvelope[];
    assert.ok(events.length >= 5);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('server without onTrigger refuses triggers (501)', async () => {
  const srv = await startLiveServer({ hub: new LiveHub(), port: 0 });
  try {
    assert.equal((await fetch(srv.url + 'api/trigger', { method: 'POST', body: '{}' })).status, 501);
  } finally {
    await srv.close();
  }
});
