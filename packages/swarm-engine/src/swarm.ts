import { chromium, type Browser } from 'playwright';
import {
  AdbMobileSandbox,
  createRng,
  hashString,
  IDroidBridgeSandbox,
  PlaywrightWebSandbox,
  type ActResult,
  type Action,
  type FrameRecord,
  type Observation,
  type SandboxDriver,
  type Viewport,
} from '@playtest-swarm/sandbox-core';
import { createDetectors, inspectAll, type DetectorSetOptions, type Fault } from '@playtest-swarm/fault-detectors';
import { newMemory, PERSONAS, type DecideContext, type Persona, type PersonaMemory, type PersonaName, type SwarmPersonaName } from './personas.js';
import { ModelPlanner, type ModelResolution } from './model.js';
import { emitSafe, type SwarmEventSink } from './events.js';

/* --------------------------------------------------------------------------------- targets */

export type TargetSpec =
  | { kind: 'web'; name: string; url: string; sourceDir?: string }
  | { kind: 'idroid-replay'; name: string; module: string }
  | { kind: 'idroid-device'; name: string; serial?: string; adbPath?: string }
  | { kind: 'adb'; name: string; package: string; activity?: string; serial?: string; adbPath?: string };

export interface DriverPool {
  create(): SandboxDriver;
  entry: string;
  native?: Viewport;
  close(): Promise<void>;
}

export async function createDriverPool(target: TargetSpec): Promise<DriverPool> {
  switch (target.kind) {
    case 'web': {
      let browser: Browser | undefined = await chromium.launch({ headless: true });
      return {
        entry: target.url,
        create: () => new PlaywrightWebSandbox({ browser }),
        close: async () => {
          await browser?.close();
          browser = undefined;
        },
      };
    }
    case 'idroid-replay':
      return {
        entry: target.module,
        native: { width: 390, height: 844, label: 'ios-390x844', isMobile: true, hasTouch: true },
        create: () => new IDroidBridgeSandbox({ mode: 'replay' }),
        close: async () => undefined,
      };
    case 'idroid-device':
      return {
        entry: 'dev.idroid.panel',
        native: { width: 1080, height: 2400, label: 'device', isMobile: true, hasTouch: true },
        create: () => new IDroidBridgeSandbox({ mode: 'device', serial: target.serial, adbPath: target.adbPath }),
        close: async () => undefined,
      };
    case 'adb':
      return {
        entry: target.package,
        native: { width: 1080, height: 2400, label: 'device', isMobile: true, hasTouch: true },
        create: () => new AdbMobileSandbox({ serial: target.serial, adbPath: target.adbPath, activity: target.activity }),
        close: async () => undefined,
      };
  }
}

/* --------------------------------------------------------------------------------- records */

export interface ActionRecord {
  index: number;
  action: Action;
  result: ActResult;
  source: 'heuristic' | 'model';
  /** Virtual time before the action. */
  tBefore: number;
  /** Observation step that followed the action. */
  obsStep: number;
}

export interface ObservationSummary {
  step: number;
  t: number;
  url: string;
  frameHash: string;
  framePath?: string;
  probe?: unknown;
  logCount: number;
  alive: boolean;
  elementCount: number;
}

export interface SessionRecord {
  sessionId: string;
  persona: PersonaName;
  viewport: Viewport;
  seed: number;
  settleMs: number;
  entry: string;
  actions: ActionRecord[];
  observations: ObservationSummary[];
  frames: FrameRecord[];
  faults: Fault[];
  endedBy: 'budget' | 'crash' | 'error';
  error?: string;
}

export interface AggregatedFault extends Fault {
  /** Stable id, e.g. F1. */
  id: string;
  occurrences: { sessionId: string; persona: string; step: number; viewport: string }[];
}

export interface SwarmResult {
  target: TargetSpec;
  entry: string;
  startedAt: string;
  durationMs: number;
  mode: 'model' | 'offline-heuristic';
  modeReason?: string;
  seed: number;
  sessions: SessionRecord[];
  faults: AggregatedFault[];
  modelUsage?: ModelPlanner['usage'];
}

export interface SwarmOptions {
  target: TargetSpec;
  personas?: SwarmPersonaName[];
  steps?: number;
  /** Steps for each Mobile-Viewport-Fuzzer viewport session. */
  fuzzerSteps?: number;
  seed?: number;
  recordDir?: string;
  model: ModelResolution;
  detectors?: DetectorSetOptions;
  /** Use the model only every N steps (heuristic in between) to save tokens. */
  modelEvery?: number;
  log?: (line: string) => void;
  /** Live event sink (Live Swarm Dashboard, fix loop). */
  onEvent?: SwarmEventSink;
  /** Run id used in events (default: random). */
  runId?: string;
}

