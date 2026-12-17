# PlaytestSwarm — 2:40 demo script (ready to record)

Part B (live Fireworks Nexus repair) **has run** — see [demo-evidence](demo-evidence/README.md).
This script is meant to be followed as-is on the recording machine (Mac mini). Every number
spoken below comes from that verified run; if a fresh on-camera run produces different numbers,
read the new numbers from its `fix-summary.json` instead and say so.

Before recording: hide notifications, account UI, the browser address bar history and any
terminal prompt that shows a username or hostname (e.g. `PS1='$ '`). Do not show
`config.toml`, `nexus codex on` output that contains a key, or any global agent settings.
Use a fresh `--out` folder under the repo so on-screen paths are relative.

## Required line (official, must be spoken verbatim)

> **"My favorite feature about Fireworks Nexus is…** how it plugs my coding agent straight into
> the repair step — Codex fixed all three bugs in about ten seconds, and PlaytestSwarm then
> proved the fix on its own."

## Shot list

| Time | Screen / action | Narration |
| --- | --- | --- |
| 0:00–0:15 | Title card, then vibe-checkout at 390 px width | "Vibe-coded apps look finished until a coupon button does nothing, a double click crashes, and checkout falls off a phone screen. PlaytestSwarm finds these and proves the fix." |
| 0:15–0:45 | Start the live command (below). Live Swarm Dashboard: persona lanes, fault cards with red boxes | "Four personas play a throw-away copy of the app. Plain rules, not a model, decide what counts as a bug. Seven sessions, two hundred actions, three faults in about seven seconds." |
| 0:45–1:05 | Before repro: `0 passed, 3 failed`; open `before/fix-prompt.md` briefly | "Each bug becomes a minimal replay test. Before the fix, all three must fail — 0 out of 3 passing." |
| 1:05–1:35 | Runner line `fix #1: nexus-codex…` → `ok — codex finished in 1 turns (10.3s)` | **Say the required line above.** Then: "Codex runs through Fireworks Nexus with its own isolated home folder, gets the evidence on stdin, and edits only the copy." |
| 1:35–2:00 | `fix.diff` (5 lines added, 4 removed) next to `runner-result.md` | "One turn, one iteration: a null guard, the right button selector, and a wrapping layout. Agent-reported tokens: about 53 thousand in, 39 thousand of them cached, 2 thousand out." |
| 2:00–2:25 | `fix-report.html`: repro 3/3 green, fresh swarm 0 faults, source untouched | "Success needs two independent gates: all 3 replays pass, and a brand-new swarm finds zero faults. The original source is untouched. 43.6 seconds end to end." |
| 2:25–2:40 | Closing title: repo URL + "MIT" | "From bug to verified fix in under a minute. PlaytestSwarm — open source, MIT." |

If any gate fails on camera, show the failure as it is; do not cut to the archived run
without saying "this is the earlier recorded run".

## Commands

Live run for the recording (needs the isolated Nexus setup from the README already done):

```bash
npm run build
node packages/cli/dist/src/main.js fix --target vibe-checkout --runner nexus-codex \
  --nexus-codex-home ~/.nexus-playtest-codex --offline-heuristic \
  --out playtest-out/video --live --live-hold 180
```

`--offline-heuristic` only switches the swarm personas to heuristics; the repair step is the
live Nexus call. Fully offline fallback (label it "offline mock — not a model fix" on screen):

```bash
node packages/cli/dist/src/main.js fix --target vibe-checkout --runner mock \
  --offline-heuristic --out playtest-out/part-a --live --live-hold 180
```

## Reference numbers (verified run, 2026-12-16, commit `6bb8fc7`)

| | |
| --- | --- |
| End-to-end | 43.6 s |
| Model repair (nexus-codex) | 10.3 s, 1 turn, 1 iteration |
| Repro | 0/3 → 3/3 passing |
| Fresh swarm after fix | 0 faults |
| Diff | `app.js +3/-2`, `style.css +2/-2` |
| Tokens (agent-reported) | input 52,895 · cached 39,014 · output 2,084 |

## After recording

- Video file: rendered on the Mac mini 2026-12-17 as `demo/playtest-swarm-demo.mp4` (local only, git-ignored;
  87.6 s, 1920×1080 H.264 + AAC, Samantha TTS narration, burned-in captions). The Live Swarm Dashboard
  segment is a real run on the Mac mini (offline-heuristic personas, labelled on screen); the Nexus repair,
  diff and fix report are the archived 2026-12-16 live run, labelled "archived live run" on screen.
  This 87.6 s cut is the final submission video (owner decision, 2026-12-17). Upload, then fill `[VIDEO_URL_PENDING]` in
  README.md and SUBMISSION_DRAFT.md.
- Check every frame for keys, emails, usernames, hostnames and absolute home paths before upload.

The X draft (X only, @s546126nw) is in SUBMISSION_DRAFT.md. No publishing, remote creation, push
or form submission is part of this preparation.
