# Stilrent Web Example Harness

Stilrent treats the web target as a first-class library backend:

- **Library side (inside Stilrent)**:
  - `src/web/` — Pure-Dunder `wasm32` runtime, FFI bindings, and Prisma live WGSL WebGPU renderer (`AppRunner::run_pure` automatically mounts on Web when compiled with `--target wasm32`).
  - `web/stilrent-web.js` — Reusable zero-dependency ES module host adapter (`mountStilrentApp(canvas, wasmUrl, options)`).
- **App side (this directory)**:
  - `build.sh` — Compiles a Stilrent app (default: `examples/hem`) to `dist/<app>.wasm`.
  - `index.html` — Minimal full-viewport HTML shell mounting the compiled `.wasm` onto a `<canvas>`.

## Quick Start

```bash
# 1. Compile the unmodified Hem flagship app for WebAssembly + WebGPU
./examples/web/build.sh hem

# 2. Serve the repository root over HTTP
python3 -m http.server 8765

# 3. Open in Chrome/Edge (113+) or Safari (26+) with WebGPU enabled
open http://127.0.0.1:8765/examples/web/
```
