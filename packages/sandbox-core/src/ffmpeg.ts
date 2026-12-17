import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Box } from './types.js';

export interface ClipFrame {
  path: string;
  /** Boxes to highlight on this frame (in frame pixel coordinates). */
  highlights?: Box[];
}

export interface Clip {
  frames: ClipFrame[];
}

export interface ComposeOptions {
  fps?: number;
  width?: number;
  height?: number;
  ffmpegPath?: string;
}

export function runProcess(cmd: string, args: string[], opts: { input?: Buffer; timeoutMs?: number } = {}): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          child.kill('SIGKILL');
        }, opts.timeoutMs)
      : undefined;
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: err });
    });
    if (opts.input) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

/**
 * Compose several highlight clips into a single H.264 MP4.
 *
 * Each clip is normalised to a fixed canvas (letter-boxed), every highlighted frame gets
 * red `drawbox` overlays, and the clips are concatenated. Only the ffmpeg binary is required.
 */
export async function composeHighlightVideo(clips: Clip[], outFile: string, opts: ComposeOptions = {}): Promise<{ frames: number }> {
  const fps = opts.fps ?? 4;
  const W = opts.width ?? 1280;
  const H = opts.height ?? 720;
  const ffmpeg = opts.ffmpegPath ?? 'ffmpeg';
  const work = mkdtempSync(join(tmpdir(), 'pts-video-'));
  let total = 0;
  try {
    const parts: string[] = [];
    for (let ci = 0; ci < clips.length; ci++) {
      const clip = clips[ci];
      if (clip.frames.length === 0) continue;
      const partFiles: string[] = [];
      for (let fi = 0; fi < clip.frames.length; fi++) {
        const fr = clip.frames[fi];
        // Normalise each frame individually (frames inside a clip may differ in size).
        const framePng = join(work, `c${ci}-f${String(fi).padStart(5, '0')}.png`);
        const boxes = (fr.highlights ?? [])
          .map((b) => {
            const x = Math.max(0, Math.round(b.x) - 4);
            const y = Math.max(0, Math.round(b.y) - 4);
            const w = Math.max(8, Math.round(b.width) + 8);
            const h = Math.max(8, Math.round(b.height) + 8);
            return `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=red@0.9:t=6`;
          })
          .join(',');
        const vf = [boxes, `scale=${W}:${H}:force_original_aspect_ratio=decrease`, `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=0x101018`]
          .filter(Boolean)
          .join(',');
        const r = await runProcess(ffmpeg, ['-y', '-v', 'error', '-i', fr.path, '-vf', vf, '-frames:v', '1', framePng]);
        if (r.code !== 0) throw new Error(`ffmpeg frame normalise failed: ${r.stderr}`);
        partFiles.push(framePng);
      }
      // Hold the last (fault) frame a little longer so humans can see it.
      const last = partFiles[partFiles.length - 1];
      for (let k = 0; k < fps; k++) {
        const extra = join(work, `c${ci}-f${String(partFiles.length).padStart(5, '0')}.png`);
        copyFileSync(last, extra);
        partFiles.push(extra);
      }
      const part = join(work, `part-${ci}.mp4`);
      const r = await runProcess(ffmpeg, [
        '-y', '-v', 'error', '-framerate', String(fps), '-i', join(work, `c${ci}-f%05d.png`),
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', String(fps), '-preset', 'veryfast', part,
      ]);
      if (r.code !== 0) throw new Error(`ffmpeg encode failed: ${r.stderr}`);
      total += partFiles.length;
      parts.push(part);
    }
    if (parts.length === 0) throw new Error('no frames to compose');
    const list = join(work, 'list.txt');
    writeFileSync(list, parts.map((p) => `file '${p}'`).join('\n'));
    mkdirSync(join(outFile, '..'), { recursive: true });
    const r = await runProcess(ffmpeg, ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', outFile]);
    if (r.code !== 0) throw new Error(`ffmpeg concat failed: ${r.stderr}`);
    return { frames: total };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
