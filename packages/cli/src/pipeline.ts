import { readFileSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Fault } from '@playtest-swarm/fault-detectors';
import {
  minimizeAll,
  resolveModelConfig,
  runFlow,
  runSwarm,
  type RecordedFlow,
  type SwarmPersonaName,
  type SwarmResult,
  type TargetSpec,
} from '@playtest-swarm/swarm-engine';
import { writeArtifacts, type ArtifactPaths } from '@playtest-swarm/reporter';
import type { LiveHub } from '@playtest-swarm/live-dashboard';
import { redact } from './runners.js';

const HERE = dirname(fileURLToPath(import.meta.url));
/** Repository root (packages/cli/dist/src → ../../../..). */
export const REPO_ROOT = resolve(HERE, '../../../..');
export const EXAMPLES = join(REPO_ROOT, 'examples');
export const DEMO_TARGETS = ['neon-jumper', 'vibe-checkout', 'idroid-mock-app'];

export interface Expected {
  target: string;
  expected: { id: string; type: string; subtype?: string; match?: string }[];
}

export interface Verification {
  matched: { id: string; fault: string }[];
  missing: string[];
  unexpected: string[];
}

export function verify(result: SwarmResult, exp: Expected): Verification {
  const used = new Set<string>();
  const matched: Verification['matched'] = [];
  const missing: string[] = [];
  const hay = (f: Fault) => `${f.title}\n${f.detail}\n${f.signature}\n${JSON.stringify(f.evidence)}`;
  for (const e of exp.expected) {
    const f = result.faults.find((x) => x.type === e.type && (!e.subtype || x.subtype === e.subtype) && (!e.match || hay(x).includes(e.match)));
    if (f) {
      matched.push({ id: e.id, fault: f.id });
      used.add(f.id);
    } else missing.push(e.id);
  }
  const unexpected = result.faults.filter((f) => !used.has(f.id)).map((f) => `${f.id} ${f.type}/${f.subtype}: ${f.title}`);
  return { matched, missing, unexpected };
}

export const log = (s: string) => process.stdout.write(`${redact(s)}\n`);
export const rel = (p: string) => relative(process.cwd(), p) || '.';

export interface Job {
  name: string;
  target: TargetSpec;
  sourceDir?: string;
  appModule?: string;
  flow?: RecordedFlow;
  expected?: Expected;
  rerun: string;
}

export interface Common {
  out: string;
  steps: number;
  seed: number;
  personas?: SwarmPersonaName[];
  offline: boolean;
  modelEvery: number;
  minimize: boolean;
  video: boolean;
  /** Live Swarm Dashboard hub (when --live). */
  hub?: LiveHub;
}

export interface ExecuteOverrides {
  /** Absolute output directory (default: <out>/<job.name>). */
  outDir?: string;
  /** Root for paths printed in fix-prompt.md (default: repository root). */
  promptRoot?: string;
  /** Path of repro.spec.ts as printed in fix-prompt.md. */
  reproPath?: string;
  /** Label used in live phase events. */
  label?: string;
  runId?: string;
}

export interface Execution {
  result: SwarmResult;
  paths: ArtifactPaths;
  verification?: Verification;
  outDir: string;
}

export const erroredSessions = (result: SwarmResult) => result.sessions.filter((s) => s.endedBy === 'error');

