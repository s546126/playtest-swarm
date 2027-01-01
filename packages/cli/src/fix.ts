import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { serveStatic, type StaticServer } from '@playtest-swarm/sandbox-core';
import type { SwarmResult } from '@playtest-swarm/swarm-engine';
import { buildFixReportHtml } from './fix-report.js';
import { erroredSessions, execute, log, REPO_ROOT, rel, type Common, type Execution, type Job } from './pipeline.js';
import { redact, runProc, type FixRunner, type FixRunnerResult } from './runners.js';

/**
 * `playtestswarm fix` — swarm → repro + fix prompt → fix runner → re-run repro and swarm →
 * before/after report. Always operates on a throw-away copy of the target.
 */

export type FixSource = { kind: 'web'; name: string; dir: string } | { kind: 'mobile-replay'; name: string; module: string };

export interface FixOptions {
  source: FixSource;
  common: Common;
  runner: FixRunner;
  /** Directory for the working copy (default: a fresh mkdtemp under the OS temp dir). */
  workRoot?: string;
  /** Output directory (default: <out>/fix/<name>). */
  outDir?: string;
  maxIterations?: number;
  runnerTimeoutMs?: number;
  /** Delete the working copy afterwards (default: keep it — it is the fixed app). */
  cleanup?: boolean;
  /** Directories that must never be used as (or contain) the working copy. */
  protectedDirs?: string[];
}

export interface ReproRun {
  ok: boolean;
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
  tests: { title: string; status: string }[];
  logPath: string;
}

export interface FixIteration {
  iteration: number;
  runner: Omit<FixRunnerResult, 'logPath'> & { log?: string };
  repro: ReproRun;
  swarm: SwarmSummary;
}

export interface SwarmSummary {
  dir: string;
  durationMs: number;
  sessions: number;
  actions: number;
  mode: string;
  faults: { id: string; type: string; subtype: string; severity: string; title: string; signature: string; personas: string[] }[];
}

export interface DiffSummary {
  files: { file: string; added: number; removed: number }[];
  added: number;
  removed: number;
  patchPath: string;
  patch: string;
}

export interface FixSummary {
  tool: 'playtestswarm fix';
  version: string;
  target: string;
  kind: FixSource['kind'];
  source: string;
  workDir: string;
  outDir: string;
  runner: { name: string; description: string };
  status: 'fixed' | 'not-fixed' | 'already-clean' | 'runner-failed';
  verified: { reproPassAfter: boolean; swarmCleanAfter: boolean; reproFailedBefore: boolean; sourceUntouched: boolean };
  timings: { totalMs: number; swarmBeforeMs: number; runnerMs: number; verifyMs: number };
  before: { swarm: SwarmSummary; repro?: ReproRun };
  iterations: FixIteration[];
  diff: Omit<DiffSummary, 'patch'>;
  startedAt: string;
}

/* ---------------------------------------------------------------------------- helpers */

const SKIP = new Set(['node_modules', '.git', 'playtest-out', 'test-results']);

function hashTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      if (SKIP.has(name)) continue;
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(dir, p)] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

const inside = (dir: string, p: string) => {
  const r = relative(resolve(dir), resolve(p));
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};

function summarise(e: Execution): SwarmSummary {
  const r: SwarmResult = e.result;
  return {
    dir: e.outDir,
    durationMs: r.durationMs,
    sessions: r.sessions.length,
    actions: r.sessions.reduce((n, s) => n + s.actions.length, 0),
    mode: r.mode,
    faults: r.faults.map((f) => ({ id: f.id, type: f.type, subtype: f.subtype, severity: f.severity, title: f.title, signature: f.signature, personas: [...new Set(f.occurrences.map((o) => o.persona))] })),
  };
}

