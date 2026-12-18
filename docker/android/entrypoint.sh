#!/usr/bin/env bash
# Boots headless Android emulators, then runs `agentthumbs serve` (or any
# command) next to them. Stops the emulators cleanly on SIGTERM.
#
# Environment:
#   ACCEPT_ANDROID_SDK_LICENSE  must be "yes": you accept the Android SDK License
#                               (https://developer.android.com/studio/terms) before
#                               a system image is downloaded
#   EMULATORS                   how many emulators to boot (default 1)
#   API_LEVEL                   Android API level (default 34)
#   IMAGE_TAG                   system image tag (default google_apis; it allows
#                               adb root, which prepare needs to change the language)
#   ABI                         system image ABI (default x86_64)
#   DEVICE                      avdmanager device profile (default pixel_6)
#   EMULATOR_MEMORY_MB          RAM per emulator (default 2048)
#   EMULATOR_ARGS               extra emulator arguments
#   FRESH_START                 1 (default): every start boots from the clean
#                               snapshot taken after the first boot, and nothing a
#                               run changes is saved. 0: keep state across restarts
#   BOOT_TIMEOUT                seconds to wait for each emulator (default 600)
#   AGENTTHUMBS_NAME            connector name for serve (default: the host name)
#   AGENTTHUMBS_TOKEN, AGENTTHUMBS_RELAY_URL, AGENTTHUMBS_RELAY_TOKEN,
#   AGENTTHUMBS_NO_PREPARE      read by `agentthumbs serve` itself
#
# Commands: `serve [serve options]` (default), or any command, which runs once
# the emulators are up; the container stops when it exits.
set -Eeuo pipefail

EMULATORS="${EMULATORS:-1}"
API_LEVEL="${API_LEVEL:-34}"
IMAGE_TAG="${IMAGE_TAG:-google_apis}"
ABI="${ABI:-x86_64}"
DEVICE="${DEVICE:-pixel_6}"
EMULATOR_MEMORY_MB="${EMULATOR_MEMORY_MB:-2048}"
EMULATOR_ARGS="${EMULATOR_ARGS:-}"
FRESH_START="${FRESH_START:-1}"
BOOT_TIMEOUT="${BOOT_TIMEOUT:-600}"
DATA=/opt/android-sdk-data
STATE=/run/agentthumbs-android
PACKAGE="system-images;android-${API_LEVEL};${IMAGE_TAG};${ABI}"

log() { echo "[android] $*" >&2; }
die() { echo "[android] error: $*" >&2; exit 1; }

if [[ "${ACCEPT_ANDROID_SDK_LICENSE:-}" != "yes" ]]; then
  cat >&2 <<'MSG'
This image downloads an Android system image on first start, which is covered by
the Android Software Development Kit License Agreement:
  https://developer.android.com/studio/terms

Read it, and if you accept it, start the container again with
  -e ACCEPT_ANDROID_SDK_LICENSE=yes
MSG
  exit 64
fi

[[ "$EMULATORS" =~ ^[1-9][0-9]*$ ]] || die "EMULATORS must be a whole number of at least 1 (got \"$EMULATORS\")."
[[ "$API_LEVEL" =~ ^[0-9]+$ ]] || die "API_LEVEL must be a number (got \"$API_LEVEL\")."
[[ "$IMAGE_TAG$ABI$DEVICE" =~ ^[A-Za-z0-9_.-]+$ ]] || die "IMAGE_TAG, ABI and DEVICE take letters, digits, dots, dashes and underscores."
if [[ ! -r /dev/kvm || ! -w /dev/kvm ]]; then
  die "/dev/kvm is missing or not accessible. Run on a Linux host with KVM and pass --device /dev/kvm.
Docker Desktop on macOS and Windows cannot run these emulators."
fi

mkdir -p "$STATE" "$DATA/system-images" "$ANDROID_AVD_HOME" "$ANDROID_EMULATOR_HOME"
rm -f "$STATE/ready"

declare -a EMULATOR_PIDS=()
CHILD=""

shutdown() {
  local code=$?
  trap - TERM INT EXIT
  log "stopping"
  if [[ -n "$CHILD" ]] && kill -0 "$CHILD" 2>/dev/null; then
    kill -TERM "$CHILD" 2>/dev/null || true
    wait "$CHILD" 2>/dev/null || true
  fi
  for i in $(seq 1 "$EMULATORS"); do
    adb -s "$(serial "$i")" emu kill >/dev/null 2>&1 || true
  done
  # Give the emulators a moment to close their disks, then make sure they are gone.
  for _ in $(seq 1 20); do
    local alive=0
    for pid in "${EMULATOR_PIDS[@]}"; do kill -0 "$pid" 2>/dev/null && alive=1; done
    [[ $alive -eq 0 ]] && break
    sleep 1
  done
  for pid in "${EMULATOR_PIDS[@]}"; do kill -KILL "$pid" 2>/dev/null || true; done
  adb kill-server >/dev/null 2>&1 || true
  rm -f "$STATE/ready"
  exit "$code"
}
trap shutdown EXIT
# docker stop: a clean shutdown, so exit 0.
trap 'exit 0' TERM
trap 'exit 130' INT

