import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { firstStackFrame } from '@playtest-swarm/fault-detectors';
import type { AggregatedFault, ReproResult, SwarmResult } from '@playtest-swarm/swarm-engine';

export interface PromptOptions {
  /** Directory with the app's source files (web app dir, or the folder of the mobile model). */
  sourceDir?: string;
  /** Repository root, used to print repo-relative paths. */
  repoRoot?: string;
  /** Path of the generated repro spec, relative to the repo root. */
  reproPath?: string;
  /** Command that re-runs the swarm for this target. */
  rerunCommand?: string;
}

interface CodeRef {
  file: string;
  line: number;
  snippet: string;
}

function listSources(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(m?js|ts|tsx|jsx|css|html)$/.test(name)) out.push(p);
    }
  };
  if (dir && existsSync(dir)) walk(dir);
  return out;
}

function snippet(file: string, line: number, radius = 4): string {
  const lines = readFileSync(file, 'utf8').split('\n');
  const from = Math.max(1, line - radius);
  const to = Math.min(lines.length, line + radius);
  const out: string[] = [];
  for (let i = from; i <= to; i++) out.push(`${i === line ? '>' : ' '}${String(i).padStart(4)} | ${lines[i - 1]}`);
  return out.join('\n');
}

/** Map a stack frame such as http://127.0.0.1:1234/game.js:65:14 onto the local source tree. */
function refFromStack(frame: string | undefined, sourceDir?: string): CodeRef | undefined {
  if (!frame || !sourceDir) return undefined;
  const m = /^(?:https?:\/\/[^/]+|file:\/\/)(\/[^:]*):(\d+):\d+$/.exec(frame);
  if (!m) return undefined;
  const file = join(sourceDir, m[1].replace(/^\/+/, ''));
  if (!existsSync(file)) return undefined;
  const line = Number(m[2]);
  return { file, line, snippet: snippet(file, line) };
}

/** Find where an identifier (CSS id, node id…) is referenced in the sources. */
function refsForTokens(tokens: string[], sourceDir?: string, max = 4): CodeRef[] {
  const out: CodeRef[] = [];
  for (const file of listSources(sourceDir ?? '')) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((l, i) => {
      if (out.length < max && tokens.some((t) => t.length > 2 && l.includes(t))) out.push({ file, line: i + 1, snippet: snippet(file, i + 1, 2) });
    });
  }
  return out;
}

