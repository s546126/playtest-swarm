# iDroid bridge (IDroidBridgeSandbox)

[iDroid](https://github.com/tiann/iDroid) runs an unmodified iOS userland on an arm64 Android
phone inside an ordinary app: `ikernel` intercepts iOS system calls via `seccomp` and plays the
role of XNU. PlaytestSwarm treats it as a black box and talks to it **only over ADB** — no iDroid
code is copied, linked or redistributed here (iDroid is GPL-3.0; this repository is MIT).

## Modes

| Mode | Needs | What it does |
| --- | --- | --- |
| `device` | arm64 Android host running the iDroid app (package `dev.idroid.panel`), `adb` | `screencap` frames, `input tap/swipe` touches, `logcat`, plus `run-as dev.idroid.panel cat files/ikernel.log` tailing for crash (`exited on signal`, `Terminating app due to uncaught exception`, `EXC_*`) and watchdog (`0x8badf00d`) signatures |
| `replay` | nothing (any x86_64/arm64 host) | **Deterministic Replay Sandbox**: runs a mobile app *model* (`examples/idroid-mock-app/app.mjs`) on a virtual clock and virtual main thread, rasterises frames with a built-in PNG renderer and emits iOS/ikernel-style crash, ANR and watchdog logs |

Replay mode exists so that evaluation machines without KVM, binder or an ARM phone can still run
the whole mobile/iOS playtest pipeline — swarm → detectors → minimised repro → report → video.

## Mounting a real iDroid host

1. Meet iDroid's own requirements (arm64 with LSE atomics, suitable kernel, ≥ 6 GB RAM,
   ~50 GB free) and follow its first-run guide; see the upstream README / KNOWN-ISSUES.
2. Enable USB debugging and connect the phone (`adb devices` must list it).
3. Run `scripts/setup-idroid.sh` — it only *checks* the host (ABI, Android version, iDroid
   package, `run-as` log access) and optionally installs an APK **you** provide via
   `IDROID_APK=/path/to/iDroid.apk`. It never downloads firmware or APKs.
4. Boot iOS inside iDroid and open the app under test (sideload an unencrypted `.ipa` through
   iDroid's own "Install in iOS" flow).
5. `npx playtestswarm run --idroid-device --serial <serial> --offline-heuristic`

Assumptions that may change upstream (verify against the current iDroid docs): the Android
package id `dev.idroid.panel`, the log path `files/ikernel.log` readable via `run-as`, and the
optional panel link on TCP 27042 (`adb forward tcp:27042 tcp:27042`), which PlaytestSwarm does
not use in Phase 1. All three are configurable in `IDroidDeviceOptions`.

## Replay mode

```bash
# swarm exploration
npx playtestswarm run --mobile-replay examples/idroid-mock-app/app.mjs --offline-heuristic
# replay a recorded flow deterministically
npx playtestswarm run --mobile-replay examples/idroid-mock-app/app.mjs \
  --flow examples/idroid-mock-app/flows/sync-double-tap.json --offline-heuristic
```
