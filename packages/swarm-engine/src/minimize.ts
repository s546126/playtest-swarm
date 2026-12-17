import type { Action } from '@playtest-swarm/sandbox-core';
import { createDetectors, inspectAll } from '@playtest-swarm/fault-detectors';
import { createDriverPool, type AggregatedFault, type DriverPool, type SessionRecord, type SwarmResult } from './swarm.js';

export interface ReproResult {
  faultId: string;
  sessionId: string;
  persona: string;
  originalLength: number;
  actions: Action[];
  /** True when the (minimised) sequence was re-run from a clean start and the same fault signature re-appeared. */
  verified: boolean;
  runs: number;
}

/**
 * Replay `actions` in a fresh sandbox. Returns the number of actions needed until `signature`
 * was detected (0 = already on the first frame), or -1 when it did not reproduce.
 */
export async function replayDetects(pool: DriverPool, session: SessionRecord, actions: Action[], signature: string): Promise<number> {
  const driver = pool.create();
  const detectors = createDetectors();
  try {
    await driver.start({ target: pool.entry, viewport: session.viewport, sessionId: `${session.sessionId}-repro`, seed: session.seed });
    let prev = await driver.observe();
    if (inspectAll(detectors, { sessionId: session.sessionId, persona: session.persona, obs: prev, actionIndex: -1 }).some((f) => f.signature === signature)) return 0;
    for (let i = 0; i < actions.length; i++) {
      const action = actions[i];
      const result = await driver.act(action);
      if (action.kind !== 'wait') await driver.step(session.settleMs);
      const obs = await driver.observe();
      const found = inspectAll(detectors, { sessionId: session.sessionId, persona: session.persona, prev, obs, action, actResult: result, actionIndex: i });
      if (found.some((f) => f.signature === signature)) return i + 1;
      prev = obs;
      if (!obs.alive) return -1;
    }
    return -1;
  } catch {
    return -1;
  } finally {
    await driver.close();
  }
}

/**
 * Delta-debugging style minimisation: repeatedly drop chunks of the action prefix as long as
 * the same fault signature still reproduces from a clean, identically-seeded start.
 */
export async function minimizeFault(pool: DriverPool, fault: AggregatedFault, session: SessionRecord, budget = 24): Promise<ReproResult> {
  const original = session.actions.slice(0, fault.actionIndex + 1).map((a) => a.action);
  let runs = 0;
  let last: Action[] = [];
  const test = async (cand: Action[]) => {
    runs++;
    const n = await replayDetects(pool, session, cand, fault.signature);
    // Keep only the prefix up to the detecting action so the repro ends on the trigger.
    last = n >= 0 ? cand.slice(0, n) : [];
    return n >= 0;
  };
  let cur = original;
  const verified = await test(cur);
  if (verified) cur = last;
  if (!verified) return { faultId: fault.id, sessionId: session.sessionId, persona: session.persona, originalLength: original.length, actions: cur, verified: false, runs };
  let n = 2;
  while (cur.length >= 2 && runs < budget) {
    const chunk = Math.ceil(cur.length / n);
    let removed = false;
    for (let i = 0; i < cur.length && runs < budget; i += chunk) {
      const cand = [...cur.slice(0, i), ...cur.slice(i + chunk)];
      if (cand.length > 0 && (await test(cand))) {
        cur = last;
        n = Math.max(n - 1, 2);
        removed = true;
        break;
      }
    }
    if (!removed) {
      if (chunk <= 1) break;
      n = Math.min(cur.length, n * 2);
    }
  }
  return { faultId: fault.id, sessionId: session.sessionId, persona: session.persona, originalLength: original.length, actions: cur, verified: true, runs };
}

export async function minimizeAll(result: SwarmResult, opts: { budget?: number; concurrency?: number; log?: (s: string) => void } = {}): Promise<ReproResult[]> {
  const pool = await createDriverPool(result.target);
  const out: ReproResult[] = [];
  try {
    const queue = [...result.faults];
    const worker = async () => {
      for (let f = queue.shift(); f; f = queue.shift()) {
        const session = result.sessions.find((s) => s.sessionId === f!.sessionId)!;
        const r = await minimizeFault(pool, f, session, opts.budget);
        opts.log?.(`  repro ${f.id} ${f.type}: ${r.originalLength} → ${r.actions.length} actions (${r.verified ? 'verified' : 'NOT verified'}, ${r.runs} replays)`);
        out.push(r);
      }
    };
    await Promise.all(Array.from({ length: opts.concurrency ?? 4 }, worker));
  } finally {
    await pool.close();
  }
  return out.sort((a, b) => Number(a.faultId.slice(1)) - Number(b.faultId.slice(1)));
}
