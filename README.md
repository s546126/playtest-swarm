# PlaytestSwarm

**A swarm of persona-driven playtest agents that hunts real, reproducible bugs in web games,
web apps and mobile/iOS flows — and hands you a minimal repro, a highlight video and a
ready-to-run fix prompt.**

Four personas play your app concurrently inside sandboxes. Every fault is decided by a
**deterministic detector** (no model judgement, no hallucinated bugs), then delta-debugged into a
minimal, seeded, fake-clock replay.

```
 personas (heuristic or model-driven)        sandboxes (one protocol)           detectors (pure rules)
 ┌──────────────────────────┐   act()   ┌──────────────────────────────┐  observe()  ┌──────────────────┐
 │ Speedrunner              │ ───────▶ │ PlaywrightWebSandbox         │ ──────────▶ │ SoftlockFreeze   │
 │ Chaos Gremlin            │          │ AdbMobileSandbox (ADB/Redroid)│             │ ConsoleError     │
 │ Clueless Newbie          │ ◀─────── │ IDroidBridgeSandbox          │             │ DeadClick        │
 │ Mobile Viewport Fuzzer   │  frames  │  ├ device (iDroid over ADB)   │             │ LayoutOverflow   │
 └──────────────────────────┘          │  └ deterministic replay       │             │ MobileCrash      │
                                        └──────────────────────────────┘             └────────┬─────────┘
                                                                                              ▼
                          report.html · repro.spec.ts · fix-prompt.md · replay.mp4 · findings.json
```

## 🎬 Demo & live Fireworks Nexus result

**Demo video:** https://youtu.be/2O6RE76Q5PA — 88 s walkthrough (1080p, narrated, burned-in captions), produced from [docs/DEMO_SCRIPT.md](docs/DEMO_SCRIPT.md).

One real `playtestswarm fix --target vibe-checkout --runner nexus-codex` run, Codex CLI routed
through **Fireworks Nexus** (2026-12-16, commit `6bb8fc7`):

| | |
| --- | --- |
| End-to-end: find → reproduce → repair → re-verify | **43.6 s** |
| Model repair (nexus-codex, 1 turn, 1 iteration) | **10.3 s** |
| Repro tests passing, before → after | **0/3 → 3/3** |
| Faults on a fresh swarm after the fix | **0** (was 3: uncaught TypeError, off-screen CTA, dead button) |
| Patch | `app.js +3/-2`, `style.css +2/-2` (+5/−4 lines); original source untouched |
| Agent-reported tokens | input 52,895 · cached input 39,014 · output 2,084 |

Redacted artifacts (summary JSON, diff, before/after reports, replays, token line):
[docs/demo-evidence](docs/demo-evidence/README.md). Swarm personas ran in `--offline-heuristic`
mode; only the repair step called a model.

## Codex CLI + Fireworks Nexus / Claude Code + Fireworks Nexus

Both agents are first-class isolated fix runners: detect → reproduce → repair a copy →
re-test → report. Codex uses an explicit `CODEX_HOME`; Claude uses explicit isolated settings.
The compatibility default remains `nexus-claude`; select `--runner nexus-codex` for Codex.
Neither runner initializes routing automatically or modifies global agent configuration.

Install Node ≥22, ffmpeg and Playwright Chromium (Quick start below), plus the official
Codex CLI and Fireworks Nexus CLI for live use. The locally checked Codex version is
`0.178.0`; `codex exec --help` supports the flags below, not `--full-auto`.
One-time isolated Nexus setup, then the live fix loop (this is the command behind the result above):

```bash
nexus codex on --config-path ~/.nexus-playtest-codex/config.toml \
  --data-dir ~/.nexus-playtest-codex/data
node packages/cli/dist/src/main.js fix --target vibe-checkout \
  --runner nexus-codex --nexus-codex-home ~/.nexus-playtest-codex \
  --offline-heuristic --live --live-hold 60
```

