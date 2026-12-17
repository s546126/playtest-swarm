# Neon Jumper (demo target)

A tiny canvas side-scroller: run right, jump the neon walls, reach the beacon. Controls: ← → move,
Space / ↑ jump, P pause; on screens ≤ 820 px there are touch buttons.

It exposes the read-only **Playtest Probe** `window.__PLAYTEST_PROBE__()` (`scene`, `progress`,
`x`, `y`, `mode`, `combo`) so detectors can see game state without screen-scraping.

## Planted bugs (intentional)

| # | Bug | Where | Detector |
| --- | --- | --- | --- |
| 1 | **Wall-clip softlock** — jumping while pressed against a wall triggers a ledge grab whose inset has the wrong sign (`LEDGE_INSET = 10`, should be `-2`); the runner is snapped *into* the wall, the climb is cancelled because it overlaps geometry, and input is ignored forever. | `game.js` `update()` | `SoftlockFreeze` |
| 2 | **Rapid-jump TypeError** — every jump press takes 2 trail particles from a 6-slot pool; more than 3 presses within ~0.5 s make `pool.pop()` return `undefined` → `TypeError: Cannot set properties of undefined (setting 'x')`. | `game.js` `spawnJumpTrail()` | `ConsoleError` |
| 3 | **Narrow-screen HUD overlap** — at ≤ 480 px the HUD is pinned to the bottom with a higher `z-index` and pointer events, covering ◀ II JUMP ▶. | `style.css` | `LayoutOverflow` |

Machine-readable catalogue: [`expected-faults.json`](expected-faults.json).
