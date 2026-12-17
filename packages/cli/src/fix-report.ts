import type { FixSummary } from './fix.js';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

function diffHtml(patch: string): string {
  if (!patch.trim()) return '<p class="mute">No changes.</p>';
  return `<pre class="diff">${patch
    .split('\n')
    .map((l) => {
      const cls = l.startsWith('+++') || l.startsWith('---') || l.startsWith('diff ') || l.startsWith('index ') ? 'h' : l.startsWith('+') ? 'a' : l.startsWith('-') ? 'r' : l.startsWith('@@') ? 'u' : '';
      return `<span class="${cls}">${esc(l)}</span>`;
    })
    .join('\n')}</pre>`;
}

/** Single-file before/after report for one `playtestswarm fix` run. */
export async function buildFixReportHtml(s: FixSummary, patch: string): Promise<string> {
  const last = s.iterations.at(-1);
  const after = last?.swarm;
  const afterSigs = new Set(after?.faults.map((f) => f.signature) ?? []);
  const ok = s.status === 'fixed' || s.status === 'already-clean';
  const reproBefore = s.before.repro;
  const reproAfter = last?.repro;
  const testRows = (reproBefore?.tests ?? []).map((t) => {
    const a = reproAfter?.tests.find((x) => x.title === t.title);
    return `<tr><td>${esc(t.title)}</td><td class="${t.status === 'passed' ? 'ok' : 'bad'}">${t.status === 'passed' ? 'PASS' : 'FAIL'}</td><td class="${a?.status === 'passed' ? 'ok' : 'bad'}">${a ? (a.status === 'passed' ? 'PASS' : 'FAIL') : '—'}</td></tr>`;
  });
  const faultRows = s.before.swarm.faults.map(
    (f) =>
      `<tr><td>${esc(f.id)}</td><td><span class="tag t-${esc(f.type)}">${esc(f.type)}</span><br><small class="mute">${esc(f.subtype)}</small></td><td>${esc(f.title)}</td><td>${esc(f.personas.join(', '))}</td><td class="${afterSigs.has(f.signature) ? 'bad' : after ? 'ok' : 'mute'}">${afterSigs.has(f.signature) ? 'still present' : after ? 'fixed ✓' : '—'}</td></tr>`,
  );
  const newFaults = (after?.faults ?? []).filter((f) => !s.before.swarm.faults.some((b) => b.signature === f.signature));
  const iterations = s.iterations
    .map(
      (it) => `<tr><td>#${it.iteration}</td><td class="${it.runner.ok ? 'ok' : 'bad'}">${esc(it.runner.summary)}</td><td>${secs(it.runner.durationMs)}</td><td>${it.repro.passed}/${it.repro.passed + it.repro.failed} pass</td><td>${it.swarm.faults.length} fault(s)</td><td><dl>${Object.entries(it.runner.telemetry)
        .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
        .join('')}</dl><small class="mute">telemetry: ${esc(it.runner.telemetryStatus)}</small></td></tr>`,
    )
    .join('');
  const rel = (p: string) => p.replace(s.outDir + '/', '');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PlaytestSwarm fix · ${esc(s.target)} · ${esc(s.status)}</title>
<style>
:root{--bg:#0d0b1f;--card:#17142e;--line:#2c2754;--fg:#ece9ff;--mute:#8f8ab8;--ok:#3ddc97;--bad:#ff4d5e}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,sans-serif}
header{padding:20px 28px;border-bottom:1px solid var(--line)}h1{margin:0;font-size:22px}h1 b{color:#ff4fd8}
.status{display:inline-block;margin-top:8px;padding:4px 14px;border-radius:99px;font-weight:800;background:${ok ? 'var(--ok)' : 'var(--bad)'};color:#0d0b1f}
main{padding:18px 28px;display:grid;gap:16px;max-width:1300px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 16px}.card .n{font-size:26px;font-weight:800}.card .k{color:var(--mute);font-size:12px}
.arrow{color:var(--mute);font-weight:400;margin:0 6px}
section{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 16px;overflow:auto}
h2{font-size:14px;margin:0 0 10px;color:var(--mute);text-transform:uppercase;letter-spacing:.06em}
table{width:100%;border-collapse:collapse;font-size:13px}td,th{text-align:left;padding:7px 6px;border-bottom:1px solid var(--line);vertical-align:top}
.ok{color:var(--ok);font-weight:700}.bad{color:var(--bad);font-weight:700}.mute{color:var(--mute)}
.tag{display:inline-block;padding:0 7px;border-radius:6px;font-size:11px;font-weight:700;color:#14102b;background:#c792ea}
.t-SoftlockFreeze{background:#ff6b6b}.t-ConsoleError{background:#ffb347}.t-DeadClick{background:#c792ea}.t-LayoutOverflow{background:#36c5f0}.t-MobileCrash{background:#ff4fd8}
pre.diff{background:#0b0a18;border:1px solid var(--line);border-radius:8px;padding:10px;font-size:12px;overflow:auto;max-height:640px}
pre.diff .a{color:#3ddc97}pre.diff .r{color:#ff6b6b}pre.diff .u{color:#36c5f0}pre.diff .h{color:var(--mute);font-weight:700}
dl{display:grid;grid-template-columns:auto 1fr;gap:0 10px;margin:0;font-size:12px}dt{color:var(--mute)}dd{margin:0}
a{color:#36c5f0}code{font-size:12px}
</style></head><body>
<header><h1>Playtest<b>Swarm</b> fix · ${esc(s.target)}</h1>
<div class="mute">runner <code>${esc(s.runner.name)}</code> — ${esc(s.runner.description)} · started ${esc(s.startedAt)}</div>
<div class="status" data-testid="fix-status">${esc(s.status.toUpperCase())}${ok ? ' ✓' : ' ✗'}</div></header>
<main>
<div class="cards">
 <div class="card"><div class="n"><span class="bad">${s.before.swarm.faults.length}</span><span class="arrow">→</span><span class="${after && after.faults.length === 0 ? 'ok' : 'bad'}">${after ? after.faults.length : '—'}</span></div><div class="k">swarm faults before → after</div></div>
 <div class="card"><div class="n"><span class="bad">${reproBefore ? reproBefore.failed : '—'}</span><span class="arrow">→</span><span class="${reproAfter?.ok ? 'ok' : 'bad'}">${reproAfter ? reproAfter.failed : '—'}</span></div><div class="k">failing repro tests before → after</div></div>
 <div class="card"><div class="n">${s.diff.files.length} <small class="mute">files</small></div><div class="k"><span class="ok">+${s.diff.added}</span> / <span class="bad">−${s.diff.removed}</span> lines</div></div>
 <div class="card"><div class="n">${secs(s.timings.totalMs)}</div><div class="k">end-to-end · swarm ${secs(s.timings.swarmBeforeMs)} · fix ${secs(s.timings.runnerMs)} · verify ${secs(s.timings.verifyMs)}</div></div>
 <div class="card"><div class="n ${s.verified.sourceUntouched ? 'ok' : 'bad'}">${s.verified.sourceUntouched ? 'untouched' : 'MODIFIED'}</div><div class="k">original source (worked on a copy)</div></div>
</div>
<section><h2>Faults</h2><table><tr><th>id</th><th>type</th><th>title</th><th>found by</th><th>after fix</th></tr>${faultRows.join('')}</table>
${newFaults.length ? `<p class="bad">New faults after the fix: ${newFaults.map((f) => esc(`${f.type}/${f.subtype}: ${f.title}`)).join('; ')}</p>` : ''}</section>
<section><h2>Repro tests (repro.spec.ts, strict mode)</h2><table><tr><th>test</th><th>before fix</th><th>after fix</th></tr>${testRows.join('') || '<tr><td colspan="3" class="mute">no repro run</td></tr>'}</table></section>
<section><h2>Fix iterations</h2><table><tr><th>#</th><th>runner</th><th>time</th><th>repro</th><th>swarm re-run</th><th>telemetry</th></tr>${iterations || '<tr><td colspan="6" class="mute">no iterations</td></tr>'}</table></section>
<section><h2>Diff (${s.diff.files.map((f) => esc(`${f.file} +${f.added}/-${f.removed}`)).join(', ') || 'none'})</h2>${diffHtml(patch)}</section>
<section><h2>Artifacts</h2>
<a href="before/report.html">before/report.html</a> · <a href="before/repro.spec.ts">before/repro.spec.ts</a> · <a href="before/fix-prompt.md">before/fix-prompt.md</a>${after ? ` · <a href="${esc(rel(after.dir))}/report.html">${esc(rel(after.dir))}/report.html</a>` : ''} · <a href="fix.diff">fix.diff</a> · <a href="fix-summary.json">fix-summary.json</a>
<p class="mute">Fixed working copy: <code>${esc(s.workDir)}</code></p></section>
</main></body></html>
`;
}
