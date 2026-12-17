# Redroid sandbox (AdbMobileSandbox)

`AdbMobileSandbox` talks to any ADB endpoint: a USB phone, the Android Emulator, or the
[Redroid](https://github.com/remote-android/redroid-doc) container defined in
[`docker-compose.yml`](docker-compose.yml).

| Requirement | Why |
| --- | --- |
| Kernel binder (`binder_linux` module or `CONFIG_ANDROID_BINDERFS`) | Android IPC; Redroid will not boot without it |
| `ashmem_linux` (Android ≤ 11 images only) | legacy shared memory |
| `privileged: true` | binder / binderfs device access |
| Matching CPU architecture | no instruction translation |
| **No** `/dev/kvm` needed | Redroid is a container; KVM is only needed by VM-based emulators |

The sandbox uses only stock ADB features — `screencap -p`, `input tap|swipe|text|keyevent`,
`logcat -v threadtime`, `dumpsys window`, `wm size`, `uiautomator dump`, `pidof` — so no
instrumentation APK is installed on the device.

```bash
docker compose -f sandboxes/redroid/docker-compose.yml up -d
adb connect 127.0.0.1:5555
npx playtestswarm run --adb com.your.app --serial 127.0.0.1:5555 --offline-heuristic
```

Note: the reference build machine used to develop Phase 1 has no binder/KVM, so the ADB
driver is covered by unit tests against a scripted fake `adb`; real-device runs are expected
on a host that meets the table above.
