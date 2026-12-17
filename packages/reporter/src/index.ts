import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReproResult, SwarmResult } from '@playtest-swarm/swarm-engine';
import { buildReportHtml } from './html.js';
import { buildFixPrompt, type PromptOptions } from './prompt.js';
import { buildReproSpec, type ReproOptions } from './repro.js';
import { buildReplayVideo } from './video.js';

export * from './html.js';
export * from './prompt.js';
export * from './repro.js';
export * from './video.js';

export interface ArtifactOptions extends ReproOptions, PromptOptions {
  outDir: string;
  /** Skip the ffmpeg video (e.g. when ffmpeg is unavailable). */
  noVideo?: boolean;
}

export interface ArtifactPaths {
  report: string;
  repro: string;
  prompt: string;
  video?: string;
  findings: string;
  sizes: Record<string, number>;
}

/** Strip absolute frame paths and other bulky fields before persisting findings.json. */
function findingsJson(result: SwarmResult, repros: ReproResult[]) {
  return {
    tool: 'playtestswarm',
    version: '0.1.0',
    target: result.target,
    entry: result.entry,
    startedAt: result.startedAt,
    durationMs: result.durationMs,
    mode: result.mode,
    modeReason: result.modeReason,
    seed: result.seed,
    modelUsage: result.modelUsage,
    sessions: result.sessions.map((s) => ({
      sessionId: s.sessionId,
      persona: s.persona,
      viewport: s.viewport,
      seed: s.seed,
      actions: s.actions.length,
      frames: s.frames.length,
      endedBy: s.endedBy,
      error: s.error?.split('\n')[0],
    })),
    faults: result.faults.map((f) => ({ ...f, repro: repros.find((r) => r.faultId === f.id) })),
  };
}

/** Write report.html, repro.spec.ts, fix-prompt.md, replay.mp4 and findings.json. */
export async function writeArtifacts(result: SwarmResult, repros: ReproResult[], opts: ArtifactOptions): Promise<ArtifactPaths> {
  mkdirSync(opts.outDir, { recursive: true });
  const p = {
    report: join(opts.outDir, 'report.html'),
    repro: join(opts.outDir, 'repro.spec.ts'),
    prompt: join(opts.outDir, 'fix-prompt.md'),
    video: opts.noVideo ? undefined : join(opts.outDir, 'replay.mp4'),
    findings: join(opts.outDir, 'findings.json'),
  };
  writeFileSync(p.findings, JSON.stringify(findingsJson(result, repros), null, 2));
  writeFileSync(p.repro, buildReproSpec(result, repros, opts));
  writeFileSync(p.prompt, buildFixPrompt(result, repros, opts));
  if (p.video) await buildReplayVideo(result, p.video);
  writeFileSync(p.report, await buildReportHtml(result, repros, { videoFile: p.video ? 'replay.mp4' : undefined, reproFile: 'repro.spec.ts', promptFile: 'fix-prompt.md' }));
  const sizes: Record<string, number> = {};
  for (const [k, v] of Object.entries(p)) if (v) sizes[k] = statSync(v).size;
  return { ...p, sizes };
}
