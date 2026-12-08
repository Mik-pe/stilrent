#!/usr/bin/env bash
# Builds a Stilrent Pure-View example for the browser (wasm32 + WebGPU via Prisma WGSL).
# Usage:
#   ./examples/web/build.sh          # builds examples/hem -> examples/web/dist/hem.wasm
#   ./examples/web/build.sh hem      # explicit example name

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
APP="${1:-hem}"
OUT_DIR="$SCRIPT_DIR/dist"
OUT_WASM="$OUT_DIR/${APP}.wasm"

mkdir -p "$OUT_DIR"

echo "Building Stilrent example '$APP' for wasm32..."
(cd "$ROOT_DIR" && dunder build --example "$APP" --target wasm32 -o "$OUT_WASM")
SIZE_BYTES="$(wc -c < "$OUT_WASM" | tr -d ' ')"
echo "Built $OUT_WASM (${SIZE_BYTES} bytes)"
echo
echo "Serve from repo root and open in a WebGPU-capable browser:"
echo "  python3 -m http.server 8765"
echo "  open http://127.0.0.1:8765/examples/web/?app=${APP}"