/* --------------------------------------------------------------------------------- session */

export interface SessionOptions {
  pool: DriverPool;
  persona: Persona;
  viewport: Viewport;
  sessionId: string;
  seed: number;
  steps: number;
  recordDir?: string;
  detectors?: DetectorSetOptions;
  planner?: ModelPlanner;
  modelEvery?: number;
  log?: (line: string) => void;
  /** Persona memory carried over from a previous (crashed) session. */
  memory?: PersonaMemory;
  onEvent?: SwarmEventSink;
  runId?: string;
}

export async function runSession(o: SessionOptions): Promise<SessionRecord> {
  const driver = o.pool.create();
  const rec: SessionRecord = {
    sessionId: o.sessionId,
    persona: o.persona.name,
    viewport: o.viewport,
    seed: o.seed,
    settleMs: o.persona.settleMs,
    entry: o.pool.entry,
    actions: [],
    observations: [],
    frames: [],
    faults: [],
    endedBy: 'budget',
  };
  const detectors = createDetectors(o.detectors);
  const rng = createRng(o.seed);
  const mem = o.memory ?? newMemory();
  mem.held.clear();
  mem.queue.length = 0;
  const summarise = (ob: Observation): ObservationSummary => ({
    step: ob.step,
    t: ob.t,
    url: ob.url,
    frameHash: ob.frameHash,
    framePath: ob.framePath,
    probe: ob.probe,
    logCount: ob.logs.length,
    alive: ob.alive,
    elementCount: ob.elements.length,
  });
  try {
    await driver.start({ target: o.pool.entry, viewport: o.viewport, sessionId: o.sessionId, seed: o.seed, recordDir: o.recordDir });
    const runId = o.runId ?? 'run';
    const emitFaults = (list: Fault[], framePath?: string) => {
      for (const f of list)
        emitSafe(o.onEvent, {
          type: 'fault',
          runId,
          sessionId: o.sessionId,
          persona: o.persona.name,
          step: f.step,
          t: f.t,
          actionIndex: f.actionIndex,
          framePath,
          fault: { type: f.type, subtype: f.subtype, severity: f.severity, title: f.title, detail: f.detail, signature: f.signature, highlight: f.highlight, viewport: f.viewport },
        });
    };
    emitSafe(o.onEvent, { type: 'session-start', runId, sessionId: o.sessionId, persona: o.persona.name, viewport: o.viewport, seed: o.seed });
    let prev = await driver.observe();
    rec.observations.push(summarise(prev));
    const initial = inspectAll(detectors, { sessionId: o.sessionId, persona: o.persona.name, obs: prev, actionIndex: -1 });
    rec.faults.push(...initial);
    emitSafe(o.onEvent, {
      type: 'action',
      runId,
      sessionId: o.sessionId,
      persona: o.persona.name,
      index: -1,
      step: prev.step,
      t: prev.t,
      tBefore: prev.t,
      action: { kind: 'wait', ms: 0, label: 'launch' },
      ok: true,
      source: 'heuristic',
      framePath: prev.framePath,
      viewport: prev.viewport,
    });
    emitFaults(initial, prev.framePath);
    const recent: string[] = [];
    for (let i = 0; i < o.steps; i++) {
      let action: Action | undefined;
      let source: ActionRecord['source'] = 'heuristic';
      if (o.planner && i % (o.modelEvery ?? 1) === 0) {
        action = await o.planner.decide(o.persona, prev, recent);
        if (action) source = 'model';
      }
      // Heuristic always runs so its memory stays consistent; it is the fallback policy.
      const heuristic = o.persona.decide({ obs: prev, rng, mem, caps: driver.capabilities });
      action = action ?? heuristic;
      const tBefore = prev.t;
      const result = await driver.act(action);
      if (action.kind !== 'wait') await driver.step(o.persona.settleMs);
      const obs = await driver.observe();
      const index = rec.actions.length;
      rec.actions.push({ index, action, result, source, tBefore, obsStep: obs.step });
      rec.observations.push(summarise(obs));
      recent.push(`${action.kind}${'target' in action ? ':' + action.target : 'key' in action ? ':' + action.key : ''}${result.ok ? '' : ' (failed)'}`);
      const found = inspectAll(detectors, { sessionId: o.sessionId, persona: o.persona.name, prev, obs, action, actResult: result, actionIndex: index });
      for (const f of found) o.log?.(`  [${o.sessionId}] step ${obs.step}: ${f.type}/${f.subtype} — ${f.title}`);
      rec.faults.push(...found);
      emitSafe(o.onEvent, {
        type: 'action',
        runId,
        sessionId: o.sessionId,
        persona: o.persona.name,
        index,
        step: obs.step,
        t: obs.t,
        tBefore,
        action,
        ok: result.ok,
        error: result.error,
        source,
        framePath: obs.framePath,
        viewport: obs.viewport,
      });
      emitFaults(found, obs.framePath);
      prev = obs;
      if (!obs.alive) {
        rec.endedBy = 'crash';
        break;
      }
    }
  } catch (e) {
    rec.endedBy = 'error';
    rec.error = (e as Error).stack ?? String(e);
    o.log?.(`  [${o.sessionId}] session error: ${(e as Error).message}`);
  } finally {
    rec.frames = driver.exportRecording();
    await driver.close();
  }
  emitSafe(o.onEvent, {
    type: 'session-end',
    runId: o.runId ?? 'run',
    sessionId: o.sessionId,
    persona: o.persona.name,
    endedBy: rec.endedBy,
    actions: rec.actions.length,
    faults: rec.faults.length,
    t: rec.observations.at(-1)?.t ?? 0,
  });
  return rec;
}

