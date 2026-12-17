# PocketNotes (mock iOS app for the Deterministic Replay Sandbox)

`app.mjs` is a pure state-machine model of a small notes app (onboarding → notes list →
compose / detail / settings) that `IDroidBridgeSandbox` runs in **replay mode** on a virtual
clock and a virtual main thread. Frames are rasterised to PNG without a browser, GPU, KVM or
phone, and the sandbox emits iOS/ikernel-style crash and watchdog logs.

## Planted bugs (intentional)

| # | Bug | Trigger | Detector |
| --- | --- | --- | --- |
| 1 | `NSInvalidArgumentException` — inserting a `nil` title into the notes array | *New note* → *Save* with an empty title | `MobileCrash` (crash) |
| 2 | Sync self-deadlock — re-entrant *Sync* waits on the sync semaphore on the main thread | tap *Sync* twice within 0.8 s | `SoftlockFreeze` (ui-freeze) + `MobileCrash` (ANR / `0x8badf00d` after 5 s of queued input) |
| 3 | `NSRangeException` — *Export backup* with zero notes (bonus, harder to reach) | delete both notes → Settings → Export | `MobileCrash` (crash) |

Recorded flows in [`flows/`](flows): `happy-path` (no faults), `crash-empty-title`, `sync-double-tap`.
Machine-readable catalogue: [`expected-faults.json`](expected-faults.json).
