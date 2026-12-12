#!/usr/bin/env bash
# Build and launch a pure-Dunder Stilrent app on iPhone Simulator (or build for physical iPhone with --device).
# Usage:
#   ./scripts/run_ios.sh [example_name] [--device] [--no-open] [-- <app-args...>]
# Example:
#   ./scripts/run_ios.sh prat
#   ./scripts/run_ios.sh prat --device

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT_DIR"

APP_NAME="prat"
DEVICE_MODE=0
OPEN_SIM=1
APP_ARGS=()

if [[ $# -gt 0 && "$1" != --* ]]; then
    APP_NAME="$1"
    shift
fi

while [[ $# -gt 0 ]]; do
    case "$1" in
        --device)
            DEVICE_MODE=1
            shift
            ;;
        --no-open)
            OPEN_SIM=0
            shift
            ;;
        --)
            shift
            APP_ARGS=("$@")
            break
            ;;
        -h|--help)
            echo "Usage: ./scripts/run_ios.sh [example_name] [--device] [--no-open] [-- <app-args...>]"
            exit 0
            ;;
        *)
            echo "Unknown option: $1" >&2
            exit 2
            ;;
    esac
done

APP_CAP="$(echo "${APP_NAME:0:1}" | tr '[:lower:]' '[:upper:]')${APP_NAME:1}"

if [[ "$DEVICE_MODE" -eq 1 ]]; then
    OUT_APP="build/ios-device/${APP_CAP}.app"
    echo "Building ${APP_NAME} for physical iPhone (arm64-ios) -> ${OUT_APP}"
    dunder build --example "$APP_NAME" --app --target arm64-ios -o "$OUT_APP"
    codesign --verify --strict "$OUT_APP"
    echo "Ready: ${OUT_APP} (sign with your Apple Development profile to install on a physical iPhone)"
    exit 0
fi

OUT_APP="build/ios-simulator/${APP_CAP}.app"
echo "Building ${APP_NAME} for iPhone Simulator (arm64-ios-simulator) -> ${OUT_APP}"
dunder build --example "$APP_NAME" --app --target arm64-ios-simulator -o "$OUT_APP"
codesign --verify --strict "$OUT_APP"

BUNDLE_ID="$(plutil -extract CFBundleIdentifier raw "${OUT_APP}/Info.plist")"

# Find a booted simulator or boot the first available iPhone simulator
BOOTED_UDID="$(xcrun simctl list devices booted -j | python3 -c '
import json, sys
data = json.load(sys.stdin)
for rt, devs in data.get("devices", {}).items():
    for d in devs:
        if d.get("state") == "Booted":
            print(d["udid"])
            sys.exit(0)
' || true)"

if [[ -z "$BOOTED_UDID" ]]; then
    BOOTED_UDID="$(xcrun simctl list devices available -j | python3 -c '
import json, sys
data = json.load(sys.stdin)
for rt, devs in data.get("devices", {}).items():
    if "iOS" not in rt: continue
    for d in devs:
        if d.get("isAvailable"):
            print(d["udid"])
            sys.exit(0)
' || true)"
    if [[ -z "$BOOTED_UDID" ]]; then
        echo "No available iPhone Simulator found." >&2
        exit 1
    fi
    echo "Booting iPhone Simulator ${BOOTED_UDID}..."
    xcrun simctl boot "$BOOTED_UDID" 2>/dev/null || true
    xcrun simctl bootstatus "$BOOTED_UDID" -b
fi

if [[ "$OPEN_SIM" -eq 1 ]]; then
    open -b com.apple.iphonesimulator 2>/dev/null || open -a Simulator 2>/dev/null || true
fi

xcrun simctl terminate "$BOOTED_UDID" "$BUNDLE_ID" 2>/dev/null || true
xcrun simctl install "$BOOTED_UDID" "$OUT_APP"
echo "Launching ${BUNDLE_ID} on simulator ${BOOTED_UDID}..."
if [[ ${#APP_ARGS[@]} -gt 0 ]]; then
    xcrun simctl launch "$BOOTED_UDID" "$BUNDLE_ID" "${APP_ARGS[@]}"
else
    xcrun simctl launch "$BOOTED_UDID" "$BUNDLE_ID"
fi