/* ----------------------------------------------------------------------------------- swarm */

export function aggregateFaults(sessions: SessionRecord[]): AggregatedFault[] {
  const bySig = new Map<string, AggregatedFault>();
  const all = sessions.flatMap((s) => s.faults);
  // Earliest action index first → shortest repro wins.
  all.sort((a, b) => a.actionIndex - b.actionIndex || a.t - b.t);
  for (const f of all) {
    const occ = { sessionId: f.sessionId, persona: f.persona, step: f.step, viewport: f.viewport.label ?? `${f.viewport.width}x${f.viewport.height}` };
    const existing = bySig.get(f.signature);
    if (existing) {
      if (!existing.occurrences.some((o) => o.sessionId === occ.sessionId)) existing.occurrences.push(occ);
    }
    else bySig.set(f.signature, { ...f, id: '', occurrences: [occ] });
  }
  const sevRank = { critical: 0, major: 1, minor: 2 } as const;
  const list = [...bySig.values()].sort((a, b) => sevRank[a.severity] - sevRank[b.severity] || a.type.localeCompare(b.type) || a.t - b.t);
  list.forEach((f, i) => (f.id = `F${i + 1}`));
  return list;
}

export async function runSwarm(opts: SwarmOptions): Promise<SwarmResult> {
  const started = Date.now();
  const seed = opts.seed ?? 1337;
  const steps = opts.steps ?? 40;
  const names = opts.personas ?? (Object.keys(PERSONAS) as SwarmPersonaName[]);
  const pool = await createDriverPool(opts.target);
  const planner = opts.model.mode === 'model' ? new ModelPlanner(opts.model.config) : undefined;
  const jobs: Promise<SessionRecord[]>[] = [];
  const runId = opts.runId ?? `run-${started.toString(36)}`;
  emitSafe(opts.onEvent, {
    type: 'swarm-start',
    runId,
    target: { kind: opts.target.kind, name: opts.target.name },
    entry: pool.entry,
    mode: opts.model.mode,
    modeReason: opts.model.mode === 'offline-heuristic' ? opts.model.reason : undefined,
    model: opts.model.mode === 'model' ? { model: opts.model.config.model, baseUrl: opts.model.config.baseUrl } : undefined,
    personas: names,
    seed,
    steps,
  });
  try {
    for (const name of names) {
      const persona = PERSONAS[name];
      const vps = persona.viewports(pool.native);
      const perVp = vps.length > 1 ? (opts.fuzzerSteps ?? Math.max(8, Math.round(steps / 2))) : steps;
      // Each persona is an independent concurrent agent; its viewports run sequentially.
      jobs.push(
        (async () => {
          const out: SessionRecord[] = [];
          for (const vp of vps) {
            let budget = perVp;
            let attempt = 0;
            const memory = newMemory();
            while (budget > 0 && attempt < 4) {
              const label = vp.label ?? `${vp.width}x${vp.height}`;
              const sessionId = `${name}-${label}${attempt ? `-r${attempt}` : ''}`;
              const s = await runSession({
                pool,
                persona,
                viewport: vp,
                sessionId,
                seed: (seed ^ hashString(sessionId)) >>> 0,
                steps: budget,
                recordDir: opts.recordDir,
                detectors: opts.detectors,
                planner,
                modelEvery: opts.modelEvery,
                log: opts.log,
                memory,
                onEvent: opts.onEvent,
                runId,
              });
              out.push(s);
              budget -= s.actions.length;
              attempt++;
              // After a crash the agent relaunches the app in a fresh session.
              if (s.endedBy !== 'crash') break;
            }
          }
          return out;
        })(),
      );
    }
    const sessions = (await Promise.all(jobs)).flat();
    const result: SwarmResult = {
      target: opts.target,
      entry: pool.entry,
      startedAt: new Date(started).toISOString(),
      durationMs: Date.now() - started,
      mode: opts.model.mode,
      modeReason: opts.model.mode === 'offline-heuristic' ? opts.model.reason : undefined,
      seed,
      sessions,
      faults: aggregateFaults(sessions),
      modelUsage: planner?.usage,
    };
    emitSwarmEnd(opts.onEvent, runId, result);
    return result;
  } finally {
    await pool.close();
  }
}