/** Run a generated repro.spec.ts with Playwright (strict mode: passes only when the bugs are gone). */
export async function runRepro(specDir: string, opts: { expectBug?: boolean; logPath: string; appDir?: string; appModule?: string }): Promise<ReproRun> {
  const cli = join(REPO_ROOT, 'node_modules/@playwright/test/cli.js');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PTS_REPRO_DIR: specDir,
    PTS_EXPECT_BUG: opts.expectBug ? '1' : '0',
    NODE_PATH: join(REPO_ROOT, 'node_modules'),
    FORCE_COLOR: '0',
  };
  if (opts.appDir) env.PTS_APP_DIR = opts.appDir;
  if (opts.appModule) env.PTS_APP_MODULE = opts.appModule;
  delete env.PTS_TARGET_URL;
  const r = await runProc(process.execPath, [cli, 'test', '-c', join(REPO_ROOT, 'playwright.repro.config.ts'), '--reporter=json'], { cwd: REPO_ROOT, env, timeoutMs: 600_000 });
  writeFileSync(opts.logPath, redact(`exit ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}\n`));
  const tests: ReproRun['tests'] = [];
  let stats = { expected: 0, unexpected: 0, skipped: 0, flaky: 0 };
  try {
    const j = JSON.parse(r.stdout) as {
      stats: typeof stats;
      suites: unknown[];
    };
    stats = j.stats;
    const walk = (s: any) => {
      for (const spec of s.specs ?? []) for (const t of spec.tests ?? []) tests.push({ title: spec.title, status: t.results?.at(-1)?.status ?? (t.status === 'expected' || t.status === 'flaky' ? 'passed' : 'failed') });
      for (const c of s.suites ?? []) walk(c);
    };
    for (const s of j.suites) walk(s);
  } catch {
    /* non-JSON output: treated as a failure below */
  }
  const passed = stats.expected + stats.flaky;
  const failed = stats.unexpected;
  return { ok: r.code === 0 && failed === 0 && passed > 0, passed, failed, skipped: stats.skipped, durationMs: r.durationMs, tests, logPath: opts.logPath };
}

export async function diffTrees(root: string, a: string, b: string, patchPath: string): Promise<DiffSummary> {
  const common = ['diff', '--no-index', '--no-color', '--no-ext-diff', '--src-prefix=before/', '--dst-prefix=after/'];
  const patch = await runProc('git', [...common, a, b], { cwd: root });
  const num = await runProc('git', ['diff', '--no-index', '--numstat', a, b], { cwd: root });
  const strip = (p: string) => p.replace(/^(before|after)\/(original|app)\//, '').replace(new RegExp(`^(${a}|${b})/`), '');
  const files = num.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [add, rem, ...rest] = l.split('\t');
      const name = rest.join('\t');
      const m = /\{?[^{}]*=> ([^}]*)\}?/.exec(name);
      return { file: strip(m ? name.replace(/\{[^{}]* => ([^}]*)\}/, '$1').replace(/^.* => /, '') : name), added: Number(add) || 0, removed: Number(rem) || 0 };
    });
  const text = patch.stdout.replace(new RegExp(`(before|after)/(${a}|${b})/`, 'g'), '$1/');
  writeFileSync(patchPath, text);
  return { files, added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0), patchPath, patch: text };
}

function runnerPrompt(fixPrompt: string, appDir: string, iteration: number, previous?: SwarmSummary): string {
  return [
    `# PlaytestSwarm fix loop — iteration ${iteration}`,
    '',
    `Your working directory is \`${appDir}\`, a disposable copy of the app. Edit files **only inside this directory**; paths in the report below are relative to it.`,
    'Do not create new test files and do not touch anything outside the working directory. You cannot run the tests yourself — PlaytestSwarm re-runs the repro tests and the whole swarm after you finish.',
    'Make the smallest correct fix for every fault, then reply with one short line per fault id describing the change.',
    previous ? `\nThe previous iteration left ${previous.faults.length} fault(s); the report below is from the re-run after that attempt.` : '',
    '',
    '---',
    '',
    fixPrompt,
  ].join('\n');
}

/* ---------------------------------------------------------------------------- fix loop */

