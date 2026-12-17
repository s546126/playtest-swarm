# Fix request: 0 deterministic fault(s) in `vibe-checkout`

You are fixing bugs found by PlaytestSwarm, a swarm of persona-driven play-test agents. Every fault below was detected by a deterministic rule (no model judgement) and comes with a minimal, seeded, fake-clock replay that reproduces it.

## Context

- Target: `web` → `http://127.0.0.1:<port>/`
- Source: `.`
- Swarm mode: offline-heuristic (--offline-heuristic requested), seed 1337, 7 sessions
- Repro tests: `<out>/fix/vibe-checkout/after/repro.spec.ts`

## Rules

1. Fix the root cause of each fault with the smallest reasonable diff; do not refactor unrelated code.
2. Keep the Playtest Probe (`window.__PLAYTEST_PROBE__`) and element ids intact — the tests rely on them.
3. Do not weaken, skip or delete the repro tests.
4. Explain each fix in one or two sentences, referencing the fault id (F1, F2, …).

## Faults

## Definition of done

```bash
npx playwright test -c playwright.repro.config.ts   # every test in <out>/fix/vibe-checkout/after/repro.spec.ts passes
playtestswarm fix (re-run by the harness)   # the swarm reports 0 faults
```
