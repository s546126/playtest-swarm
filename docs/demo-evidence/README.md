# Demo evidence — live Fireworks Nexus fix loop (Part B)

Real, redacted artifacts from one live run of

```bash
node packages/cli/dist/src/main.js fix --target vibe-checkout --runner nexus-codex \
  --nexus-codex-home ~/.nexus-playtest-codex --offline-heuristic --out <out>
```

on commit `6bb8fc7` (Linux dev box, 2026-12-16 23:18 PT). The fix runner was **Codex CLI routed
through Fireworks Nexus** (`nexus codex on`, isolated `CODEX_HOME`, model `auto`).
`--offline-heuristic` only means the swarm personas used deterministic heuristics; the repair
step was a live model call.

## Measured results

| Metric | Value | Source |
| --- | --- | --- |
| End-to-end (`fix` command) | **43.6 s** (`totalMs` 43,636) | `fix-summary.json` → `timings` |
| Swarm before / model repair / verify | 17.9 s / **10.3 s** / 13.8 s | `timings.swarmBeforeMs` / `runnerMs` / `verifyMs` |
| Fix iterations | **1** (codex finished in 1 turn) | `iterations[0].runner` |
| Faults found before | 3 (2 critical, 1 major) in 7 sessions / 200 actions | `before.swarm` |
| Repro before → after | **0/3 → 3/3** passing | `before.repro`, `iterations[0].repro` |
| Fresh swarm after fix | **0 faults** (7 sessions / 200 actions) | `iterations[0].swarm` |
| Patch | `app.js +3/-2`, `style.css +2/-2` (**+5/-4**) | `fix.diff` |
| Source untouched | yes (hash checked) | `verified.sourceUntouched` |
| Tokens (agent-reported, Codex JSONL `turn.completed`) | input **52,895** · cached input **39,014** · output **2,084** (of which reasoning 1,282) | `evidence-nexus.txt` |

Token counts are what the agent reported for this run — not a billing estimate.

## Files

| File | What it is |
| --- | --- |
| `nexus-codex-vibe-checkout/fix-summary.json` | Machine-readable result of the whole loop |
| `nexus-codex-vibe-checkout/fix-report.html` | Before/after report (open in a browser) |
| `nexus-codex-vibe-checkout/fix.diff` | The exact patch the model wrote to the working copy |
| `nexus-codex-vibe-checkout/runner-result.md` | The agent's own final summary of its three fixes |
| `nexus-codex-vibe-checkout/fix-console.txt` | Console output of the `fix` command |
| `nexus-codex-vibe-checkout/evidence-nexus.txt` | Redacted `nexus codex status` and the token telemetry line |
| `nexus-codex-vibe-checkout/before/`, `after/` | Swarm `report.html` (frames inlined), `repro.spec.ts`, `fix-prompt.md`, `replay.mp4` |

Not included: raw per-frame PNG folders (≈17 MB, already inlined in `report.html`), the full
runner JSONL log and Playwright logs.

## Redaction applied

Absolute local paths were replaced with placeholders: `<out>` (output root), `<tmp-working-copy>`
(temporary copy of the app), `<isolated-CODEX_HOME>` (isolated Codex home), `<repo>` (checkout).
The random local server port is `127.0.0.1:<port>`. Start/end wall-clock lines were dropped from
`evidence-nexus.txt`. No API key, token, email address, username or internal host appears in
these files; the Fireworks key exists only in the isolated `config.toml`, which is not here.
