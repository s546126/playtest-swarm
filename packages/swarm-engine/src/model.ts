import type { Action, Observation } from '@playtest-swarm/sandbox-core';
import type { Persona } from './personas.js';

/**
 * Model adapter for any OpenAI-compatible chat-completions endpoint (Fireworks inference,
 * a Fireworks Nexus gateway, or a local server).
 *
 *   FIREWORKS_API_KEY   bearer token (never logged, never written to artifacts)
 *   NEXUS_BASE_URL      base URL, default https://api.fireworks.ai/inference/v1
 *   PLAYTEST_MODEL      model id (required for model mode)
 *
 * The model only *chooses* actions. Faults are always decided by deterministic detectors,
 * so a hallucinating model can waste steps but can never invent a bug.
 */
export interface ModelConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  temperature?: number;
}

export const DEFAULT_BASE_URL = 'https://api.fireworks.ai/inference/v1';

export type ModelResolution = { mode: 'model'; config: ModelConfig } | { mode: 'offline-heuristic'; reason: string };

export function resolveModelConfig(env: NodeJS.ProcessEnv, offline: boolean): ModelResolution {
  if (offline) return { mode: 'offline-heuristic', reason: '--offline-heuristic requested' };
  const apiKey = env.FIREWORKS_API_KEY ?? '';
  const model = env.PLAYTEST_MODEL ?? '';
  if (!apiKey) return { mode: 'offline-heuristic', reason: 'FIREWORKS_API_KEY not set' };
  if (!model) return { mode: 'offline-heuristic', reason: 'PLAYTEST_MODEL not set' };
  const baseUrl = (env.NEXUS_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  return { mode: 'model', config: { baseUrl, apiKey, model } };
}

export interface ModelUsage {
  calls: number;
  failures: number;
  promptTokens: number;
  completionTokens: number;
}

export function compactObservation(o: Observation): unknown {
  return {
    url: o.url,
    viewport: `${o.viewport.width}x${o.viewport.height}`,
    t: o.t,
    probe: o.probe,
    alive: o.alive,
    elements: o.elements.slice(0, 40).map((e) => ({
      id: e.id,
      role: e.role,
      text: e.text,
      box: [e.box.x, e.box.y, e.box.width, e.box.height],
      ...(e.enabled ? {} : { disabled: true }),
      ...(e.horizontallyClipped ? { offscreen: true } : {}),
      ...(e.occludedBy ? { coveredBy: e.occludedBy } : {}),
    })),
    recentLogs: o.logs.slice(-5).map((l) => `${l.level}: ${l.message.slice(0, 160)}`),
  };
}

const ACTION_SCHEMA = `Reply with ONE JSON object: {"action": <action>, "why": "<short reason>"} where <action> is one of
{"kind":"click","target":"<element id>"}
{"kind":"burstClick","target":"<element id>","count":2-8,"intervalMs":20-200}
{"kind":"type","target":"<input id>","text":"<text>"}
{"kind":"key","key":"<Playwright key name>","holdMs":0-1500}
{"kind":"keyBurst","key":"<key>","count":2-10,"intervalMs":20-200}
{"kind":"tapXY","x":<int>,"y":<int>}
{"kind":"scroll","dx":0,"dy":<int>}
{"kind":"wait","ms":100-2000}`;

/** Validate untrusted model output into a safe Action (or undefined). */
export function validateAction(raw: unknown, o: Observation): Action | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const a = raw as Record<string, unknown>;
  const ids = new Set(o.elements.map((e) => e.id));
  const num = (v: unknown, lo: number, hi: number, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : d);
  const str = (v: unknown) => (typeof v === 'string' ? v.slice(0, 120) : undefined);
  switch (a.kind) {
    case 'click':
      return typeof a.target === 'string' && ids.has(a.target) ? { kind: 'click', target: a.target, label: 'model' } : undefined;
    case 'burstClick':
      return typeof a.target === 'string' && ids.has(a.target)
        ? { kind: 'burstClick', target: a.target, count: num(a.count, 2, 8, 3), intervalMs: num(a.intervalMs, 20, 200, 40), label: 'model' }
        : undefined;
    case 'type': {
      const text = str(a.text);
      return typeof a.target === 'string' && ids.has(a.target) && text !== undefined ? { kind: 'type', target: a.target, text, label: 'model' } : undefined;
    }
    case 'key': {
      const key = str(a.key);
      return key && /^[\w ]{1,20}$/.test(key) ? { kind: 'key', key, holdMs: num(a.holdMs, 0, 1500, 0) || undefined, label: 'model' } : undefined;
    }
    case 'keyBurst': {
      const key = str(a.key);
      return key && /^[\w ]{1,20}$/.test(key) ? { kind: 'keyBurst', key, count: num(a.count, 2, 10, 4), intervalMs: num(a.intervalMs, 20, 200, 40), label: 'model' } : undefined;
    }
    case 'tapXY':
      return { kind: 'tapXY', x: num(a.x, 0, o.viewport.width - 1, 0), y: num(a.y, 0, o.viewport.height - 1, 0), label: 'model' };
    case 'scroll':
      return { kind: 'scroll', dx: 0, dy: num(a.dy, -2000, 2000, 400), label: 'model' };
    case 'wait':
      return { kind: 'wait', ms: num(a.ms, 100, 2000, 300), label: 'model' };
    default:
      return undefined;
  }
}

export class ModelPlanner {
  readonly usage: ModelUsage = { calls: 0, failures: 0, promptTokens: 0, completionTokens: 0 };
  constructor(private readonly cfg: ModelConfig, private readonly fetchImpl: typeof fetch = fetch) {}

  async decide(persona: Persona, obs: Observation, recent: string[]): Promise<Action | undefined> {
    const body = {
      model: this.cfg.model,
      temperature: this.cfg.temperature ?? 0,
      max_tokens: 200,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: `${persona.style}\nYou are play-testing an app inside a sandbox. ${ACTION_SCHEMA}` },
        {
          role: 'user',
          content: `Recent actions: ${recent.slice(-8).join(' | ') || 'none'}\nObservation: ${JSON.stringify(compactObservation(obs))}`,
        },
      ],
    };
    this.usage.calls++;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.cfg.timeoutMs ?? 30000);
    try {
      const res = await this.fetchImpl(`${this.cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.cfg.apiKey}` },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
      if (!res.ok) {
        this.usage.failures++;
        return undefined;
      }
      const json = (await res.json()) as {
        choices?: { message?: { content?: string } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      this.usage.promptTokens += json.usage?.prompt_tokens ?? 0;
      this.usage.completionTokens += json.usage?.completion_tokens ?? 0;
      const content = json.choices?.[0]?.message?.content ?? '';
      const m = /\{[\s\S]*\}/.exec(content);
      if (!m) {
        this.usage.failures++;
        return undefined;
      }
      const parsed = JSON.parse(m[0]) as { action?: unknown };
      const action = validateAction(parsed.action, obs);
      if (!action) this.usage.failures++;
      return action;
    } catch {
      this.usage.failures++;
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
}
