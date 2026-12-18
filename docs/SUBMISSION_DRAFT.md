# PlaytestSwarm — Fireworks Ultra-fast Buildathon draft

Track: **Indie Solo**. Deadline: **2026-12-20 20:59 PT**. Local preparation only; nothing
submitted or published yet.

Demo video: https://youtu.be/Jfxssj9g2h4 (recorded separately on the Mac mini from [DEMO_SCRIPT.md](DEMO_SCRIPT.md)).

## Pitch

PlaytestSwarm turns persona-driven playtesting into a verifiable repair loop. Four personas
exercise a copied app; deterministic detectors identify faults and generate minimized repros.
Codex CLI + Fireworks Nexus repairs the copy, then the same repro and a fresh swarm must pass.
Claude Code + Fireworks Nexus is also supported with separate isolated configuration.

Example: vibe-checkout has a dead coupon button, a quantity-click race and a narrow-screen
checkout control outside the viewport. In the live run below, Codex CLI + Fireworks Nexus fixed
all three in one turn and both independent gates went green. The separate offline `mock` runner
only demonstrates the verification pipeline; it is never presented as AI output.

## Headline numbers (live run, 2026-12-16)

- **43.6 s** end-to-end: find → reproduce → repair → re-verify
- **10.3 s** model repair (Codex CLI via Fireworks Nexus, 1 turn, 1 iteration)
- Repro **0/3 → 3/3** passing; fresh swarm **0 faults**; original source untouched
- Patch: `app.js +3/-2`, `style.css +2/-2` (+5/−4 lines)
- Agent-reported tokens: input 52,895 · cached 39,014 · output 2,084

## Reproduce Part A — offline

```bash
npm ci
npx playwright install chromium
npm run build
npm run test:unit
npm run test:e2e
node packages/cli/dist/src/main.js fix --target vibe-checkout --runner mock \
  --offline-heuristic --live --live-hold 60
```

Review `playtest-out/fix/vibe-checkout/fix-summary.json`, `fix-report.html`, `fix.diff`,
the failing before repro and passing after repro. Require sourceUntouched, reproPassAfter
and swarmCleanAfter; do not describe a failed gate as success.

## Part B — live nexus-codex evidence (RUN, verified)

Isolated initialization (`nexus codex on --config-path ~/.nexus-playtest-codex/config.toml …`),
then `fix --target vibe-checkout --runner nexus-codex --nexus-codex-home ~/.nexus-playtest-codex
--offline-heuristic`. `--offline-heuristic` only affects the swarm personas; the repair was live.

| Evidence | Value |
| --- | --- |
| Run date / commit / model | 2026-12-16 23:18 PT / `6bb8fc7` / Fireworks Nexus `auto` via Codex CLI |
| Total elapsed / runner wall ms | 43.6 s (43,636 ms) / 10,305 ms (swarm before 17.9 s, verify 13.8 s) |
| Iterations / turns | 1 / 1 |
| Input / cached input / output tokens | 52,895 / 39,014 / 2,084 (reasoning 1,282) — agent-reported, not billing |
| Faults before | 3 (F1 uncaught TypeError, F2 CTA off-screen at 390 px, F3 dead "Apply") |
| Repro before / after, swarm faults after | 0/3 passed / 3/3 passed, 0 faults |
| Diff | `app.js +3/-2`, `style.css +2/-2` |
| Redacted logs and summary path | [`docs/demo-evidence/`](demo-evidence/README.md) |
| Recording / final video URL | rendered on the Mac mini 2026-12-17: `demo/playtest-swarm-demo.mp4` (local only, not committed; 87.6 s, 1920×1080 H.264 + AAC) / https://youtu.be/Jfxssj9g2h4 |

All values come from `fix-summary.json` and the Codex JSONL `turn.completed` line in the
evidence folder. Paths there are redacted; no keys, private email addresses or internal hostnames.

## Required video line

My favorite feature about Fireworks Nexus is…

“…how it plugs my coding agent straight into the repair step — Codex fixed all three bugs in
about ten seconds, and PlaytestSwarm then proved the fix on its own.” See the 2–3 minute [demo script](DEMO_SCRIPT.md).

## X draft — @s546126nw (not posted; X only)

≈266 characters with both links (limit 280) (X counts each URL as 23). Confirm the Fireworks handle and
any official hashtag on the Buildathon page before posting.

```text
PlaytestSwarm: persona agents find real bugs, Codex + @FireworksAI_HQ Nexus fixes a copy, replays prove it.

Live: 43.6s end-to-end, 10.3s model fix, repro 0/3→3/3, re-test 0 faults.

#Buildathon Indie Solo
Demo: https://youtu.be/Jfxssj9g2h4
Code: https://github.com/s546126/playtest-swarm
```

## Publishing procedure (decided: clean single-commit export)

Publish only after the Mac mini video is recorded and its URL is filled in (done: https://youtu.be/Jfxssj9g2h4).
The local history is **not** rewritten; the public repo gets one clean commit of the final tree.

```bash
# from the local checkout, after the video URL commit is on main
E=$(mktemp -d)/playtest-swarm
mkdir -p "$E" && git archive main | tar -x -C "$E" && cd "$E"
git init -q -b main && git add -A
GIT_AUTHOR_NAME='playtest-swarm contributors' GIT_AUTHOR_EMAIL='playtest-swarm@users.noreply.github.com' \
GIT_COMMITTER_NAME='playtest-swarm contributors' GIT_COMMITTER_EMAIL='playtest-swarm@users.noreply.github.com' \
  git commit -q -m 'PlaytestSwarm — Fireworks Ultra-fast Buildathon submission'
git rev-list --count HEAD            # expect 1
git log -p | grep -nE '/home/|/Users/|PRIVATE KEY' || echo clean
# only after explicit go-ahead: create the public repo, add the remote here (export dir only), push
```

The local working repo keeps **0 remotes**. Order after go-ahead: export → public repo + push →
fill `[REPO_URL_PENDING]` → X post → fill https://x.com/s546126nw/status/2133651746312659328 → submit the form.

## Submission form checklist (fill at submit time)

| Field | Value / status |
| --- | --- |
| Project name | PlaytestSwarm |
| Track | Indie Solo |
| One-line description | Persona agent swarm that finds reproducible bugs, has Codex + Fireworks Nexus fix a copy, and proves the fix with replays |
| Long description | "Pitch" + "Headline numbers" sections above |
| Public repository URL | https://github.com/s546126/playtest-swarm (MIT licensed) |
| Demo video URL (88 s, includes the required line; confirm the official length rule) | https://youtu.be/Jfxssj9g2h4 |
| How Fireworks Nexus is used | Codex CLI fix runner routed through Nexus (`--runner nexus-codex`, isolated `CODEX_HOME`); Claude Code via Nexus also supported |
| Evidence / metrics | `docs/demo-evidence/README.md` |
| X post URL | https://x.com/s546126nw/status/2133651746312659328 |
| Team | Solo — `[NAME / CONTACT EMAIL entered by owner in the form only]` |

Repository URL: https://github.com/s546126/playtest-swarm (public, one clean commit).
Demo video: https://youtu.be/Jfxssj9g2h4. Submission form: `[NOT_SUBMITTED]`.
Keep zero git remotes and local main commits only until separately authorized.
