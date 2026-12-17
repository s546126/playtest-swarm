# VibeCart (demo target)

A "vibe-coded" checkout: describe a store vibe to remix the theme, adjust quantities, apply a
coupon (`VIBE10`, `NEON20`) and place the order.

## Planted bugs (intentional)

| # | Bug | Where | Detector |
| --- | --- | --- | --- |
| 1 | **Dead coupon button** — the handler is bound to `#coupon-apply` but the button is `#apply-coupon`; clicking *Apply* does nothing at all. | `app.js` | `DeadClick` |
| 2 | **Quantity race** — each +/− click starts a simulated 180 ms repricing request keyed by line id; a second click inside that window overwrites the in-flight entry, the first response deletes it and the second dereferences `undefined` → `TypeError: Cannot read properties of undefined (reading 'line')`. | `app.js` `reprice()` | `ConsoleError` |
| 3 | **Mobile CTA pushed off-screen** — `.summary` is a `nowrap` flex row with `min-width` totals; at 390 px *Place order* starts at x = 348 and, because `overflow-x` is clipped, can never be scrolled into reach. | `style.css` | `LayoutOverflow` |

Machine-readable catalogue: [`expected-faults.json`](expected-faults.json).