serial() { echo "emulator-$((5552 + 2 * $1))"; }
avd_name() { echo "agentthumbs-${API_LEVEL}-$1"; }

# --- system image (into the volume, after the licence is accepted) --------
yes 2>/dev/null | sdkmanager --licenses >/dev/null || true
if [[ ! -d "$DATA/system-images/android-${API_LEVEL}/${IMAGE_TAG}/${ABI}" ]]; then
  log "downloading $PACKAGE (once; kept in the $DATA volume)"
  sdkmanager --install "$PACKAGE" >/dev/null || die "sdkmanager could not install $PACKAGE."
fi

# --- AVDs ------------------------------------------------------------------
for i in $(seq 1 "$EMULATORS"); do
  name="$(avd_name "$i")"
  if [[ ! -d "$ANDROID_AVD_HOME/$name.avd" ]]; then
    log "creating AVD $name"
    echo no | avdmanager --silent create avd --force --name "$name" --package "$PACKAGE" --device "$DEVICE" >/dev/null
    {
      echo "hw.ramSize=${EMULATOR_MEMORY_MB}"
      echo "hw.keyboard=yes"
      echo "disk.dataPartition.size=6G"
    } >> "$ANDROID_AVD_HOME/$name.avd/config.ini"
  fi
done

# --- boot --------------------------------------------------------------------
adb start-server >/dev/null
for i in $(seq 1 "$EMULATORS"); do
  name="$(avd_name "$i")"
  port=$((5552 + 2 * i))
  args=(-avd "$name" -port "$port" -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect -accel on)
  if [[ "$FRESH_START" == "1" ]]; then
    if [[ -f "$ANDROID_AVD_HOME/$name.avd/.clean-snapshot" ]]; then
      args+=(-snapshot clean -no-snapshot-save)
    else
      args+=(-no-snapshot-load -no-snapshot-save)
    fi
  fi
  # shellcheck disable=SC2206 # EMULATOR_ARGS is a list of words on purpose
  [[ -n "$EMULATOR_ARGS" ]] && args+=($EMULATOR_ARGS)
  log "booting $name on $(serial "$i")"
  emulator "${args[@]}" >"$STATE/$name.log" 2>&1 &
  EMULATOR_PIDS+=("$!")
done

wait_for_boot() {
  local serial="$1" pid="$2" deadline=$((SECONDS + BOOT_TIMEOUT))
  while (( SECONDS < deadline )); do
    kill -0 "$pid" 2>/dev/null || return 2
    if [[ "$(adb -s "$serial" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == "1" ]]; then
      return 0
    fi
    sleep 3
  done
  return 1
}

for i in $(seq 1 "$EMULATORS"); do
  name="$(avd_name "$i")"
  s="$(serial "$i")"
  if ! wait_for_boot "$s" "${EMULATOR_PIDS[$((i - 1))]}"; then
    tail -n 30 "$STATE/$name.log" >&2 || true
    die "$name did not boot within ${BOOT_TIMEOUT}s (log above)."
  fi
  # Animations off: screens settle faster and screenshots are stable.
  for key in window_animation_scale transition_animation_scale animator_duration_scale; do
    adb -s "$s" shell settings put global "$key" 0 >/dev/null 2>&1 || true
  done
  if [[ "$FRESH_START" == "1" && ! -f "$ANDROID_AVD_HOME/$name.avd/.clean-snapshot" ]]; then
    # First boot: keep this clean state as a snapshot, so later starts take seconds.
    if adb -s "$s" emu avd snapshot save clean 2>/dev/null | grep -q OK; then
      touch "$ANDROID_AVD_HOME/$name.avd/.clean-snapshot"
      log "$name: saved a clean snapshot for fast starts"
    fi
  fi
  log "$name ready ($s)"
done
touch "$STATE/ready"

# --- command -----------------------------------------------------------------
if [[ $# -eq 0 || "$1" == "serve" ]]; then
  [[ $# -gt 0 ]] && shift
  set -- agentthumbs serve --name "${AGENTTHUMBS_NAME:-$(hostname)}" "$@"
fi
log "running: $1 ${2:-}"
"$@" &
CHILD=$!
set +e
wait "$CHILD"
code=$?
set -e
CHILD=""
exit "$code"
