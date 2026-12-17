import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DASHBOARD_HTML } from './dashboard-html.js';
import type { LiveEnvelope, LiveHub } from './hub.js';

export interface TriggerRequest {
  target: string;
}

export interface LiveServerOptions {
  hub: LiveHub;
  /** 0 = ephemeral port. */
  port?: number;
  /** Bind address; loopback by default — the dashboard has no authentication. */
  host?: string;
  /** Targets the browser may start via POST /api/trigger. Omit to disable triggering. */
  triggerTargets?: string[];
  onTrigger?: (req: TriggerRequest) => Promise<void> | void;
  /** Heartbeat interval for SSE comments (keeps proxies from closing idle streams). */
  heartbeatMs?: number;
}

export interface LiveServer {
  url: string;
  port: number;
  server: Server;
  /** True while a triggered run is in progress. */
  readonly busy: boolean;
  close(): Promise<void>;
}

const sse = (env: LiveEnvelope) => `id: ${env.seq}\ndata: ${JSON.stringify(env)}\n\n`;

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, limit = 16 * 1024): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error('body too large');
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function startLiveServer(o: LiveServerOptions): Promise<LiveServer> {
  const hub = o.hub;
  const clients = new Set<ServerResponse>();
  let busy = false;
  const triggers = o.onTrigger ? (o.triggerTargets ?? []) : [];
  const announce = () => hub.publish({ type: 'triggers', targets: triggers, busy });

  const unsubscribe = hub.subscribe((env) => {
    const chunk = sse(env);
    for (const c of clients) c.write(chunk);
  });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;
      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(DASHBOARD_HTML);
        return;
      }
      if (req.method === 'GET' && path === '/healthz') return json(res, 200, { ok: true });
      if (req.method === 'GET' && path === '/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        const since = Number(req.headers['last-event-id'] ?? url.searchParams.get('since') ?? 0) || 0;
        res.write(`retry: 1000\n\n`);
        for (const env of hub.since(since)) res.write(sse(env));
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }
      if (req.method === 'GET' && path === '/api/state') {
        return json(res, 200, { ...hub.stats(), busy, triggers, clients: clients.size });
      }
      if (req.method === 'GET' && path === '/api/events') {
        const since = Number(url.searchParams.get('since') ?? 0) || 0;
        return json(res, 200, hub.since(since));
      }
      if (req.method === 'POST' && path === '/api/trigger') {
        if (!o.onTrigger) return json(res, 501, { error: 'triggering is not enabled for this dashboard' });
        let body: TriggerRequest;
        try {
          body = JSON.parse((await readBody(req)) || '{}') as TriggerRequest;
        } catch {
          return json(res, 400, { error: 'invalid JSON body' });
        }
        if (!triggers.includes(body.target)) return json(res, 400, { error: `unknown target; choose one of ${triggers.join(', ')}` });
        if (busy) return json(res, 409, { error: 'a run is already in progress' });
        busy = true;
        announce();
        json(res, 202, { accepted: true, target: body.target });
        Promise.resolve()
          .then(() => o.onTrigger!(body))
          .catch((e: unknown) => hub.publish({ type: 'phase', phase: 'trigger', status: 'fail', detail: (e as Error).message }))
          .finally(() => {
            busy = false;
            announce();
          });
        return;
      }
      if (req.method === 'GET' && (path.startsWith('/frames/') || path.startsWith('/files/'))) {
        const f = hub.lookupFile(path);
        if (!f || !existsSync(f.path)) return json(res, 404, { error: 'not found' });
        res.writeHead(200, { 'content-type': f.type, 'content-length': statSync(f.path).size, 'cache-control': 'max-age=3600' });
        createReadStream(f.path).pipe(res);
        return;
      }
      json(res, 404, { error: 'not found' });
    } catch (e) {
      if (!res.headersSent) json(res, 500, { error: (e as Error).message });
      else res.end();
    }
  });

  const heartbeat = setInterval(() => {
    for (const c of clients) c.write(': hb\n\n');
  }, o.heartbeatMs ?? 15_000);
  heartbeat.unref();

  await new Promise<void>((r, j) => {
    server.once('error', j);
    server.listen(o.port ?? 0, o.host ?? '127.0.0.1', () => r());
  });
  const addr = server.address() as AddressInfo;
  const host = addr.address.includes(':') ? `[${addr.address}]` : addr.address;
  announce();
  return {
    url: `http://${host}:${addr.port}/`,
    port: addr.port,
    server,
    get busy() {
      return busy;
    },
    close: async () => {
      clearInterval(heartbeat);
      unsubscribe();
      for (const c of clients) c.end();
      clients.clear();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
