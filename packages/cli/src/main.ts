#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { serveStatic, type StaticServer } from '@playtest-swarm/sandbox-core';
import { PERSONA_NAMES, type RecordedFlow, type SwarmPersonaName } from '@playtest-swarm/swarm-engine';
import { LiveHub, startLiveServer, type LiveServer } from '@playtest-swarm/live-dashboard';
import { DEMO_TARGETS, EXAMPLES, execute, log, readJson, rel, type Common, type Expected, type Job } from './pipeline.js';
import { runFixLoop, type FixSource } from './fix.js';
import { createRunner, DEFAULT_NEXUS_SETTINGS, RUNNER_NAMES, redact, type RunnerName } from './runners.js';

export { REPO_ROOT } from './pipeline.js';

const VERSION = '0.2.0';

const HELP = `playtestswarm ${VERSION} — persona-driven playtest swarm with deterministic fault detection

Usage:
  playtestswarm demo [--target all|neon-jumper|vibe-checkout|idroid-mock-app] [options] [--live]
  playtestswarm run  (--url <url> | --app <dir> | --mobile-replay <app.mjs> | --adb <package> | --idroid-device) [options] [--live]
  playtestswarm fix  (--target <demo> | --app <dir> | --mobile-replay <app.mjs>) [--runner nexus-codex|nexus-claude|command|mock] [options] [--live]
  playtestswarm live [--port 4777] [--target <demo>] [--fix <demo>] [--runner mock]
  playtestswarm --version | --help

Targets (run):
  --url <url>              Web app / HTML5 game already served somewhere
  --app <dir>              Serve a local directory (index.html) on 127.0.0.1 and test it
  --mobile-replay <mjs>    IDroidBridgeSandbox Deterministic Replay Sandbox (no device needed)
  --flow <json>            With --mobile-replay: replay a recorded flow instead of running the swarm
  --adb <package>          Real Android device / emulator / Redroid over ADB (--serial, --activity)
  --idroid-device          iOS apps inside iDroid on an Android host over ADB (--serial)

Options:
  --name <name>            Name used for the output folder (default: derived from target)
  --out <dir>              Output root (default: ./playtest-out)
  --personas <list>        Comma list of ${PERSONA_NAMES.join(', ')}
  --steps <n>              Actions per persona session (default 40)
  --seed <n>               Swarm seed (default 1337)
  --offline-heuristic      Never call a model; deterministic heuristic personas
  --model-every <n>        In model mode, consult the model every n steps (default 1)
  --no-minimize            Skip delta-debugging of repro sequences
  --no-video               Skip replay.mp4
  --expect <json>          Verify an expected-faults.json catalogue (exit 2 if a fault is missing)
  --fail-on-fault          Exit 1 when any fault is found

Live Swarm Dashboard (local HTTP + SSE, bound to 127.0.0.1):
  --live                   Stream frames, actions, lanes and faults to the dashboard while running
  --live-port <n>          Dashboard port (default 4777; 0 = any free port)
  --live-hold <seconds>    Keep the dashboard up this long after the run (default 0; live: forever)
  live --target <demo>     Start a demo swarm immediately; the browser can trigger more runs
  live --fix <demo>        Start a fix loop immediately (runner from --runner, default mock)

Fix loop (fix): swarm → repro.spec.ts + fix-prompt.md → runner edits a COPY → repro.spec.ts must
pass and the swarm must report 0 faults → fix-report.html, fix-summary.json, fix.diff
  --runner <name>          ${RUNNER_NAMES.join(' | ')} (default nexus-claude)
  --nexus-settings <file>  Isolated Claude Code settings (default ${DEFAULT_NEXUS_SETTINGS});
                           ~/.claude/settings.json is refused
  --claude-bin <path>      claude executable (default: claude on PATH)
  --nexus-codex-home <dir>  Isolated CODEX_HOME (PTS_NEXUS_CODEX_HOME or ~/.nexus-playtest-codex);
                           ~/.codex and descendants are refused
  --codex-model <id>       Optional -m passed to codex
  --claude-model <id>      Optional --model passed to claude
  --runner-cmd <cmd>       Shell command for --runner command (env: PTS_FIX_PROMPT, PTS_WORKDIR, PTS_REPRO)
  --mock-patch <json>      Patch file for --runner mock (default: packages/cli/fixtures/mock-fixes/<target>.json)
  --max-iterations <n>     Fix → verify rounds (default 2)
  --runner-timeout <s>     Per-iteration runner timeout (default 900)
  --workdir <dir>          Working copy location (default: fresh dir under the OS temp dir)
  --cleanup                Delete the working copy afterwards

Model mode (OpenAI-compatible, used unless --offline-heuristic):
  FIREWORKS_API_KEY, NEXUS_BASE_URL (default https://api.fireworks.ai/inference/v1), PLAYTEST_MODEL
`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function demoJob(name: string, servers: StaticServer[]): Promise<Job> {
  if (!DEMO_TARGETS.includes(name)) throw new Error(`unknown demo target ${name} (choose ${DEMO_TARGETS.join(', ')})`);
  const dir = join(EXAMPLES, name);
  const expected = readJson<Expected>(join(dir, 'expected-faults.json'));
  const rerun = `npx playtestswarm demo --target ${name} --offline-heuristic`;
  if (name === 'idroid-mock-app') {
    const module = join(dir, 'app.mjs');
    return { name, target: { kind: 'idroid-replay', name, module }, appModule: module, expected, rerun };
  }
  const srv = await serveStatic(dir);
  servers.push(srv);
  return { name, target: { kind: 'web', name, url: srv.url, sourceDir: dir }, sourceDir: dir, expected, rerun };
}

