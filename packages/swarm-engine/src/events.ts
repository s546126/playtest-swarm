import type { Action, Box, Viewport } from '@playtest-swarm/sandbox-core';
import type { FaultType, Severity } from '@playtest-swarm/fault-detectors';

/**
 * Live event stream emitted by the swarm while it runs (consumed by the Live Swarm Dashboard
 * and the `fix` loop). Events only describe what actually happened — no synthetic data.
 */
export interface FaultEventPayload {
  type: FaultType;
  subtype: string;
  severity: Severity;
  title: string;
  detail: string;
  signature: string;
  highlight: Box[];
  viewport: Viewport;
}

export type SwarmEvent =
  | {
      type: 'swarm-start';
      runId: string;
      target: { kind: string; name: string };
      entry: string;
      mode: 'model' | 'offline-heuristic';
      modeReason?: string;
      model?: { model: string; baseUrl: string };
      personas: string[];
      seed: number;
      steps: number;
    }
  | { type: 'session-start'; runId: string; sessionId: string; persona: string; viewport: Viewport; seed: number }
  | {
      type: 'action';
      runId: string;
      sessionId: string;
      persona: string;
      index: number;
      step: number;
      t: number;
      tBefore: number;
      action: Action;
      ok: boolean;
      error?: string;
      source: 'heuristic' | 'model';
      framePath?: string;
      viewport: Viewport;
    }
  | {
      type: 'fault';
      runId: string;
      sessionId: string;
      persona: string;
      step: number;
      t: number;
      actionIndex: number;
      fault: FaultEventPayload;
      framePath?: string;
    }
  | { type: 'session-end'; runId: string; sessionId: string; persona: string; endedBy: string; actions: number; faults: number; t: number }
  | {
      type: 'swarm-end';
      runId: string;
      durationMs: number;
      sessions: number;
      actions: number;
      faults: { id: string; type: string; subtype: string; severity: string; title: string; personas: string[] }[];
      modelUsage?: { calls: number; failures: number; promptTokens: number; completionTokens: number };
    };

export type SwarmEventSink = (e: SwarmEvent) => void;

/** Call a sink without ever letting a consumer error break the swarm. */
export function emitSafe(sink: SwarmEventSink | undefined, e: SwarmEvent): void {
  if (!sink) return;
  try {
    sink(e);
  } catch {
    /* consumers must not break the swarm */
  }
}
