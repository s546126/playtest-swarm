import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { SwarmEvent } from '@playtest-swarm/swarm-engine';

/**
 * LiveHub — the in-memory event log behind the Live Swarm Dashboard.
 *
 * Swarm events are rewritten so they never leak absolute paths to the browser: frame and
 * artifact files are registered under opaque ids and served only from that allow-list.
 */

export type PhaseStatus = 'running' | 'pass' | 'fail' | 'skip' | 'info';

/** Swarm event as seen by the browser (frame paths replaced by URLs). */
type StripFrame<E> = E extends unknown ? Omit<E, 'framePath'> & { frameUrl?: string } : never;
export type BrowserSwarmEvent = StripFrame<SwarmEvent>;

export type TelemetrySlot = 'fireworks' | 'nexus-auto';

export type PipelineEvent =
  | { type: 'reset'; reason: string }
  | { type: 'job-start'; job: string; kind: string; command: string }
  | { type: 'job-end'; job: string; ok: boolean; summary: string }
  | { type: 'phase'; job?: string; phase: string; status: PhaseStatus; detail?: string; data?: Record<string, unknown> }
  | { type: 'artifact'; job?: string; label: string; url: string }
  | {
      type: 'telemetry';
      slot: TelemetrySlot;
      /** `offline-heuristic` / `not-invoked` / `mock` / `command` mean: no model telemetry exists. */
      status: 'offline-heuristic' | 'model' | 'not-invoked' | 'running' | 'live' | 'mock' | 'command' | 'error';
      label: string;
      data?: Record<string, string | number | boolean>;
    }
  | { type: 'triggers'; targets: string[]; busy: boolean };

export type LiveEvent = BrowserSwarmEvent | PipelineEvent;

export interface LiveEnvelope {
  seq: number;
  /** Wall clock ms (server). */
  at: number;
  event: LiveEvent;
}

export type LiveListener = (env: LiveEnvelope) => void;

export class LiveHub {
  readonly history: LiveEnvelope[] = [];
  private seq = 0;
  private listeners = new Set<LiveListener>();
  private files = new Map<string, { path: string; type: string }>();
  private fileIds = new Map<string, string>();
  private nextFile = 0;

  constructor(private readonly maxHistory = 50_000) {}

  subscribe(fn: LiveListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  publish(event: LiveEvent): LiveEnvelope {
    const env: LiveEnvelope = { seq: ++this.seq, at: Date.now(), event };
    this.history.push(env);
    if (this.history.length > this.maxHistory) this.history.splice(0, this.history.length - this.maxHistory);
    for (const l of this.listeners) {
      try {
        l(env);
      } catch {
        /* a broken client must not break the swarm */
      }
    }
    return env;
  }

  /** Sink for runSwarm/runFlow `onEvent`. */
  readonly swarmSink = (e: SwarmEvent): void => {
    if ('framePath' in e) {
      const { framePath, ...rest } = e as SwarmEvent & { framePath?: string };
      const frameUrl = framePath ? this.registerFile(framePath, 'image/png', 'frames') : undefined;
      this.publish({ ...rest, ...(frameUrl ? { frameUrl } : {}) } as LiveEvent);
    } else this.publish(e as LiveEvent);
  };

  /** Allow-list a local file and return its URL path. */
  registerFile(path: string, type?: string, ns = 'files'): string {
    const abs = resolve(path);
    const known = this.fileIds.get(abs);
    if (known) return known;
    const id = `${(++this.nextFile).toString(36)}-${basename(abs).replace(/[^\w.-]/g, '_')}`;
    const url = `/${ns}/${id}`;
    this.files.set(url, { path: abs, type: type ?? contentType(abs) });
    this.fileIds.set(abs, url);
    return url;
  }

  /** Register a file and announce it as a downloadable artifact. */
  artifact(label: string, path: string, job?: string): void {
    if (!existsSync(path)) return;
    this.publish({ type: 'artifact', job, label, url: this.registerFile(path) });
  }

  lookupFile(url: string): { path: string; type: string } | undefined {
    return this.files.get(url);
  }

  since(seq: number): LiveEnvelope[] {
    return this.history.filter((e) => e.seq > seq);
  }

  /** Small aggregate for /api/state and tests. */
  stats() {
    let actions = 0;
    let faults = 0;
    const sessions = new Set<string>();
    for (const { event: e } of this.history) {
      if (e.type === 'action' && e.index >= 0) actions++;
      if (e.type === 'fault') faults++;
      if (e.type === 'session-start') sessions.add(`${e.runId}/${e.sessionId}`);
    }
    return { events: this.history.length, lastSeq: this.seq, sessions: sessions.size, actions, faultEvents: faults };
  }
}

export function contentType(p: string): string {
  const ext = p.slice(p.lastIndexOf('.')).toLowerCase();
  return (
    {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.html': 'text/html; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.md': 'text/markdown; charset=utf-8',
      '.ts': 'text/plain; charset=utf-8',
      '.diff': 'text/plain; charset=utf-8',
      '.patch': 'text/plain; charset=utf-8',
      '.txt': 'text/plain; charset=utf-8',
      '.log': 'text/plain; charset=utf-8',
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
    } as Record<string, string>
  )[ext] ?? 'application/octet-stream';
}