function demoSource(name: string): FixSource {
  if (!DEMO_TARGETS.includes(name)) throw new Error(`unknown demo target ${name} (choose ${DEMO_TARGETS.join(', ')})`);
  return name === 'idroid-mock-app' ? { kind: 'mobile-replay', name, module: join(EXAMPLES, name, 'app.mjs') } : { kind: 'web', name, dir: join(EXAMPLES, name) };
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      target: { type: 'string' },
      url: { type: 'string' },
      app: { type: 'string' },
      'mobile-replay': { type: 'string' },
      flow: { type: 'string' },
      adb: { type: 'string' },
      activity: { type: 'string' },
      serial: { type: 'string' },
      'idroid-device': { type: 'boolean' },
      name: { type: 'string' },
      out: { type: 'string', default: 'playtest-out' },
      personas: { type: 'string' },
      steps: { type: 'string', default: '40' },
      seed: { type: 'string', default: '1337' },
      'offline-heuristic': { type: 'boolean', default: false },
      'model-every': { type: 'string', default: '1' },
      'no-minimize': { type: 'boolean', default: false },
      'no-video': { type: 'boolean', default: false },
      expect: { type: 'string' },
      'fail-on-fault': { type: 'boolean', default: false },
      live: { type: 'boolean', default: false },
      'live-port': { type: 'string', default: '4777' },
      'live-hold': { type: 'string', default: '0' },
      port: { type: 'string' },
      fix: { type: 'string' },
      runner: { type: 'string' },
      'runner-cmd': { type: 'string' },
      'mock-patch': { type: 'string' },
      'nexus-settings': { type: 'string' },
      'nexus-codex-home': { type: 'string' },
      'codex-model': { type: 'string' },
      'claude-bin': { type: 'string' },
      'claude-model': { type: 'string' },
      'max-iterations': { type: 'string', default: '2' },
      'runner-timeout': { type: 'string', default: '900' },
      workdir: { type: 'string' },
      cleanup: { type: 'boolean', default: false },
    },
  });
  if (values.version) {
    log(VERSION);
    return 0;
  }
  const cmd = positionals[0];
  if (values.help || !cmd || !['demo', 'run', 'fix', 'live'].includes(cmd)) {
    log(HELP);
    return values.help ? 0 : 64;
  }
  const personas = values.personas?.split(',').map((p) => p.trim()) as SwarmPersonaName[] | undefined;
  for (const p of personas ?? []) if (!PERSONA_NAMES.includes(p)) throw new Error(`unknown persona ${p}`);
  const common: Common = {
    out: values.out!,
    steps: Number(values.steps),
    seed: Number(values.seed),
    personas,
    offline: values['offline-heuristic']!,
    modelEvery: Math.max(1, Number(values['model-every'])),
    minimize: !values['no-minimize'],
    video: !values['no-video'],
  };
  const runnerName = (values.runner ?? (cmd === 'live' ? 'mock' : 'nexus-claude')) as RunnerName;
  if (!RUNNER_NAMES.includes(runnerName)) throw new Error(`unknown runner ${runnerName} (choose ${RUNNER_NAMES.join(', ')})`);
  const makeRunner = () =>
    createRunner({
      runner: runnerName,
      runnerCmd: values['runner-cmd'],
      mockPatch: values['mock-patch'] ? resolve(values['mock-patch']) : undefined,
      nexusSettings: values['nexus-settings'],
      nexusCodexHome: values['nexus-codex-home'],
      claudeBin: values['claude-bin'],
      model: runnerName === 'nexus-codex' ? values['codex-model'] : values['claude-model'],
    });
  const fixOpts = {
    maxIterations: Number(values['max-iterations']),
    runnerTimeoutMs: Number(values['runner-timeout']) * 1000,
    cleanup: values.cleanup,
    protectedDirs: [EXAMPLES],
  };

  const servers: StaticServer[] = [];
  let live: LiveServer | undefined;
  const startLive = async (extra: Parameters<typeof startLiveServer>[0] extends infer T ? Partial<T> : never = {}) => {
    const hub = new LiveHub();
    common.hub = hub;
    live = await startLiveServer({ hub, port: Number(values.port ?? values['live-port']), ...extra });
    log(`● Live Swarm Dashboard: ${live.url}`);
    return hub;
  };

  try {
    /* ---------------------------------------------------------------- live */
    if (cmd === 'live') {
      let n = 0;
      const triggerTargets = [...DEMO_TARGETS, ...DEMO_TARGETS.map((t) => `fix:${t}`)];
      const runOne = async (target: string) => {
        n++;
        if (target.startsWith('fix:')) {
          const name = target.slice(4);
          await runFixLoop({ ...fixOpts, source: demoSource(name), common, runner: makeRunner(), outDir: resolve(common.out, 'live', `fix-${name}-${n}`) });
          return;
        }
        const srv: StaticServer[] = [];
        try {
          const job = await demoJob(target, srv);
          common.hub?.publish({ type: 'job-start', job: target, kind: 'demo', command: `playtestswarm demo --target ${target}` });
          const { result, verification } = await execute(job, common, { outDir: resolve(common.out, 'live', `${target}-${n}`), runId: `${target}-${n}` });
          common.hub?.publish({ type: 'job-end', job: target, ok: !verification?.missing.length, summary: `${result.faults.length} faults${verification ? `, ${verification.matched.length}/${job.expected!.expected.length} planted bugs caught` : ''}` });
        } finally {
          await Promise.all(srv.map((s) => s.close()));
        }
      };
      await startLive({ triggerTargets, onTrigger: (r) => runOne(r.target) });
      if (values.fix) await runOne(`fix:${values.fix}`);
      else if (values.target) await runOne(values.target);
      log('  (Ctrl-C to stop)');
      await new Promise<void>((r) => {
        process.once('SIGINT', () => r());
        process.once('SIGTERM', () => r());
      });
      return 0;
    }

    if (values.live) await startLive();
    const hold = async () => {
      const s = Number(values['live-hold']);
      if (live && s > 0) {
        log(`● dashboard stays up for ${s}s: ${live.url}`);
        await sleep(s * 1000);
      }
    };

    /* ---------------------------------------------------------------- fix */
    if (cmd === 'fix') {
      let source: FixSource;
      if (values.target) source = demoSource(values.target);
      else if (values.app) {
        const dir = resolve(values.app);
        if (!existsSync(join(dir, 'index.html'))) throw new Error(`${dir} has no index.html`);
        source = { kind: 'web', name: values.name ?? basename(dir), dir };
      } else if (values['mobile-replay']) {
        const module = resolve(values['mobile-replay']);
        source = { kind: 'mobile-replay', name: values.name ?? basename(resolve(module, '..')), module };
      } else {
        log(HELP);
        return 64;
      }
      const s = await runFixLoop({ ...fixOpts, source, common, runner: makeRunner(), workRoot: values.workdir, outDir: values.name && values.target ? resolve(common.out, 'fix', values.name) : undefined });
      await hold();
      return s.status === 'fixed' || s.status === 'already-clean' ? 0 : 1;
    }

    /* ---------------------------------------------------------------- demo / run */
    const jobs: Job[] = [];
    if (cmd === 'demo') {
      const wanted = !values.target || values.target === 'all' ? DEMO_TARGETS : values.target.split(',');
      for (const name of wanted) jobs.push(await demoJob(name, servers));
    } else {
      const expected = values.expect ? readJson<Expected>(resolve(values.expect)) : undefined;
      const flags = process.argv.slice(2).filter((a) => a !== 'run').join(' ');
      const rerun = `npx playtestswarm run ${flags}`;
      if (values.url) {
        const name = values.name ?? new URL(values.url).host.replace(/[^\w.-]/g, '_');
        jobs.push({ name, target: { kind: 'web', name, url: values.url }, expected, rerun });
      } else if (values.app) {
        const dir = resolve(values.app);
        if (!existsSync(join(dir, 'index.html'))) throw new Error(`${dir} has no index.html`);
        const srv = await serveStatic(dir);
        servers.push(srv);
        const name = values.name ?? dir.split('/').pop()!;
        jobs.push({ name, target: { kind: 'web', name, url: srv.url, sourceDir: dir }, sourceDir: dir, expected, rerun });
      } else if (values['mobile-replay']) {
        const module = resolve(values['mobile-replay']);
        const flow = values.flow ? readJson<RecordedFlow>(resolve(values.flow)) : undefined;
        const name = values.name ?? `${module.split('/').slice(-2, -1)[0]}${flow ? `-flow-${flow.name}` : ''}`;
        jobs.push({ name, target: { kind: 'idroid-replay', name, module }, appModule: module, flow, expected, rerun });
      } else if (values.adb) {
        const name = values.name ?? values.adb;
        jobs.push({ name, target: { kind: 'adb', name, package: values.adb, activity: values.activity, serial: values.serial }, expected, rerun });
      } else if (values['idroid-device']) {
        const name = values.name ?? 'idroid-device';
        jobs.push({ name, target: { kind: 'idroid-device', name, serial: values.serial }, expected, rerun });
      } else {
        log(HELP);
        return 64;
      }
    }
    let missing = 0;
    let faults = 0;
    const summary: string[] = [];
    for (const job of jobs) {
      common.hub?.publish({ type: 'job-start', job: job.name, kind: cmd, command: `playtestswarm ${cmd} ${job.name}` });
      const { result, paths, verification } = await execute(job, common);
      faults += result.faults.length;
      missing += verification?.missing.length ?? 0;
      const line = `${job.name}: ${result.faults.length} faults${verification ? `, ${verification.matched.length}/${verification.matched.length + verification.missing.length} expected caught` : ''}`;
      common.hub?.publish({ type: 'job-end', job: job.name, ok: !verification?.missing.length, summary: line });
      summary.push(`${line} → ${rel(paths.report)}`);
    }
    log(`\n■ summary\n  ${summary.join('\n  ')}`);
    await hold();
    if (missing > 0) return 2;
    if (values['fail-on-fault'] && faults > 0) return 1;
    return 0;
  } finally {
    await Promise.all(servers.map((s) => s.close()));
    await live?.close();
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    const err = e as Error;
    process.stderr.write(redact(`playtestswarm: ${(process.env.PTS_DEBUG && err.stack) || err.message || String(e)}\n`));
    process.exit(1);
  },
);