function tokensFor(f: AggregatedFault): string[] {
  const ev = f.evidence as Record<string, any>;
  const sels: string[] = [];
  if (ev.selector) sels.push(String(ev.selector));
  if (ev.occludedBy) sels.push(String(ev.occludedBy));
  for (const c of (ev.controls as { selector: string }[]) ?? []) sels.push(c.selector);
  const trigger = String(ev.trigger ?? '');
  const t = /:(.+)$/.exec(trigger)?.[1];
  if (t && f.type === 'MobileCrash') sels.push(t);
  if (f.type === 'MobileCrash') {
    const exc = /exception '([^']+)'/.exec(f.detail)?.[1];
    if (exc) sels.push(exc);
  }
  // Symbols such as SyncEngine.flush mentioned in crash / ANR logs.
  for (const m of f.detail.matchAll(/\b([A-Z][A-Za-z0-9]+\.[a-z][A-Za-z0-9]+)\b/g)) sels.push(m[1]);
  // Controls the agent kept tapping while the UI was stuck.
  if (f.type === 'SoftlockFreeze') for (const i of ((ev.inputs as string[]) ?? []).slice(0, 3)) sels.push(i.replace(/^(tap|type):/, ''));
  return [...new Set(sels.map((s) => s.replace(/^[#.]/, '').replace(/^accessibility-id=/, '').split(/[\s>@:[]/)[0]).filter(Boolean))];
}

function faultSection(f: AggregatedFault, repro: ReproResult | undefined, opts: PromptOptions): string {
  const ev = f.evidence as Record<string, any>;
  const rel = (p: string) => (opts.repoRoot ? relative(opts.repoRoot, p) : p);
  const refs: CodeRef[] = [];
  const stackRef = refFromStack(firstStackFrame(ev.stack as string | undefined) ?? (ev.location as string | undefined), opts.sourceDir);
  if (stackRef) refs.push(stackRef);
  if (f.type !== 'ConsoleError' || !stackRef) refs.push(...refsForTokens(tokensFor(f), opts.sourceDir));
  const evidence = { ...ev };
  delete evidence.inputs;
  const lines: string[] = [];
  lines.push(`### ${f.id} · ${f.type}/${f.subtype} · ${f.severity}`);
  lines.push('');
  lines.push(`**${f.title}**`);
  lines.push('');
  lines.push(f.detail.split('\n').map((l) => `> ${l}`).join('\n'));
  lines.push('');
  lines.push(`- Found by: ${f.occurrences.map((o) => `${o.persona} @ ${o.viewport} (step ${o.step})`).join('; ')}`);
  lines.push(`- Deterministic repro: ${repro ? `${repro.actions.length} action(s) (minimised from ${repro.originalLength}), ${repro.verified ? 'verified by clean replay' : 'NOT verified'}` : 'n/a'} — test \`${f.id} [${f.type}/${f.subtype}] …\` in \`${opts.reproPath ?? 'repro.spec.ts'}\``);
  if (repro && repro.actions.length) {
    lines.push('- Steps:');
    repro.actions.slice(0, 20).forEach((a, i) => lines.push(`  ${i + 1}. \`${JSON.stringify((({ label: _l, ...rest }) => rest)(a))}\``));
    if (repro.actions.length > 20) lines.push(`  … ${repro.actions.length - 20} more`);
  }
  lines.push('');
  lines.push('Evidence:');
  lines.push('```json');
  lines.push(JSON.stringify(evidence, null, 2).slice(0, 2500));
  lines.push('```');
  if (refs.length) {
    lines.push('');
    lines.push('Suspected code locations:');
    for (const r of refs.slice(0, 4)) {
      lines.push('');
      lines.push(`\`${rel(r.file)}:${r.line}\``);
      lines.push('```');
      lines.push(r.snippet);
      lines.push('```');
    }
  }
  return lines.join('\n');
}

/** A self-contained task prompt for a coding agent (e.g. `nexus claude`). */
export function buildFixPrompt(result: SwarmResult, repros: ReproResult[], opts: PromptOptions = {}): string {
  const rel = (p: string) => (opts.repoRoot ? relative(opts.repoRoot, p) : p);
  const out: string[] = [];
  out.push(`# Fix request: ${result.faults.length} deterministic fault(s) in \`${result.target.name}\``);
  out.push('');
  out.push(
    `You are fixing bugs found by PlaytestSwarm, a swarm of persona-driven play-test agents. Every fault below was detected by a deterministic rule (no model judgement) and comes with a minimal, seeded, fake-clock replay that reproduces it.`,
  );
  out.push('');
  out.push('## Context');
  out.push('');
  out.push(`- Target: \`${result.target.kind}\` → \`${result.entry}\``);
  if (opts.sourceDir) out.push(`- Source: \`${rel(opts.sourceDir) || '.'}\``);
  out.push(`- Swarm mode: ${result.mode}${result.modeReason ? ` (${result.modeReason})` : ''}, seed ${result.seed}, ${result.sessions.length} sessions`);
  out.push(`- Repro tests: \`${opts.reproPath ?? 'repro.spec.ts'}\``);
  out.push('');
  out.push('## Rules');
  out.push('');
  out.push('1. Fix the root cause of each fault with the smallest reasonable diff; do not refactor unrelated code.');
  out.push('2. Keep the Playtest Probe (`window.__PLAYTEST_PROBE__`) and element ids intact — the tests rely on them.');
  out.push('3. Do not weaken, skip or delete the repro tests.');
  out.push('4. Explain each fix in one or two sentences, referencing the fault id (F1, F2, …).');
  out.push('');
  out.push('## Faults');
  out.push('');
  for (const f of result.faults) {
    out.push(faultSection(f, repros.find((r) => r.faultId === f.id), opts));
    out.push('');
  }
  out.push('## Definition of done');
  out.push('');
  out.push('```bash');
  out.push(`npx playwright test -c playwright.repro.config.ts   # every test in ${opts.reproPath ?? 'repro.spec.ts'} passes`);
  if (opts.rerunCommand) out.push(`${opts.rerunCommand}   # the swarm reports 0 faults`);
  out.push('```');
  out.push('');
  return out.join('\n');
}
