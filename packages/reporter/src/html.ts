import { runProcess } from '@playtest-swarm/sandbox-core';
import type { ReproResult, SwarmResult } from '@playtest-swarm/swarm-engine';

async function thumb(path: string, width: number): Promise<string | undefined> {
  const r = await runProcess('ffmpeg', ['-v', 'error', '-i', path, '-vf', `scale=${width}:-2`, '-q:v', '6', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-']);
  return r.code === 0 && r.stdout.length ? `data:image/jpeg;base64,${r.stdout.toString('base64')}` : undefined;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export interface HtmlOptions {
  videoFile?: string;
  reproFile?: string;
  promptFile?: string;
  filmstripPerSession?: number;
}

/** Build the single-file interactive fault timeline report. All data and images are inlined. */
export async function buildReportHtml(result: SwarmResult, repros: ReproResult[], opts: HtmlOptions = {}): Promise<string> {
  const perSession = opts.filmstripPerSession ?? 10;
  const faultFrames: Record<string, string | undefined> = {};
  for (const f of result.faults) {
    const s = result.sessions.find((x) => x.sessionId === f.sessionId);
    const fr = s?.frames.find((x) => x.step === f.step) ?? s?.frames.at(-1);
    faultFrames[f.id] = fr ? await thumb(fr.path, Math.min(720, f.viewport.width)) : undefined;
  }
  const sessions = [];
  for (const s of result.sessions) {
    const step = Math.max(1, Math.ceil(s.frames.length / perSession));
    const strip: { step: number; t: number; src?: string }[] = [];
    for (let i = 0; i < s.frames.length; i += step) strip.push({ step: s.frames[i].step, t: s.frames[i].t, src: await thumb(s.frames[i].path, 150) });
    sessions.push({
      id: s.sessionId,
      persona: s.persona,
      viewport: s.viewport,
      endedBy: s.endedBy,
      error: s.error?.split('\n')[0],
      duration: s.observations.at(-1)?.t ?? 0,
      actions: s.actions.map((a) => ({
        i: a.index,
        t: a.tBefore,
        step: a.obsStep,
        kind: a.action.kind,
        label: a.action.label ?? '',
        desc: JSON.stringify((({ label: _l, ...rest }) => rest)(a.action)),
        ok: a.result.ok,
        err: a.result.error,
        src: a.source,
      })),
      strip,
    });
  }
  const faults = result.faults.map((f) => ({
    ...f,
    frame: faultFrames[f.id],
    repro: repros.find((r) => r.faultId === f.id),
  }));
  const data = {
    target: result.target,
    entry: result.entry,
    startedAt: result.startedAt,
    durationMs: result.durationMs,
    mode: result.mode,
    modeReason: result.modeReason,
    seed: result.seed,
    modelUsage: result.modelUsage,
    sessions,
    faults,
    files: { video: opts.videoFile, repro: opts.reproFile, prompt: opts.promptFile },
  };
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>PlaytestSwarm report — ${esc(result.target.name)}</title>
<style>
:root{--bg:#0d0b1f;--card:#17142e;--line:#2c2754;--fg:#ece9ff;--mute:#8f8ab8;--SoftlockFreeze:#ff6b6b;--ConsoleError:#ffb347;--DeadClick:#c792ea;--LayoutOverflow:#36c5f0;--MobileCrash:#ff4fd8}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,sans-serif}
header{padding:20px 28px;border-bottom:1px solid var(--line)}h1{margin:0 0 4px;font-size:22px}h1 b{color:#ff4fd8}
.meta{color:var(--mute);font-size:13px}.meta code{color:var(--fg)}
.cards{display:flex;gap:12px;flex-wrap:wrap;padding:16px 28px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 16px;min-width:150px;cursor:pointer;user-select:none}
.card.off{opacity:.35}.card .n{font-size:26px;font-weight:800}.card .k{color:var(--mute);font-size:12px}
main{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(360px,1fr);gap:18px;padding:0 28px 28px}
@media(max-width:1000px){main{grid-template-columns:1fr}}
section{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 16px;min-width:0}
h2{font-size:15px;margin:0 0 10px;color:var(--mute);text-transform:uppercase;letter-spacing:.06em}
.lane{display:grid;grid-template-columns:230px 1fr;align-items:center;gap:10px;margin:6px 0}
.lane .name{font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.lane .name small{color:var(--mute)}
svg{width:100%;height:34px;display:block}
.tick{fill:#4a4480}.tick.bad{fill:#7a3b55}.dot{cursor:pointer;stroke:#0d0b1f;stroke-width:2}.dot:hover{stroke:#fff}
table{width:100%;border-collapse:collapse;font-size:13px}td,th{text-align:left;padding:7px 6px;border-bottom:1px solid var(--line);vertical-align:top}
tr.f{cursor:pointer}tr.f:hover,tr.f.sel{background:#221e44}
.pill{display:inline-block;padding:1px 8px;border-radius:99px;font-size:11px;font-weight:700;color:#0d0b1f}
.sev-critical{color:#ff6b6b;font-weight:700}.sev-major{color:#ffb347}.sev-minor{color:var(--mute)}
#detail .shot{position:relative;display:inline-block;max-width:100%;border:1px solid var(--line);border-radius:8px;overflow:hidden}
#detail .shot img{display:block;max-width:100%;height:auto}
#detail .hl{position:absolute;border:3px solid #ff3b3b;box-shadow:0 0 0 2px rgba(0,0,0,.5),0 0 18px #ff3b3b;border-radius:4px;pointer-events:none}
pre{background:#0b0a18;border:1px solid var(--line);border-radius:8px;padding:10px;overflow:auto;max-height:280px;font-size:12px}
ol.steps{padding-left:22px;font:12px ui-monospace,monospace}ol.steps li{margin:2px 0}
.strip{display:flex;gap:6px;overflow-x:auto;padding-bottom:6px}.strip figure{margin:0;text-align:center;font-size:10px;color:var(--mute)}.strip img{height:90px;border-radius:4px;border:1px solid var(--line)}
video{width:100%;border-radius:10px;border:1px solid var(--line);background:#000}
a{color:#36c5f0}.mute{color:var(--mute)}
</style></head><body>
<header><h1><b>PlaytestSwarm</b> fault timeline — <span id="tname"></span></h1><div class="meta" id="meta"></div></header>
<div class="cards" id="cards"></div>
<main>
  <div>
    <section><h2>Swarm timeline (virtual time)</h2><div id="lanes"></div></section>
    <section style="margin-top:18px"><h2>Faults</h2><table><thead><tr><th>ID</th><th>Type</th><th>Severity</th><th>Title</th><th>Found by</th><th>Repro</th></tr></thead><tbody id="rows"></tbody></table></section>
    <section style="margin-top:18px"><h2>Highlight replay</h2><div id="video"></div></section>
    <section style="margin-top:18px"><h2>Session filmstrips</h2><div id="strips"></div></section>
  </div>
  <section id="detail"><h2>Fault detail</h2><p class="mute">Select a fault in the timeline or table.</p></section>
</main>
<script id="data" type="application/json">${json}</script>
<script>
(function(){
const D=JSON.parse(document.getElementById('data').textContent);
const TYPES=['SoftlockFreeze','ConsoleError','DeadClick','LayoutOverflow','MobileCrash'];
const hidden=new Set();let selected=null;
const $=(s)=>document.querySelector(s);
const esc=(s)=>String(s==null?'':s).replace(/[&<>"']/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const color=(t)=>getComputedStyle(document.documentElement).getPropertyValue('--'+t).trim()||'#fff';
$('#tname').textContent=D.target.name;
$('#meta').innerHTML='Target <code>'+esc(D.entry)+'</code> · '+esc(D.target.kind)+' · mode <code>'+esc(D.mode)+'</code>'+(D.modeReason?' ('+esc(D.modeReason)+')':'')+' · seed '+D.seed+' · '+D.sessions.length+' sessions · '+(D.durationMs/1000).toFixed(1)+'s wall · '+esc(D.startedAt)+
 (D.modelUsage?' · model calls '+D.modelUsage.calls+' ('+D.modelUsage.failures+' fallbacks)':'')+
 ' · artifacts: '+['repro','prompt','video'].filter(k=>D.files[k]).map(k=>'<a href="'+esc(D.files[k])+'">'+esc(D.files[k])+'</a>').join(', ');
function cards(){
  const c=$('#cards');c.innerHTML='';
  const tot=document.createElement('div');tot.className='card';tot.innerHTML='<div class="n">'+D.faults.length+'</div><div class="k">unique faults · '+D.faults.filter(f=>f.severity==='critical').length+' critical</div>';c.appendChild(tot);
  for(const t of TYPES){const n=D.faults.filter(f=>f.type===t).length;const el=document.createElement('div');el.className='card'+(hidden.has(t)?' off':'');
    el.innerHTML='<div class="n" style="color:'+color(t)+'">'+n+'</div><div class="k">'+t+'</div>';el.onclick=()=>{hidden.has(t)?hidden.delete(t):hidden.add(t);render();};c.appendChild(el);}
}
function lanes(){
  const L=$('#lanes');L.innerHTML='';const maxT=Math.max(1,...D.sessions.map(s=>s.duration));
  for(const s of D.sessions){
    const row=document.createElement('div');row.className='lane';
    const W=1000,H=34,x=(t)=>4+(t/maxT)*(W-8);
    let svg='<svg viewBox="0 0 '+W+' '+H+'" preserveAspectRatio="none"><rect x="0" y="15" width="'+W+'" height="4" fill="#221e44"/>';
    for(const a of s.actions) svg+='<rect class="tick'+(a.ok?'':' bad')+'" x="'+x(a.t).toFixed(1)+'" y="10" width="2" height="14"><title>#'+a.i+' '+esc(a.desc)+(a.ok?'':' — '+esc(a.err))+'</title></rect>';
    for(const f of D.faults){for(const o of f.occurrences){if(o.sessionId!==s.id||hidden.has(f.type))continue;
      const tt=(o.sessionId===f.sessionId?f.t:(s.actions.find(a=>a.step>=o.step)||{t:f.t}).t);
      svg+='<circle class="dot" data-f="'+f.id+'" cx="'+x(tt).toFixed(1)+'" cy="17" r="'+(f.id===selected?9:7)+'" fill="'+color(f.type)+'"><title>'+f.id+' '+esc(f.title)+'</title></circle>';}}
    svg+='</svg>';
    row.innerHTML='<div class="name">'+esc(s.persona)+'<br><small>'+esc(s.viewport.label||s.viewport.width+'x'+s.viewport.height)+' · '+s.actions.length+' actions · '+esc(s.endedBy)+'</small></div>'+svg;
    L.appendChild(row);
  }
  L.querySelectorAll('.dot').forEach(d=>d.addEventListener('click',()=>select(d.getAttribute('data-f'))));
}
function rows(){
  const R=$('#rows');R.innerHTML='';
  for(const f of D.faults){if(hidden.has(f.type))continue;const tr=document.createElement('tr');tr.className='f'+(f.id===selected?' sel':'');
    tr.innerHTML='<td>'+f.id+'</td><td><span class="pill" style="background:'+color(f.type)+'">'+f.type+'</span><br><small class="mute">'+esc(f.subtype)+'</small></td><td class="sev-'+f.severity+'">'+f.severity+'</td><td>'+esc(f.title)+'</td><td>'+f.occurrences.map(o=>esc(o.persona)).filter((v,i,a)=>a.indexOf(v)===i).join(', ')+'</td><td>'+(f.repro?f.repro.actions.length+' steps'+(f.repro.verified?' ✓':' ✗'):'—')+'</td>';
    tr.onclick=()=>select(f.id);R.appendChild(tr);}
}
function select(id){selected=id;const f=D.faults.find(x=>x.id===id);if(!f)return;render();
  const vp=f.viewport;let hl='';for(const b of f.highlight||[]){hl+='<div class="hl" style="left:'+(b.x/vp.width*100)+'%;top:'+(b.y/vp.height*100)+'%;width:'+(b.width/vp.width*100)+'%;height:'+(b.height/vp.height*100)+'%"></div>';}
  const steps=f.repro?f.repro.actions.map(a=>'<li>'+esc(JSON.stringify(Object.fromEntries(Object.entries(a).filter(([k])=>k!=='label'))))+(a.label?' <span class="mute">— '+esc(a.label)+'</span>':'')+'</li>').join(''):'';
  $('#detail').innerHTML='<h2>'+f.id+' · <span style="color:'+color(f.type)+'">'+f.type+'</span> / '+esc(f.subtype)+'</h2>'+
   '<p><b class="sev-'+f.severity+'">'+f.severity.toUpperCase()+'</b> — '+esc(f.title)+'</p><p class="mute">'+esc(f.detail).replace(/\\n/g,'<br>')+'</p>'+
   (f.frame?'<div class="shot"><img src="'+f.frame+'" alt="frame at fault">'+hl+'</div>':'')+
   '<p class="mute">Session <b>'+esc(f.sessionId)+'</b> · step '+f.step+' · t='+f.t+'ms · viewport '+vp.width+'x'+vp.height+'</p>'+
   '<p>Seen by: '+f.occurrences.map(o=>esc(o.persona+' @ '+o.viewport+' (step '+o.step+')')).join('; ')+'</p>'+
   (f.repro?'<h2>Minimal repro ('+f.repro.actions.length+' of '+f.repro.originalLength+' actions, '+(f.repro.verified?'verified':'unverified')+')</h2><ol class="steps">'+steps+'</ol>':'')+
   '<h2>Evidence</h2><pre>'+esc(JSON.stringify(f.evidence,null,2))+'</pre><p class="mute">signature: <code>'+esc(f.signature)+'</code></p>';
}
function strips(){
  const S=$('#strips');S.innerHTML='';
  for(const s of D.sessions){const d=document.createElement('div');d.innerHTML='<p><b>'+esc(s.id)+'</b> <span class="mute">'+esc(s.endedBy)+(s.error?' — '+esc(s.error):'')+'</span></p><div class="strip">'+s.strip.map(fr=>fr.src?'<figure><img loading="lazy" src="'+fr.src+'"><figcaption>#'+fr.step+' · '+fr.t+'ms</figcaption></figure>':'').join('')+'</div>';S.appendChild(d);}
}
$('#video').innerHTML=D.files.video?'<video controls preload="metadata" src="'+esc(D.files.video)+'"></video><p class="mute">'+esc(D.files.video)+' (ffmpeg-composed, red boxes mark the fault region)</p>':'<p class="mute">No video.</p>';
function render(){cards();lanes();rows();}
render();strips();if(D.faults[0])select(D.faults[0].id);
})();
</script></body></html>
`;
}