export async function execute(job: Job, c: Common, o: ExecuteOverrides = {}): Promise<Execution> {
  const outDir = o.outDir ?? resolve(c.out, job.name);
  const hub = c.hub;
  const label = o.label ?? job.name;
  rmSync(outDir, { recursive: true, force: true });
  const framesDir = join(outDir, 'frames');
  const model = resolveModelConfig(process.env, c.offline);
  log(`\n▶ ${job.name}: ${job.target.kind} → ${'url' in job.target ? job.target.url : 'module' in job.target ? rel(job.target.module) : job.name}`);
  log(`  mode: ${model.mode}${model.mode === 'offline-heuristic' ? ` (${model.reason})` : ` (${model.config.model} @ ${model.config.baseUrl})`}`);
  const t0 = Date.now();
  const onEvent = hub?.swarmSink;
  hub?.publish({ type: 'phase', job: label, phase: 'swarm', status: 'running', detail: `${job.target.kind} · ${model.mode}` });
  const result = job.flow
    ? await runFlow(job.target, job.flow, { recordDir: framesDir, log, onEvent, runId: o.runId })
    : await runSwarm({ target: job.target, personas: c.personas, steps: c.steps, seed: c.seed, recordDir: framesDir, model, modelEvery: c.modelEvery, log, onEvent, runId: o.runId });
  // A swarm that never reached the app finds 0 faults. That is not a clean result.
  const errored = erroredSessions(result);
  if (errored.length && errored.length === result.sessions.length) {
    throw new Error(`could not play ${job.name}: all ${errored.length} sessions failed. First error: ${errored[0].error!.split('\n')[0]}`);
  }
  const actions = result.sessions.reduce((n, s) => n + s.actions.length, 0);
  log(`  swarm: ${result.sessions.length} sessions, ${actions} actions, ${result.faults.length} unique faults in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (errored.length) log(`  WARNING: ${errored.length} of ${result.sessions.length} sessions stopped early on an error, so faults may be missing`);
  hub?.publish({
    type: 'phase',
    job: label,
    phase: 'swarm',
    status: result.faults.length ? 'fail' : 'pass',
    detail: `${result.sessions.length} sessions, ${actions} actions, ${result.faults.length} unique faults`,
    data: { faults: result.faults.length, actions },
  });
  if (c.minimize && result.faults.length) hub?.publish({ type: 'phase', job: label, phase: 'minimize', status: 'running', detail: 'delta-debugging repro sequences' });
  const repros = c.minimize
    ? await minimizeAll(result, { log })
    : result.faults.map((f) => {
        const s = result.sessions.find((x) => x.sessionId === f.sessionId)!;
        const actions = s.actions.slice(0, f.actionIndex + 1).map((a) => a.action);
        return { faultId: f.id, sessionId: s.sessionId, persona: s.persona, originalLength: actions.length, actions, verified: false, runs: 0 };
      });
  if (c.minimize && result.faults.length)
    hub?.publish({ type: 'phase', job: label, phase: 'minimize', status: 'pass', detail: repros.map((r) => `${r.faultId}: ${r.originalLength}→${r.actions.length}${r.verified ? ' ✓' : ''}`).join(', ') });
  const reproRel = o.reproPath ?? relative(REPO_ROOT, join(outDir, 'repro.spec.ts'));
  const paths = await writeArtifacts(result, repros, {
    outDir,
    noVideo: !c.video,
    appDir: job.sourceDir,
    appModule: job.appModule,
    sourceDir: job.sourceDir ?? (job.appModule ? dirname(job.appModule) : undefined),
    repoRoot: o.promptRoot ?? REPO_ROOT,
    reproPath: reproRel,
    rerunCommand: job.rerun,
  });
  if (hub) {
    hub.artifact('report.html', paths.report, label);
    if (result.faults.length) {
      hub.artifact('repro.spec.ts', paths.repro, label);
      hub.artifact('fix-prompt.md', paths.prompt, label);
    }
    if (paths.video) hub.artifact('replay.mp4', paths.video, label);
    hub.artifact('findings.json', paths.findings, label);
  }
  for (const f of result.faults) {
    log(`  ${f.id} ${f.severity.padEnd(8)} ${`${f.type}/${f.subtype}`.padEnd(34)} ${f.title}  [${[...new Set(f.occurrences.map((o) => o.persona))].join(', ')}]`);
  }
  log(`  artifacts: ${Object.entries(paths.sizes).map(([k, v]) => `${k}=${rel((paths as unknown as Record<string, string>)[k])} (${Math.round(v / 1024)} KiB)`).join(', ')}`);
  let verification: Verification | undefined;
  if (job.expected) {
    verification = verify(result, job.expected);
    log(`  expected bugs: ${verification.matched.length}/${job.expected.expected.length} caught${verification.matched.length ? ` (${verification.matched.map((m) => `${m.id}→${m.fault}`).join(', ')})` : ''}`);
    hub?.publish({
      type: 'phase',
      job: label,
      phase: 'expected bugs',
      status: verification.missing.length ? 'fail' : 'pass',
      detail: `${verification.matched.length}/${job.expected.expected.length} planted bugs caught${verification.missing.length ? `; missing ${verification.missing.join(', ')}` : ''}`,
    });
    if (verification.missing.length) log(`  MISSING: ${verification.missing.join(', ')}`);
    if (verification.unexpected.length) log(`  additional faults: ${verification.unexpected.join(' | ')}`);
  }
  return { result, paths, verification, outDir };
}


export function readJson<T>(p: string): T {
  return JSON.parse(readFileSync(p, 'utf8')) as T;
}

