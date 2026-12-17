import { spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Pluggable fix runners for `playtestswarm fix`.
 *
 *   nexus-claude  Claude Code routed through Fireworks Nexus Auto. Always started with an
 *                 explicit, isolated `--settings` file; the user's ~/.claude/settings.json is
 *                 never written and is refused as a settings path.
 *   command       Any shell command (another coding agent, a patch script…).
 *   mock          Applies a scripted, reviewed patch. For offline CI and tests — clearly
 *                 reported as `mock`, never as model output.
 */

export type RunnerName = 'nexus-codex' | 'nexus-claude' | 'command' | 'mock';
export const RUNNER_NAMES: RunnerName[] = ['nexus-codex', 'nexus-claude', 'command', 'mock'];
export const NEXUS_PLAYTEST_CODEX_HOME = join(homedir(), '.nexus-playtest-codex');

/** Isolated settings file written by `nexus claude on --settings-path …`. */
export const NEXUS_PLAYTEST_HOME = join(homedir(), '.nexus-playtest-claude');
export const DEFAULT_NEXUS_SETTINGS = join(NEXUS_PLAYTEST_HOME, 'settings.json');

export interface FixContext {
  /** Target / job name (e.g. vibe-checkout). */
  target: string;
  /** Working copy of the app; the runner's cwd and the only directory it may edit. */
  workDir: string;
  /** Runner-ready prompt (task wrapper + fix-prompt.md). */
  promptPath: string;
  prompt: string;
  /** The generated repro.spec.ts (read-only for the runner). */
  reproPath: string;
  iteration: number;
  /** Directory for runner logs. */
  logDir: string;
  timeoutMs: number;
  log: (s: string) => void;
}

export type TelemetryValue = string | number | boolean;

export interface FixRunnerResult {
  ok: boolean;
  summary: string;
  durationMs: number;
  /** `mock` / `command`: no model telemetry exists. `live`: numbers reported by the agent. */
  telemetryStatus: 'mock' | 'command' | 'live' | 'error';
  telemetry: Record<string, TelemetryValue>;
  logPath?: string;
}

export interface FixRunner {
  readonly name: RunnerName;
  readonly description: string;
  run(ctx: FixContext): Promise<FixRunnerResult>;
}

/* ------------------------------------------------------------------------------ helpers */

export interface ProcResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export function runProc(cmd: string, args: string[], o: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number } = {}): Promise<ProcResult> {
  return new Promise((res) => {
    const t0 = Date.now();
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const timer = o.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGTERM');
          setTimeout(() => child.kill('SIGKILL'), 3000).unref();
        }, o.timeoutMs)
      : undefined;
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.stderr.on('data', (b: Buffer) => err.push(b));
    child.on('error', (e) => {
      err.push(Buffer.from(String(e)));
    });
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      res({ code, signal, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timedOut, durationMs: Date.now() - t0 });
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(o.input ?? '');
  });
}