`--nexus-codex-home` overrides `PTS_NEXUS_CODEX_HOME`, then defaults to
`~/.nexus-playtest-codex`. Global `~/.codex`, descendants and symlink aliases are refused.
The executable defaults to `~/.local/bin/codex`; install it there. Execution uses
`exec -s workspace-write -C <copy> --skip-git-repo-check --ephemeral --json -o <temporary-file> -`;
`--codex-model <id>` adds `-m`. The prompt arrives on stdin. Missing config returns an error
with an isolated initialization command. JSONL token counts are agent-reported, not billing
estimates; missing usage is not invented. Logs and final replies pass through `redact()`.
`--offline-heuristic` disables persona model calls, **not** the selected live fix runner.
For a fully offline run choose `--runner mock`.

Submission drafts: [submission](docs/SUBMISSION_DRAFT.md), [video script](docs/DEMO_SCRIPT.md),
[live run evidence](docs/demo-evidence/README.md). Fixture/mock tests are not Nexus performance evidence.

## ✨ Phase 2 highlights: watch the swarm catch bugs live — then let Codex or Claude fix them

**Live Swarm Dashboard** — `--live` on `run` / `demo` / `fix` (or `playtestswarm live`) opens a
local dashboard (HTTP + Server-Sent Events, bound to `127.0.0.1`) that streams the swarm as it plays:
the latest frame of every concurrent persona session, the action stream, virtual-time swim lanes,
and deterministic fault cards with the frame and a **red box around the fault region**. Filter by fault
type or persona, replay any fault frame-by-frame, replay the whole recorded event stream at 1–64×,
and trigger new swarm runs or fix loops from the browser. The telemetry panel is honest: in
offline mode it says `offline-heuristic` (no model calls, no tokens); the Nexus Auto slot shows
`not-invoked` / `mock` / `command` unless an agent run reported numbers.

**`playtestswarm fix` — automatic fix & re-test loop.** One command closes the loop on a
*throw-away copy* of your app (your source is hashed before/after and never modified):

```
 ① swarm on the copy ──▶ repro.spec.ts + fix-prompt.md        (repro must FAIL: bugs reproduce)
 ② FixRunner edits the copy                      (nexus-codex | nexus-claude | command | mock)
 ③ playwright test repro.spec.ts ──▶ must PASS   +   swarm re-run ──▶ must report 0 faults
 ④ fix-report.html (before/after) · fix-summary.json · fix.diff        (loops up to --max-iterations)
```

The default runner is **`nexus-claude`**: Claude Code routed through **Fireworks Nexus Auto**, started as
`claude -p --settings ~/.nexus-playtest-claude/settings.json --setting-sources project,local …` with the
prompt on stdin and the working copy as its only writable directory. Your global
`~/.claude/settings.json` is never written — and is refused if passed as the settings path.

```bash
# one-time, isolated Nexus routing (does not touch ~/.claude/settings.json)
NEXUS_CLAUDE_KEY_HELPER=1 nexus claude on \
  --settings-path ~/.nexus-playtest-claude/settings.json \
  --data-dir ~/.nexus-playtest-claude/data --non-interactive

npx playtestswarm fix --target vibe-checkout --live --live-hold 60          # nexus claude fixes the demo
npx playtestswarm fix --app ./my-game --runner nexus-claude --live           # your own app
npx playtestswarm fix --target vibe-checkout --runner mock --offline-heuristic   # offline CI, no model
npx playtestswarm fix --app ./my-app --runner command --runner-cmd 'my-agent --prompt-file "$PTS_FIX_PROMPT"'
npx playtestswarm live --target neon-jumper                                  # dashboard + browser triggers
```

| Screenshot | |
| --- | --- |
| ![Live Swarm Dashboard while the swarm runs](docs/media/live-running.png) | ![Fault replay with the red fault box](docs/media/fault-replay.png) |
| ![Fix loop goes red → green](docs/media/fix-loop-green.png) | ![fix-report.html before/after](docs/media/fix-report.png) |

The `mock` runner applies a reviewed, scripted patch from
[`packages/cli/fixtures/mock-fixes`](packages/cli/fixtures/mock-fixes) so the whole loop is testable
offline; it is always labelled `mock` and never presented as model output.