function emitSwarmEnd(sink: SwarmEventSink | undefined, runId: string, r: SwarmResult): void {
  emitSafe(sink, {
    type: 'swarm-end',
    runId,
    durationMs: r.durationMs,
    sessions: r.sessions.length,
    actions: r.sessions.reduce((n, s) => n + s.actions.length, 0),
    faults: r.faults.map((f) => ({ id: f.id, type: f.type, subtype: f.subtype, severity: f.severity, title: f.title, personas: [...new Set(f.occurrences.map((o) => o.persona))] })),
    modelUsage: r.modelUsage ? { ...r.modelUsage } : undefined,
  });
}

/* ------------------------------------------------------------------------------ flow replay */

export interface RecordedFlow {
  name: string;
  description?: string;
  seed?: number;
  settleMs?: number;
  viewport?: Viewport;
  actions: Action[];
}

/** A persona that replays a recorded flow verbatim (then idles). */
export function scriptedPersona(flow: RecordedFlow): Persona {
  const queue = [...flow.actions];
  return {
    name: 'recorded-flow',
    title: `Recorded flow "${flow.name}"`,
    style: 'Replay a recorded flow.',
    settleMs: flow.settleMs ?? 300,
    viewports: (native) => [flow.viewport ?? native ?? { width: 390, height: 844, label: 'mobile-390x844', isMobile: true, hasTouch: true }],
    decide: (_ctx: DecideContext) => queue.shift() ?? { kind: 'wait', ms: 500, label: 'flow finished' },
  };
}

/** Deterministically replay one recorded flow and run all detectors over it. */
export async function runFlow(
  target: TargetSpec,
  flow: RecordedFlow,
  opts: { recordDir?: string; log?: (s: string) => void; onEvent?: SwarmEventSink; runId?: string } = {},
): Promise<SwarmResult> {
  const started = Date.now();
  const pool = await createDriverPool(target);
  const runId = opts.runId ?? `flow-${started.toString(36)}`;
  try {
    const persona = scriptedPersona(flow);
    emitSafe(opts.onEvent, {
      type: 'swarm-start',
      runId,
      target: { kind: target.kind, name: target.name },
      entry: pool.entry,
      mode: 'offline-heuristic',
      modeReason: `recorded flow ${flow.name}`,
      personas: [persona.name],
      seed: flow.seed ?? 7,
      steps: flow.actions.length,
    });
    const vp = persona.viewports(pool.native)[0];
    const s = await runSession({
      pool,
      persona,
      viewport: vp,
      sessionId: `flow-${flow.name}`,
      seed: flow.seed ?? 7,
      steps: flow.actions.length,
      recordDir: opts.recordDir,
      log: opts.log,
      onEvent: opts.onEvent,
      runId,
    });
    const result: SwarmResult = {
      target,
      entry: pool.entry,
      startedAt: new Date(started).toISOString(),
      durationMs: Date.now() - started,
      mode: 'offline-heuristic',
      modeReason: `recorded flow ${flow.name}`,
      seed: flow.seed ?? 7,
      sessions: [s],
      faults: aggregateFaults([s]),
    };
    emitSwarmEnd(opts.onEvent, runId, result);
    return result;
  } finally {
    await pool.close();
  }
}
