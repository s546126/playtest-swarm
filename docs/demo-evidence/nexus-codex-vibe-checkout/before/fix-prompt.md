# Fix request: 3 deterministic fault(s) in `vibe-checkout`

You are fixing bugs found by PlaytestSwarm, a swarm of persona-driven play-test agents. Every fault below was detected by a deterministic rule (no model judgement) and comes with a minimal, seeded, fake-clock replay that reproduces it.

## Context

- Target: `web` → `http://127.0.0.1:<port>/`
- Source: `.`
- Swarm mode: offline-heuristic (--offline-heuristic requested), seed 1337, 7 sessions
- Repro tests: `<out>/fix/vibe-checkout/before/repro.spec.ts`

## Rules

1. Fix the root cause of each fault with the smallest reasonable diff; do not refactor unrelated code.
2. Keep the Playtest Probe (`window.__PLAYTEST_PROBE__`) and element ids intact — the tests rely on them.
3. Do not weaken, skip or delete the repro tests.
4. Explain each fix in one or two sentences, referencing the fault id (F1, F2, …).

## Faults

### F1 · ConsoleError/uncaught-exception · critical

**Uncaught TypeError**

> TypeError: Cannot read properties of undefined (reading 'line')

- Found by: chaos-gremlin @ desktop-1280x800 (step 5)
- Deterministic repro: 1 action(s) (minimised from 5), verified by clean replay — test `F1 [ConsoleError/uncaught-exception] …` in `<out>/fix/vibe-checkout/before/repro.spec.ts`
- Steps:
  1. `{"kind":"burstClick","target":"#lines > li:nth-of-type(1) > span:nth-of-type(2) > button:nth-of-type(2)","count":4,"intervalMs":55}`

Evidence:
```json
{
  "message": "TypeError: Cannot read properties of undefined (reading 'line')",
  "location": "",
  "trigger": "burstClick:#lines > li:nth-of-type(1) > span:nth-of-type(2) > button:nth-of-type(2)",
  "logT": 830
}
```

### F2 · LayoutOverflow/offscreen-control · critical

**"Place order →" pushed outside the 390px viewport**

> #place-order spans x=348..518 but the viewport is 390px wide and horizontal scrolling is clipped; only 25% of the control is reachable.

- Found by: mobile-viewport-fuzzer @ mobile-390x844 (step 0); mobile-viewport-fuzzer @ mobile-360x740 (step 0)
- Deterministic repro: 0 action(s) (minimised from 0), verified by clean replay — test `F2 [LayoutOverflow/offscreen-control] …` in `<out>/fix/vibe-checkout/before/repro.spec.ts`

Evidence:
```json
{
  "selector": "#place-order",
  "box": {
    "x": 348,
    "y": 552,
    "width": 170,
    "height": 78
  },
  "viewport": {
    "width": 390,
    "height": 844,
    "label": "mobile-390x844",
    "isMobile": true,
    "hasTouch": true,
    "deviceScaleFactor": 1
  },
  "scrollWidth": 518,
  "visibleFraction": 0.24705882352941178
}
```

Suspected code locations:

`app.js:93`
```
   91 |   });
   92 | 
>  93 |   $('#place-order').addEventListener('click', function () {
   94 |     const total = $('#total').textContent;
   95 |     $('#cart-view').hidden = true;
```

`index.html:35`
```
   33 |         <div class="grand">Total <span id="total">$0.00</span></div>
   34 |       </div>
>  35 |       <button id="place-order" type="button">Place order →</button>
   36 |     </section>
   37 |   </main>
```

`style.css:27`
```
   25 | .totals span { float: right; }
   26 | .grand { font-weight: 800; font-size: 18px; }
>  27 | #place-order { min-width: 170px; white-space: nowrap; font-size: 17px; }
   28 | 
```

### F3 · DeadClick/no-response · major

**Dead click on "Apply"**

> Clicking #apply-coupon (visible, enabled, unobstructed) produced no DOM mutation, no navigation, no state change and no log within 232 ms.

- Found by: mobile-viewport-fuzzer @ mobile-390x844 (step 3); mobile-viewport-fuzzer @ mobile-360x740 (step 9); mobile-viewport-fuzzer @ tablet-768x1024 (step 10); mobile-viewport-fuzzer @ desktop-1280x800 (step 10); speedrunner @ desktop-1280x800 (step 17); clueless-newbie @ desktop-1280x800 (step 20)
- Deterministic repro: 1 action(s) (minimised from 3), verified by clean replay — test `F3 [DeadClick/no-response] …` in `<out>/fix/vibe-checkout/before/repro.spec.ts`
- Steps:
  1. `{"kind":"click","target":"#apply-coupon"}`

Evidence:
```json
{
  "selector": "#apply-coupon",
  "text": "Apply",
  "box": {
    "x": 279,
    "y": 447,
    "width": 69,
    "height": 40
  },
  "mutationsBefore": 98,
  "mutationsAfter": 98,
  "stateDigest": "28d0e1c76524c14491cc5ac1391a78d8e1b6938b",
  "url": "http://127.0.0.1:<port>/",
  "settleMs": 232
}
```

Suspected code locations:

`app.js:5`
```
    3 |  * Intentional, reproducible bugs (see README.md):
    4 |  *   1. Dead coupon button: the click handler is bound to `#coupon-apply`, but the
>   5 |  *      button's id is `apply-coupon`, so "Apply" does nothing at all.
    6 |  *   2. Quantity race: every +/− click schedules a simulated repricing request (180 ms).
    7 |  *      Clicking twice inside that window overwrites the in-flight entry; the first
```

`index.html:25`
```
   23 |     <section class="coupon" aria-label="Coupon">
   24 |       <input id="coupon-code" placeholder="Coupon code" aria-label="Coupon code" />
>  25 |       <button id="apply-coupon" type="button">Apply</button>
   26 |       <p id="coupon-msg" role="status"></p>
   27 |     </section>
```

## Definition of done

```bash
npx playwright test -c playwright.repro.config.ts   # every test in <out>/fix/vibe-checkout/before/repro.spec.ts passes
playtestswarm fix (re-run by the harness)   # the swarm reports 0 faults
```