export async function runFixLoop(o: FixOptions): Promise<FixSummary> {
  const t0 = Date.now();
  const startedAt = new Date(t0).toISOString();
  const c = o.common;
  const hub = c.hub;
  const name = o.source.name;
  const srcDir = resolve(o.source.kind === 'web' ? o.source.dir : dirname(o.source.module));
  const protectedDirs = [srcDir, ...(o.protectedDirs ?? [])];
  const outDir = resolve(o.outDir ?? join(c.out, 'fix', name));
  // Validate the working-copy location before anything is created on disk.
  const checkWorkRoot = (dir: string) => {
    for (const p of protectedDirs) {
      if (inside(p, dir) || inside(dir, p)) throw new Error(`refusing to work in ${dir}: it overlaps the protected source ${p}`);
    }
    if (inside(dir, outDir)) throw new Error('--out must not be inside the working copy');
  };
  let workRoot: string;
  if (o.workRoot) {
    workRoot = resolve(o.workRoot);
    checkWorkRoot(workRoot);
    if (existsSync(workRoot) && readdirSync(workRoot).length) throw new Error(`--workdir ${workRoot} must be empty or not exist`);
    mkdirSync(workRoot, { recursive: true });
  } else {
    checkWorkRoot(join(tmpdir(), `pts-fix-${name}-x`));
    workRoot = mkdtempSync(join(tmpdir(), `pts-fix-${name}-`));
  }

  const originalDir = join(workRoot, 'original');
  const appDir = join(workRoot, 'app');
  const filter = (s: string) => !SKIP.has(basename(s));
  cpSync(srcDir, originalDir, { recursive: true, filter });
  cpSync(srcDir, appDir, { recursive: true, filter });
  const sourceHashBefore = hashTree(srcDir);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const logsDir = join(outDir, 'logs');
  mkdirSync(logsDir, { recursive: true });

  log(`\n▶ fix ${name}: runner ${o.runner.name} — ${o.runner.description}`);
  log(`  source (read-only): ${rel(srcDir)}`);
  log(`  working copy:       ${appDir}`);
  hub?.publish({ type: 'job-start', job: name, kind: 'fix', command: `playtestswarm fix ${name} --runner ${o.runner.name}` });
  hub?.publish({
    type: 'telemetry',
    slot: 'nexus-auto',
    status: o.runner.name === 'nexus-claude' || o.runner.name === 'nexus-codex' ? 'running' : o.runner.name,
    label: o.runner.name.startsWith('nexus-') ? `Waiting for the swarm; then ${o.runner.description}` : `${o.runner.name} runner — ${o.runner.description}. No Nexus Auto / model calls are made.`,
    data: { runner: o.runner.name },
  });

  let server: StaticServer | undefined;
  const servers: StaticServer[] = [];
  const makeJob = async (): Promise<Job> => {
    if (o.source.kind === 'web') {
      server ??= await serveStatic(appDir);
      if (!servers.includes(server)) servers.push(server);
      return { name, target: { kind: 'web', name, url: server.url, sourceDir: appDir }, sourceDir: appDir, rerun: `playtestswarm fix (re-run by the harness)` };
    }
    const module = join(appDir, basename(o.source.module));
    return { name, target: { kind: 'idroid-replay', name, module }, appModule: module, rerun: `playtestswarm fix (re-run by the harness)` };
  };
  const reproEnv = o.source.kind === 'web' ? { appDir } : { appModule: join(appDir, basename(o.source.module)) };

  try {
    // ① swarm on the untouched copy
    const beforeDir = join(outDir, 'before');
    const before = await execute(await makeJob(), c, { outDir: beforeDir, promptRoot: appDir, reproPath: join(beforeDir, 'repro.spec.ts'), label: `${name} · before`, runId: `${name}-before` });
    const beforeSummary = summarise(before);
    const swarmBeforeMs = Date.now() - t0;
    const summary: FixSummary = {
      tool: 'playtestswarm fix',
      version: '0.2.0',
      target: name,
      kind: o.source.kind,
      source: srcDir,
      workDir: appDir,
      outDir,
      runner: { name: o.runner.name, description: o.runner.description },
      status: 'already-clean',
      verified: { reproPassAfter: false, swarmCleanAfter: beforeSummary.faults.length === 0, reproFailedBefore: false, sourceUntouched: true },
      timings: { totalMs: 0, swarmBeforeMs, runnerMs: 0, verifyMs: 0 },
      before: { swarm: beforeSummary },
      iterations: [],
      diff: { files: [], added: 0, removed: 0, patchPath: join(outDir, 'fix.diff') },
      startedAt,
    };
    const finish = async (status: FixSummary['status']) => {
      summary.status = status;
      const d = await diffTrees(workRoot, 'original', 'app', join(outDir, 'fix.diff'));
      const { patch, ...rest } = d;
      summary.diff = rest;
      const after = hashTree(srcDir);
      summary.verified.sourceUntouched = JSON.stringify(after) === JSON.stringify(sourceHashBefore);
      summary.timings.totalMs = Date.now() - t0;
      writeFileSync(join(outDir, 'fix-summary.json'), redact(JSON.stringify(summary, null, 2)));
      writeFileSync(join(outDir, 'fix-report.html'), redact(await buildFixReportHtml(summary, patch)));
      if (hub) {
        hub.artifact('fix-report.html', join(outDir, 'fix-report.html'), name);
        hub.artifact('fix-summary.json', join(outDir, 'fix-summary.json'), name);
        hub.artifact('fix.diff', join(outDir, 'fix.diff'), name);
      }
      log(`  diff: ${d.files.map((f) => `${f.file} +${f.added}/-${f.removed}`).join(', ') || '(no changes)'}`);
      log(`  source untouched: ${summary.verified.sourceUntouched ? 'yes' : 'NO'}`);
      log(`  ■ ${status} in ${(summary.timings.totalMs / 1000).toFixed(1)}s → ${rel(join(outDir, 'fix-report.html'))}`);
      hub?.publish({ type: 'job-end', job: name, ok: status === 'fixed' || status === 'already-clean', summary: `${status} in ${(summary.timings.totalMs / 1000).toFixed(1)}s` });
      return summary;
    };
    if (!beforeSummary.faults.length) {
      log('  no faults found — nothing to fix');
      return await finish('already-clean');
    }

    // ② the generated repro must fail on the buggy copy
    hub?.publish({ type: 'phase', job: name, phase: 'repro before fix', status: 'running', detail: 'playwright test repro.spec.ts (expect FAIL)' });
    const reproBefore = await runRepro(beforeDir, { logPath: join(logsDir, 'repro-before.log'), ...reproEnv });
    summary.before.repro = reproBefore;
    summary.verified.reproFailedBefore = reproBefore.failed > 0;
    log(`  repro before fix: ${reproBefore.passed} passed, ${reproBefore.failed} failed (expected: failures)`);
    hub?.publish({
      type: 'phase',
      job: name,
      phase: 'repro before fix',
      status: reproBefore.failed > 0 ? 'fail' : 'info',
      detail: `${reproBefore.failed} failing / ${reproBefore.passed} passing — the bugs reproduce`,
    });

    // ③④ fix → verify, up to maxIterations
    let current = before;
    let currentSummary = beforeSummary;
    const maxIt = Math.max(1, o.maxIterations ?? 2);
    for (let i = 1; i <= maxIt; i++) {
      const fixPrompt = readFileSync(current.paths.prompt, 'utf8');
      const promptPath = join(outDir, `prompt-${i}.md`);
      const prompt = runnerPrompt(fixPrompt, appDir, i, i > 1 ? currentSummary : undefined);
      writeFileSync(promptPath, prompt);
      hub?.artifact(`prompt-${i}.md`, promptPath, name);
      hub?.publish({ type: 'phase', job: name, phase: `fix #${i} · ${o.runner.name}`, status: 'running', detail: o.runner.description });
      if (o.runner.name === 'nexus-claude' || o.runner.name === 'nexus-codex') hub?.publish({ type: 'telemetry', slot: 'nexus-auto', status: 'running', label: `${o.runner.name} via Nexus (iteration ${i})…`, data: { runner: o.runner.name } });
      log(`  fix #${i}: ${o.runner.name}…`);
      const rr = await o.runner.run({ target: name, workDir: appDir, promptPath, prompt, reproPath: join(beforeDir, 'repro.spec.ts'), iteration: i, logDir: logsDir, timeoutMs: o.runnerTimeoutMs ?? 15 * 60_000, log });
      summary.timings.runnerMs += rr.durationMs;
      log(`  fix #${i}: ${rr.ok ? 'ok' : 'FAILED'} — ${rr.summary} (${(rr.durationMs / 1000).toFixed(1)}s)`);
      hub?.publish({ type: 'phase', job: name, phase: `fix #${i} · ${o.runner.name}`, status: rr.ok ? 'pass' : 'fail', detail: `${rr.summary} · ${(rr.durationMs / 1000).toFixed(1)}s` });
      hub?.publish({
        type: 'telemetry',
        slot: 'nexus-auto',
        status: rr.telemetryStatus,
        label:
          rr.telemetryStatus === 'live'
            ? `Reported by ${o.runner.name} (Nexus) for iteration ${i}`
            : rr.telemetryStatus === 'error'
              ? `Runner error: ${rr.summary}`
              : `${o.runner.name} runner — no Nexus Auto / model telemetry exists for this run`,
        data: rr.telemetry,
      });
      if (rr.logPath) hub?.artifact(`runner log #${i}`, rr.logPath, name);
      const iteration: FixIteration = {
        iteration: i,
        runner: { ...(({ logPath: _l, ...x }) => x)(rr), log: rr.logPath ? relative(outDir, rr.logPath) : undefined },
        repro: { ok: false, passed: 0, failed: 0, skipped: 0, durationMs: 0, tests: [], logPath: '' },
        swarm: currentSummary,
      };
      summary.iterations.push(iteration);
      if (!rr.ok) return await finish('runner-failed');

      const tv = Date.now();
      hub?.publish({ type: 'phase', job: name, phase: `repro after fix #${i}`, status: 'running', detail: 'playwright test repro.spec.ts (expect PASS)' });
      iteration.repro = await runRepro(beforeDir, { logPath: join(logsDir, `repro-after-${i}.log`), ...reproEnv });
      log(`  repro after fix #${i}: ${iteration.repro.passed} passed, ${iteration.repro.failed} failed`);
      hub?.publish({ type: 'phase', job: name, phase: `repro after fix #${i}`, status: iteration.repro.ok ? 'pass' : 'fail', detail: `${iteration.repro.passed} passing / ${iteration.repro.failed} failing` });

      const afterDir = join(outDir, i === 1 ? 'after' : `after-${i}`);
      current = await execute(await makeJob(), c, { outDir: afterDir, promptRoot: appDir, reproPath: join(afterDir, 'repro.spec.ts'), label: `${name} · after #${i}`, runId: `${name}-after-${i}` });
      currentSummary = summarise(current);
      iteration.swarm = currentSummary;
      summary.timings.verifyMs += Date.now() - tv;
      summary.verified.reproPassAfter = iteration.repro.ok;
      // Sessions that stopped on an error did not check the fix.
      const swarmClean = currentSummary.faults.length === 0 && erroredSessions(current.result).length === 0;
      summary.verified.swarmCleanAfter = swarmClean;
      hub?.publish({
        type: 'phase',
        job: name,
        phase: `swarm re-run #${i}`,
        status: swarmClean ? 'pass' : 'fail',
        detail: `${currentSummary.faults.length} fault(s) after the fix (before: ${beforeSummary.faults.length})`,
      });
      if (iteration.repro.ok && swarmClean) return await finish('fixed');
    }
    return await finish('not-fixed');
  } finally {
    await Promise.all(servers.map((s) => s.close()));
    if (o.cleanup) rmSync(workRoot, { recursive: true, force: true });
  }
}
