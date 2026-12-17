import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeHighlightVideo, Raster, type Clip } from '@playtest-swarm/sandbox-core';
import type { AggregatedFault, SwarmResult } from '@playtest-swarm/swarm-engine';

const ascii = (s: string) => s.replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim();

function wrap(text: string, maxChars: number, maxLines: number): string[] {
  const words = ascii(text).split(' ');
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > maxChars) {
      lines.push(cur.trim());
      cur = w;
    } else cur = `${cur} ${w}`;
    if (lines.length >= maxLines) break;
  }
  if (cur.trim() && lines.length < maxLines) lines.push(cur.trim());
  return lines;
}

const TYPE_COLOR: Record<string, string> = {
  SoftlockFreeze: '#ff6b6b',
  ConsoleError: '#ffb347',
  DeadClick: '#c792ea',
  LayoutOverflow: '#36c5f0',
  MobileCrash: '#ff4fd8',
};

function titleCard(f: AggregatedFault, index: number, total: number, target: string): Buffer {
  const r = new Raster(1280, 720, '#0d0b1f');
  r.fillRect({ x: 0, y: 0, width: 1280, height: 12 }, TYPE_COLOR[f.type] ?? '#ffffff');
  r.text(60, 60, `PLAYTESTSWARM REPLAY  ${index}/${total}  ${ascii(target)}`, '#8f8ab8', 3);
  r.text(60, 140, `${f.id}  ${f.severity.toUpperCase()}  ${f.type}/${f.subtype}`, TYPE_COLOR[f.type] ?? '#ffffff', 5);
  wrap(f.title, 36, 3).forEach((l, i) => r.text(60, 240 + i * 60, l, '#f1efff', 5));
  wrap(f.detail, 62, 4).forEach((l, i) => r.text(60, 450 + i * 36, l, '#b8b3e0', 3));
  const where = `${f.persona}  ${f.viewport.label ?? `${f.viewport.width}x${f.viewport.height}`}  STEP ${f.step}  T=${f.t}MS`;
  r.text(60, 640, ascii(where), '#8f8ab8', 3);
  return r.toPNG();
}

/** Build the highlight replay video: one title card + context frames per fault. */
export async function buildReplayVideo(result: SwarmResult, outFile: string, opts: { context?: number; fps?: number } = {}): Promise<{ frames: number; clips: number }> {
  const context = opts.context ?? 8;
  const work = mkdtempSync(join(tmpdir(), 'pts-cards-'));
  try {
    const clips: Clip[] = [];
    result.faults.forEach((f, i) => {
      const session = result.sessions.find((s) => s.sessionId === f.sessionId);
      if (!session) return;
      const card = join(work, `card-${f.id}.png`);
      writeFileSync(card, titleCard(f, i + 1, result.faults.length, result.target.name));
      const frames = session.frames.filter((fr) => fr.step >= f.step - context && fr.step <= f.step + 2);
      const staticFault = f.type === 'LayoutOverflow';
      clips.push({
        frames: [
          { path: card },
          { path: card },
          { path: card },
          ...frames.map((fr) => ({ path: fr.path, highlights: staticFault || fr.step >= f.step ? f.highlight : [] })),
        ],
      });
    });
    if (clips.length === 0) {
      const card = join(work, 'clean.png');
      const r = new Raster(1280, 720, '#0d0b1f');
      r.text(60, 300, `PLAYTESTSWARM: NO FAULTS IN ${ascii(result.target.name)}`, '#9cf59c', 5);
      writeFileSync(card, r.toPNG());
      clips.push({ frames: [{ path: card }, { path: card }] });
    }
    const r = await composeHighlightVideo(clips, outFile, { fps: opts.fps ?? 4 });
    return { frames: r.frames, clips: clips.length };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