## Quick start

You need Node ≥ 22 and [ffmpeg](https://ffmpeg.org/download.html) on your `PATH` (`brew install ffmpeg` or `apt install ffmpeg`). Chromium takes about 600 MB on disk.

```bash
npm install
npx playwright install --with-deps chromium    # once; on Linux this also installs system packages with sudo
npm run build
npx playtestswarm demo --offline-heuristic     # all three planted-bug demos, no API key needed
```

`demo` runs the swarm against the three demo targets in [`examples/`](examples), verifies each
target's `expected-faults.json`, and writes artifacts to `playtest-out/<target>/`. It exits
`0` only if every planted bug was caught (`2` if one is missing).

```bash
npx playtestswarm run --app ./my-game --offline-heuristic                 # serve a folder
npx playtestswarm run --url http://localhost:5173 --personas speedrunner,chaos-gremlin
npx playtestswarm run --mobile-replay examples/idroid-mock-app/app.mjs \
    --flow examples/idroid-mock-app/flows/sync-double-tap.json            # deterministic flow replay
npx playtestswarm run --adb com.your.app --serial 127.0.0.1:5555          # Android / Redroid
npx playtestswarm run --idroid-device --serial <serial>                   # iOS apps inside iDroid
npx playtestswarm --help
```

`run` exits `0` when it played the app, whatever it found; add `--fail-on-fault` to exit `1` on any
fault. If no session could play the app (wrong URL, server down, no `adb`), it exits `1` instead of
reporting 0 faults. Set `PTS_DEBUG=1` to see stack traces.

## Artifacts

| File | What it is |
| --- | --- |
| `report.html` | Single-file interactive fault timeline: per-persona swim lanes over virtual time, filter chips per fault type, fault detail with the frame and highlight boxes, evidence, minimal steps, filmstrips. All data and images are inlined. |
| `repro.spec.ts` | Playwright tests, one per fault, replaying the minimised action sequence with the same viewport, seeded `Math.random` and fake clock. Fails until fixed; `PTS_EXPECT_BUG=1` makes it pass while the bug reproduces. Web repros are dependency-free Playwright; mobile repros use the replay sandbox + detectors as oracle. |
| `fix-prompt.md` | A self-contained task for a coding agent (e.g. `nexus claude`): faults, evidence, minimal steps, suspected `file:line` with code excerpts, rules, definition of done. |
| `replay.mp4` | ffmpeg-composed highlight reel: a title card per fault, then the frames leading up to it with red boxes around the fault region. |
| `findings.json` | Machine-readable results. |

```bash
npx playwright test -c playwright.repro.config.ts                   # pass = bugs fixed
PTS_EXPECT_BUG=1 npx playwright test -c playwright.repro.config.ts  # pass = bugs still reproduce
```

## Packages

| Package | Responsibility |
| --- | --- |
| [`packages/sandbox-core`](packages/sandbox-core) | `SandboxDriver` protocol (`start/reset/setViewport/observe/act/step/exportRecording/close`), the three drivers, a PNG rasteriser, a static server and the ffmpeg video composer. |
| [`packages/fault-detectors`](packages/fault-detectors) | Five deterministic detectors. |
| [`packages/swarm-engine`](packages/swarm-engine) | Personas, concurrent swarm runner, model adapter, flow replay, delta-debugging minimiser. |
| [`packages/live-dashboard`](packages/live-dashboard) | `LiveHub` event log, HTTP + SSE server, the single-file Live Swarm Dashboard. |
| [`packages/reporter`](packages/reporter) | `report.html`, `repro.spec.ts`, `fix-prompt.md`, `replay.mp4`, `findings.json`. |
| [`packages/cli`](packages/cli) | The `playtestswarm` command: `demo`, `run`, `live`, `fix` (fix loop, `FixRunner`s, `fix-report.html`). |

### Sandboxes

- **PlaywrightWebSandbox** — headless Chromium with Playwright's fake clock (`step(ms)` advances
  virtual time; timers, rAF and `Date` are controlled), a seeded `Math.random`, a mutation
  counter, screenshot sequences, interactive DOM hot-zones (bounding boxes, viewport clipping,
  5-point hit-test occlusion), `console`/`pageerror` capture and viewport layout metrics.
  Pointer actions are delivered at real coordinates — a control a human cannot reach is not
  clicked.