/** Mask anything that looks like a credential before it reaches a log, report or dashboard. */
export function redact(s: string): string {
  return s
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]')
    .replace(/\b(?:[\w-]+\.)+(?:internal|local|lan|corp)\b/gi, '[REDACTED_HOST]')
    .replace(/\b(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)\b/g, '[REDACTED_HOST]')
    .replace(/\b(fw|sk|sk-ant|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{12,}/g, '$1_[REDACTED]')
    .replace(/(authorization|x-api-key|api[_-]?key|token|secret|password)(["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^\s"',}]{8,}/gi, '$1$2[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]{12,}=*/g, 'Bearer [REDACTED]');
}

const insideDir = (dir: string, p: string) => {
  const r = relative(dir, p);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};

/* ------------------------------------------------------------------------------ mock */

export interface MockPatch {
  target?: string;
  description?: string;
  edits: { file: string; find: string; replace: string; note?: string }[];
}

const HERE = dirname(fileURLToPath(import.meta.url));
/** packages/cli/fixtures/mock-fixes (dist/src → ../../fixtures). */
export const MOCK_FIX_DIR = resolve(HERE, '../../fixtures/mock-fixes');

export class MockFixRunner implements FixRunner {
  readonly name = 'mock' as const;
  readonly description = 'scripted reference patch (offline CI; no model involved)';
  constructor(private readonly opts: { patchFile?: string; patchDir?: string } = {}) {}

  async run(ctx: FixContext): Promise<FixRunnerResult> {
    const t0 = Date.now();
    const file = this.opts.patchFile ?? join(this.opts.patchDir ?? MOCK_FIX_DIR, `${ctx.target}.json`);
    if (!existsSync(file)) {
      return { ok: false, summary: `no mock patch for ${ctx.target} (${file})`, durationMs: Date.now() - t0, telemetryStatus: 'mock', telemetry: { patch: 'missing' } };
    }
    const patch = JSON.parse(readFileSync(file, 'utf8')) as MockPatch;
    const applied: string[] = [];
    const skipped: string[] = [];
    for (const e of patch.edits) {
      const target = resolve(ctx.workDir, normalize(e.file));
      if (!insideDir(ctx.workDir, target)) throw new Error(`mock patch escapes the work dir: ${e.file}`);
      const src = existsSync(target) ? readFileSync(target, 'utf8') : '';
      if (!src.includes(e.find)) {
        // Already applied in an earlier iteration, or the code moved.
        skipped.push(`${e.file}: ${e.note ?? 'edit'}`);
        continue;
      }
      writeFileSync(target, src.replace(e.find, e.replace));
      applied.push(`${e.file}: ${e.note ?? 'edit'}`);
      ctx.log(`    mock: ${e.file} — ${e.note ?? 'edit'}`);
    }
    const logPath = join(ctx.logDir, `runner-mock-${ctx.iteration}.log`);
    writeFileSync(logPath, [`patch: ${file}`, ...applied.map((a) => `applied ${a}`), ...skipped.map((s) => `skipped ${s}`)].join('\n') + '\n');
    return {
      ok: applied.length > 0 || skipped.length === patch.edits.length,
      summary: `applied ${applied.length}/${patch.edits.length} scripted edit(s)${skipped.length ? `, ${skipped.length} already present/not found` : ''}`,
      durationMs: Date.now() - t0,
      telemetryStatus: 'mock',
      telemetry: { runner: 'mock', 'model calls': 0, edits: applied.length },
      logPath,
    };
  }
}

/* ------------------------------------------------------------------------------ command */

export class CommandFixRunner implements FixRunner {
  readonly name = 'command' as const;
  readonly description: string;
  constructor(private readonly command: string) {
    if (!command.trim()) throw new Error('--runner command needs --runner-cmd "<shell command>"');
    this.description = `shell command: ${command}`;
  }

  async run(ctx: FixContext): Promise<FixRunnerResult> {
    const env = { ...process.env, PTS_FIX_PROMPT: ctx.promptPath, PTS_WORKDIR: ctx.workDir, PTS_REPRO: ctx.reproPath, PTS_TARGET: ctx.target, PTS_ITERATION: String(ctx.iteration) };
    const r = await runProc('/bin/sh', ['-c', this.command], { cwd: ctx.workDir, env, input: ctx.prompt, timeoutMs: ctx.timeoutMs });
    const logPath = join(ctx.logDir, `runner-command-${ctx.iteration}.log`);
    writeFileSync(logPath, redact(`$ ${this.command}\nexit ${r.code}${r.timedOut ? ' (timed out)' : ''}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}\n`));
    return {
      ok: r.code === 0 && !r.timedOut,
      summary: r.timedOut ? `timed out after ${ctx.timeoutMs} ms` : `exit ${r.code}`,
      durationMs: r.durationMs,
      telemetryStatus: 'command',
      telemetry: { runner: 'command', exit: r.code ?? -1 },
      logPath,
    };
  }
}

/* ------------------------------------------------------------------------------ nexus claude */

export interface NexusClaudeOptions {
  /** Isolated settings file (default ~/.nexus-playtest-claude/settings.json). */
  settingsPath?: string;
  claudeBin?: string;
  model?: string;
  maxBudgetUsd?: number;
  /** Home directory used to recognise the user's global settings (tests). */
  home?: string;
}

/** Refuse anything that would point Claude Code at the user's global settings file. */
export function assertIsolatedSettings(settingsPath: string, home = homedir()): string {
  const abs = resolve(settingsPath);
  const globalSettings = resolve(home, '.claude', 'settings.json');
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  if (abs === globalSettings || real(abs) === real(globalSettings) || insideDir(resolve(home, '.claude'), abs)) {
    throw new Error(`refusing to use ${abs}: the nexus-claude runner must use an isolated settings file, never ~/.claude/`);
  }
  return abs;
}

export function buildClaudeArgs(ctx: Pick<FixContext, 'workDir'>, settingsPath: string, o: Pick<NexusClaudeOptions, 'model' | 'maxBudgetUsd'> = {}): string[] {
  const args = [
    '-p',
    '--settings',
    settingsPath,
    // Only the isolated --settings file (plus the work copy's own project settings, of which
    // there are none) is loaded; ~/.claude/settings.json is neither read nor written.
    '--setting-sources',
    'project,local',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--output-format',
    'json',
    '--permission-mode',
    'acceptEdits',
    '--allowedTools',
    'Read,Edit,MultiEdit,Write,Glob,Grep',
    '--add-dir',
    ctx.workDir,
  ];
  if (o.model) args.push('--model', o.model);
  if (o.maxBudgetUsd) args.push('--max-budget-usd', String(o.maxBudgetUsd));
  return args;
}

interface ClaudeJson {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  duration_ms?: number;
  duration_api_ms?: number;
  num_turns?: number;
  result?: string;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  modelUsage?: Record<string, unknown>;
}

export function parseClaudeJson(stdout: string): ClaudeJson | undefined {
  const t = stdout.trim();
  for (const cand of [t, t.slice(t.lastIndexOf('\n{') + 1)]) {
    try {
      const j = JSON.parse(cand) as ClaudeJson | ClaudeJson[];
      return Array.isArray(j) ? j.findLast((x) => x.type === 'result') : j;
    } catch {
      /* try next */
    }
  }
  return undefined;
}

export class NexusClaudeFixRunner implements FixRunner {
  readonly name = 'nexus-claude' as const;
  readonly description: string;
  readonly settingsPath: string;
  constructor(private readonly o: NexusClaudeOptions = {}) {
    this.settingsPath = assertIsolatedSettings(o.settingsPath ?? DEFAULT_NEXUS_SETTINGS, o.home);
    this.description = `claude -p --settings ${this.settingsPath} (Nexus Auto)`;
  }

  async run(ctx: FixContext): Promise<FixRunnerResult> {
    if (!existsSync(this.settingsPath)) {
      return {
        ok: false,
        summary: `isolated settings ${this.settingsPath} not found — run: NEXUS_CLAUDE_KEY_HELPER=1 nexus claude on --settings-path ${this.settingsPath} --data-dir ${join(dirname(this.settingsPath), 'data')} --non-interactive`,
        durationMs: 0,
        telemetryStatus: 'error',
        telemetry: { runner: 'nexus-claude', error: 'settings missing' },
      };
    }
    const args = buildClaudeArgs(ctx, this.settingsPath, this.o);
    ctx.log(`    $ ${this.o.claudeBin ?? 'claude'} ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')} < ${relative(process.cwd(), ctx.promptPath)}`);
    const r = await runProc(this.o.claudeBin ?? 'claude', args, { cwd: ctx.workDir, input: ctx.prompt, timeoutMs: ctx.timeoutMs });
    const logPath = join(ctx.logDir, `runner-nexus-claude-${ctx.iteration}.log`);
    writeFileSync(logPath, redact(`$ claude ${args.join(' ')}\nexit ${r.code}${r.timedOut ? ' (timed out)' : ''} in ${r.durationMs} ms\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}\n`));
    const j = parseClaudeJson(r.stdout);
    const telemetry: Record<string, TelemetryValue> = { runner: 'nexus-claude', settings: this.settingsPath, 'wall ms': r.durationMs };
    if (j) {
      if (j.duration_ms != null) telemetry['agent ms'] = j.duration_ms;
      if (j.duration_api_ms != null) telemetry['api ms'] = j.duration_api_ms;
      if (j.num_turns != null) telemetry.turns = j.num_turns;
      if (j.usage?.input_tokens != null) telemetry['input tokens'] = j.usage.input_tokens;
      if (j.usage?.output_tokens != null) telemetry['output tokens'] = j.usage.output_tokens;
      if (j.usage?.cache_read_input_tokens) telemetry['cache read tokens'] = j.usage.cache_read_input_tokens;
      if (j.total_cost_usd != null) telemetry['reported cost usd'] = Number(j.total_cost_usd.toFixed(4));
      if (j.modelUsage) telemetry.models = Object.keys(j.modelUsage).join(', ');
    }
    const ok = r.code === 0 && !r.timedOut && !!j && !j.is_error;
    const resultText = redact((j?.result ?? r.stderr ?? '').trim()).slice(0, 4000);
    if (resultText) writeFileSync(join(ctx.logDir, `runner-nexus-claude-${ctx.iteration}.result.md`), resultText + '\n');
    return {
      ok,
      summary: r.timedOut ? `timed out after ${ctx.timeoutMs} ms` : ok ? `claude finished in ${j?.num_turns ?? '?'} turns` : `claude exited ${r.code}${j?.subtype ? ` (${j.subtype})` : ''}: ${redact((r.stderr || j?.result || '').split('\n')[0] ?? '').slice(0, 200)}`,
      durationMs: r.durationMs,
      telemetryStatus: j ? 'live' : 'error',
      telemetry,
      logPath,
    };
  }
}

/** Resolve existing ancestors too: a symlink followed by a missing child is not safe. */
export function assertIsolatedCodexHome(codexHome: string, home = homedir()): string {
  const canonical = (p: string): string => {
    try { return realpathSync(p); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      const parent = dirname(p);
      if (parent === p) throw e;
      return join(canonical(parent), relative(parent, p));
    }
  };
  const abs = resolve(codexHome);
  const global = resolve(home, '.codex');
  const real = canonical(abs);
  if (insideDir(global, abs) || insideDir(canonical(global), real) || insideDir(canonical(global), canonical(join(abs, 'config.toml')))) {
    throw new Error(redact(`refusing ${abs}: nexus-codex requires an isolated CODEX_HOME, never ~/.codex or its descendants`));
  }
  return real;
}

export interface NexusCodexOptions { codexHome?: string; codexBin?: string; model?: string; home?: string }

export function buildCodexArgs(ctx: Pick<FixContext, 'workDir'>, lastMsgPath: string, o: Pick<NexusCodexOptions, 'model'> = {}): string[] {
  return ['exec', '-s', 'workspace-write', '-C', ctx.workDir, '--skip-git-repo-check', '--ephemeral', '--json', '-o', lastMsgPath, ...(o.model ? ['-m', o.model] : []), '-'];
}

export function parseCodexJsonl(stdout: string) {
  const telemetry: Record<string, TelemetryValue> = { turns: 0, items: 0 };
  const errors: string[] = [];
  let result = '';
  let completed = false;
  for (const line of stdout.split(/\r?\n/)) {
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object') continue;
    if (e.type === 'turn.completed') {
      completed = true;
      telemetry.turns = Number(telemetry.turns) + 1;
      for (const [key, label] of Object.entries({ input_tokens: 'input tokens', output_tokens: 'output tokens', cached_input_tokens: 'cache read tokens' })) {
        const n = e.usage?.[key];
        if (typeof n === 'number' && Number.isFinite(n) && n >= 0) telemetry[label] = Number(telemetry[label] ?? 0) + n;
      }
    }
    if (e.type === 'item.completed') {
      telemetry.items = Number(telemetry.items) + 1;
      if (e.item?.type === 'agent_message' && typeof e.item.text === 'string') result = redact(e.item.text);
      if (e.item?.type === 'error') errors.push(redact(String(e.item.message ?? 'item error')));
    }
    if (e.type === 'error' || e.type === 'turn.failed') errors.push(redact(String(e.message ?? e.error?.message ?? 'Codex turn failed')));
  }
  return { telemetry, errors, result, completed };
}

export class NexusCodexFixRunner implements FixRunner {
  readonly name = 'nexus-codex' as const;
  readonly description: string;
  readonly codexHome: string;
  constructor(private readonly o: NexusCodexOptions = {}) {
    this.codexHome = assertIsolatedCodexHome(o.codexHome ?? process.env.PTS_NEXUS_CODEX_HOME ?? NEXUS_PLAYTEST_CODEX_HOME, o.home);
    this.description = redact(`codex exec with isolated CODEX_HOME=${this.codexHome} (Fireworks Nexus)`);
  }
  async run(ctx: FixContext): Promise<FixRunnerResult> {
    assertIsolatedCodexHome(this.codexHome, this.o.home);
    const config = join(this.codexHome, 'config.toml');
    if (!existsSync(config)) return {
      ok: false, durationMs: 0, telemetryStatus: 'error', telemetry: { runner: this.name, error: 'config missing' },
      summary: redact(`isolated config missing — run: nexus codex on --config-path '${config.replaceAll("'", "'\\''")}' --data-dir '${join(this.codexHome, 'data').replaceAll("'", "'\\''")}'`),
    };
    // Raw -o output is private and temporary; only the redacted result becomes an artifact.
    const scratch = mkdtempSync(join(ctx.logDir, '.codex-last-'));
    const lastMsg = join(scratch, 'last.md');
    try {
      const args = buildCodexArgs(ctx, lastMsg, this.o);
      ctx.log(redact(`    codex exec (Fireworks Nexus, isolated CODEX_HOME=${this.codexHome})`));
      const r = await runProc(this.o.codexBin ?? join(homedir(), '.local/bin/codex'), args, { cwd: ctx.workDir, env: { ...process.env, CODEX_HOME: this.codexHome }, input: ctx.prompt, timeoutMs: ctx.timeoutMs });
      const j = parseCodexJsonl(r.stdout);
      const logPath = join(ctx.logDir, `runner-nexus-codex-${ctx.iteration}.log`);
      writeFileSync(logPath, redact(`exit ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`));
      const final = existsSync(lastMsg) ? readFileSync(lastMsg, 'utf8') : j.result;
      writeFileSync(join(ctx.logDir, `runner-nexus-codex-${ctx.iteration}.result.md`), redact(final) + '\n');
      const ok = r.code === 0 && !r.timedOut && j.completed && !j.errors.length;
      return { ok, durationMs: r.durationMs, telemetryStatus: ok ? 'live' : 'error',
        telemetry: { runner: this.name, 'wall ms': r.durationMs, ...j.telemetry }, logPath,
        summary: redact(r.timedOut ? `timed out after ${ctx.timeoutMs} ms` : ok ? `codex finished in ${j.telemetry.turns} turns` : `codex exited ${r.code}: ${j.errors.join('; ') || r.stderr || 'no completed turn'}`),
      };
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  }
}

export interface RunnerOptions {
  runner: RunnerName;
  runnerCmd?: string;
  mockPatch?: string;
  nexusSettings?: string;
  nexusCodexHome?: string;
  codexBin?: string;
  claudeBin?: string;
  model?: string;
  maxBudgetUsd?: number;
}

export function createRunner(o: RunnerOptions): FixRunner {
  switch (o.runner) {
    case 'nexus-codex':
      return new NexusCodexFixRunner({ codexHome: o.nexusCodexHome, codexBin: o.codexBin, model: o.model });
    case 'mock':
      return new MockFixRunner({ patchFile: o.mockPatch });
    case 'command':
      return new CommandFixRunner(o.runnerCmd ?? '');
    case 'nexus-claude':
      return new NexusClaudeFixRunner({ settingsPath: o.nexusSettings ?? process.env.PTS_NEXUS_SETTINGS, claudeBin: o.claudeBin, model: o.model, maxBudgetUsd: o.maxBudgetUsd });
    default:
      throw new Error(`unknown runner ${String(o.runner)} (choose ${RUNNER_NAMES.join(', ')})`);
  }
}
