#!/usr/bin/env bash
# Pre-flight checks for mounting an iDroid (github.com/tiann/iDroid) Android host as a
# PlaytestSwarm IDroidBridgeSandbox target. Read-only unless IDROID_APK is set.
#
#   ANDROID_SERIAL=<serial> scripts/setup-idroid.sh
#   IDROID_APK=/path/to/iDroid.apk scripts/setup-idroid.sh    # also installs the APK you provide
#
# This script never downloads anything, never touches iOS firmware and never logs into accounts.
set -euo pipefail

PKG="${IDROID_PACKAGE:-dev.idroid.panel}"
LOG="${IDROID_LOG:-files/ikernel.log}"
ADB="${ADB:-adb}"
ok() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
fail() { printf '  \033[31m✗\033[0m %s\n' "$*"; exit 1; }

echo "PlaytestSwarm · iDroid host pre-flight"
command -v "$ADB" >/dev/null 2>&1 || fail "adb not found (install Android platform-tools or set ADB=...)"
ok "adb: $("$ADB" version | head -1)"

state="$("$ADB" get-state 2>/dev/null || true)"
[[ "$state" == "device" ]] || fail "no device in 'device' state (adb devices; set ANDROID_SERIAL when several are attached)"
ok "device: ${ANDROID_SERIAL:-$("$ADB" get-serialno)}"

abi="$("$ADB" shell getprop ro.product.cpu.abi | tr -d '\r')"
[[ "$abi" == arm64-v8a ]] && ok "ABI $abi" || fail "ABI $abi — iDroid needs an arm64 host"

sdk="$("$ADB" shell getprop ro.build.version.sdk | tr -d '\r')"
ok "Android SDK $sdk (Vulkan rendering in iDroid needs >= 30; CPU rendering otherwise)"

kernel="$("$ADB" shell uname -r | tr -d '\r')"
ok "kernel $kernel (see iDroid KNOWN-ISSUES for kernel / PAC requirements)"

mem_kb="$("$ADB" shell grep MemTotal /proc/meminfo | awk '{print $2}' | tr -d '\r')"
(( mem_kb >= 6000000 )) && ok "RAM $((mem_kb / 1024)) MiB" || warn "RAM $((mem_kb / 1024)) MiB — iDroid recommends >= 6 GB"

if [[ -n "${IDROID_APK:-}" ]]; then
  [[ -f "$IDROID_APK" ]] || fail "IDROID_APK=$IDROID_APK does not exist"
  "$ADB" install -r "$IDROID_APK" >/dev/null && ok "installed $(basename "$IDROID_APK")"
fi

if "$ADB" shell pm path "$PKG" >/dev/null 2>&1; then
  ok "iDroid package $PKG is installed"
else
  fail "iDroid package $PKG not installed — install the upstream release APK yourself (or set IDROID_APK)"
fi

if "$ADB" shell run-as "$PKG" ls "$LOG" >/dev/null 2>&1; then
  ok "ikernel log readable via run-as ($LOG)"
else
  warn "cannot read $LOG via run-as (release builds may not be debuggable); crash detection falls back to logcat"
fi

echo
echo "Next: boot iOS inside iDroid, open the app under test, then run:"
echo "  npx playtestswarm run --idroid-device --serial ${ANDROID_SERIAL:-<serial>} --offline-heuristic"