- **AdbMobileSandbox** — stock ADB only: `screencap`, `input tap|swipe|text|keyevent`, `logcat`,
  `dumpsys window`, `wm size`, `uiautomator dump`, `pidof`. Redroid template and host
  requirements (binder; no KVM needed) in [`sandboxes/redroid`](sandboxes/redroid).
- **IDroidBridgeSandbox** — for [iDroid](https://github.com/tiann/iDroid) (iOS userland on Android
  via `ikernel`). *Device* mode drives the Android host over ADB and tails `ikernel.log`;
  *replay* mode is the **Deterministic Replay Sandbox**, which runs a mobile app model on a
  virtual clock and main thread and needs no KVM, binder or ARM phone. See
  [`sandboxes/idroid`](sandboxes/idroid) and [`scripts/setup-idroid.sh`](scripts/setup-idroid.sh).

### Detectors

| Detector | Rule |
| --- | --- |
| `SoftlockFreeze` | UI-state digest (and Playtest Probe) unchanged for ≥ 3 s of virtual time while ≥ 4 inputs (≥ 2 distinct) that are *expected to work* were delivered — inputs proven effective earlier in the session, or taps on visible, enabled, unobstructed controls. Identical frames → `ui-freeze`. Idle scenes (menus, pause) are excluded. |
| `ConsoleError` | Uncaught exceptions (`pageerror`, including errors thrown from timers under the fake clock) are critical; other `console.error` is major; known noise is ignored; echoes are de-duplicated. |
| `DeadClick` | A click on a visible, enabled, unobstructed, reachable control produced no DOM mutation, no navigation, no state/probe change and no log within the settle window. |
| `LayoutOverflow` | A control lies outside the viewport while horizontal scrolling is clipped (unreachable); controls whose hit-test lands on another element (grouped per occluder, HUDs flagged); scrollable horizontal overflow (minor). |
| `MobileCrash` | logcat `FATAL EXCEPTION` / `Fatal signal` / `ANR in`, iOS `Terminating app due to uncaught exception`, ikernel `exited on signal` / `0x8badf00d`, or the process vanishing. |

### Personas

| Persona | Behaviour |
| --- | --- |
| Speedrunner | Holds forward, chains jumps, hugs walls and boundaries, goes straight for primary CTAs. |
| Chaos Gremlin | Burst clicks and key mashing at 25–60 ms intervals, garbage input, random taps, interrupts. |
| Clueless Newbie | Slow, reads nothing, taps labels and empty space, types the wrong things or nothing, presses wrong keys, clicks in reading order. |
| Mobile Viewport Fuzzer | Sessions at 390×844, 360×740, 768×1024 and 1280×800; sweeps every control edge-first, thumb taps, scrolls. |

Personas run concurrently (one browser context each). After a mobile crash the persona
relaunches the app in a fresh session and keeps its memory.

### Model mode vs offline heuristic

By default personas use deterministic heuristics (`--offline-heuristic`, or automatically when no
key is configured). To let a model choose actions, point the adapter at any OpenAI-compatible
endpoint — Fireworks inference or a Fireworks Nexus gateway:

```bash
export FIREWORKS_API_KEY=...            # never written to artifacts or prompts
export PLAYTEST_MODEL=<model id>
export NEXUS_BASE_URL=https://api.fireworks.ai/inference/v1   # default; override for a gateway
npx playtestswarm demo --model-every 2
```

Model output is validated: unknown element ids, unknown action kinds and out-of-range numbers are
rejected and the heuristic takes over for that step. Detection never depends on the model.

### Playtest Probe (optional)

Games can publish read-only telemetry for sharper softlock detection:

```js
window.__PLAYTEST_PROBE__ = () => ({ scene: 'playing', idleScenes: ['title', 'paused'], progress: 1234, x, y });
```

## Demo targets

| Target | Planted bugs |
| --- | --- |
| [`examples/neon-jumper`](examples/neon-jumper) — HTML5 arcade runner | wall-clip softlock · rapid-jump `TypeError` · narrow-screen HUD covering touch controls |
| [`examples/vibe-checkout`](examples/vibe-checkout) — vibe-coded checkout | dead coupon button · quantity-click race `TypeError` · 390 px CTA pushed off-screen |
| [`examples/idroid-mock-app`](examples/idroid-mock-app) — mock iOS notes app (replay) | `NSInvalidArgumentException` crash · sync deadlock UI freeze + ANR watchdog |

## Fix loop reference

| Flag | Meaning |
| --- | --- |
| `--target <demo>` / `--app <dir>` / `--mobile-replay <app.mjs>` | What to fix (always copied first; `examples/` is protected) |
| `--runner nexus-codex\|nexus-claude\|command\|mock` | Fix runner (default `nexus-claude`) |
| `--nexus-codex-home <dir>`, `--codex-model <id>` | Isolated Codex home and optional model; home also accepts `PTS_NEXUS_CODEX_HOME` |
| `--nexus-settings <file>` | Isolated Claude Code settings (default `~/.nexus-playtest-claude/settings.json`; `PTS_NEXUS_SETTINGS` also works) |
| `--claude-bin`, `--claude-model` | `claude` executable and optional `--model` |
| `--runner-cmd <cmd>` | For `command`: runs in the working copy with `PTS_FIX_PROMPT`, `PTS_WORKDIR`, `PTS_REPRO`, `PTS_TARGET` set; prompt also on stdin |
| `--max-iterations <n>` | Fix → verify rounds (default 2) |
| `--workdir <dir>`, `--cleanup` | Working-copy location (default: fresh temp dir) and removal afterwards |

Exit code `0` = fixed (repro.spec.ts passes **and** the swarm re-run reports 0 faults) or already clean;
`1` = not fixed / runner failed. Output (`playtest-out/fix/<target>/`): `before/` and `after/` swarm
artifacts, `prompt-<n>.md`, `logs/` (runner + Playwright logs, credentials redacted),
`fix.diff`, `fix-summary.json`, `fix-report.html`.

## Live dashboard reference

| Endpoint | |
| --- | --- |
| `GET /` | Single-file dashboard (no CDN, no build step) |
| `GET /events` | SSE stream; full history first, then live; resumes with `Last-Event-ID` |
| `GET /api/state`, `GET /api/events?since=<seq>` | Aggregates / raw event log (for export and replay) |
| `POST /api/trigger {"target":"vibe-checkout"\|"fix:vibe-checkout"…}` | Start a run (`live` only; one at a time → `409` while busy) |
| `GET /frames/<id>`, `GET /files/<id>` | Frames and artifacts from an allow-list — absolute paths are never sent to the browser |

Options: `--live`, `--live-port <n>` (default 4777, `0` = any), `--live-hold <s>` (keep serving after
the run). `playtestswarm live` keeps serving until Ctrl-C; its triggered fix loops use `--runner`
(default `mock`).

## Development

```bash
npm run build       # tsc -b (project references)
npm run typecheck   # tsc -b --force
npm test            # unit + integration (real Chromium, ffmpeg, replay sandbox, fix loop) + Playwright E2E of the dashboard
npm run test:e2e    # dashboard E2E only; HD screenshots → playtest-out/e2e/
npm run demo        # build + demo --offline-heuristic
npm run live        # dashboard with browser triggers
npm run fix:demo    # fix loop on vibe-checkout with the offline mock runner
```

Requirements: Node ≥ 22, ffmpeg, Playwright Chromium. Linux and macOS.

## License

[MIT](LICENSE) © 2026 playtest-swarm contributors. iDroid is a separate GPL-3.0 project and is
only driven over ADB; none of its code is included.
