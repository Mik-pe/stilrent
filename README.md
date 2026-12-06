# Stilrent

**A 100% Pure-Dunder, Metal-Backed Modern macOS GUI Framework & 22-App Pro Suite.**

Stilrent is a ground-up, zero-shim native macOS GUI framework written entirely in [Dunder 2.0](https://github.com/mikpe/dunder) — **zero `.c`, `.m`, `.mm`, `.rs`, or `.swift` files**, zero Xcode project, and zero third-party native runtime wrappers. It talks directly to **Metal**, **ImageIO**, **CoreText**, **CoreGraphics**, **QuartzCore**, **CoreVideo**, **AppKit**, **AudioToolbox**, and **SQLite** through Dunder's native FFI and lazy `std.dl` dynamic loading.

- **GPU-First 120Hz ProMotion Renderer (v2)**: Single-pass instanced Metal SDF pipeline (rounded rectangles, Apple squircles, gradients, analytic drop/inner shadows, cubic Beziers, circles, zero-seam vertical-gradient `AreaSlice` trapezoids, single-instance analytic `Arc` rings/donuts, pixel-accurate anti-aliased `DashedLine`s, Cover/Contain SDF-masked `ImageQuad`s with bilinear sampling & border rings, subpixel CoreText glyph atlas, single-draw-call `CellGrid` terminals, and 2-pass compute Liquid Glass frosted backdrop blur with Fresnel refraction & chromatic dispersion).
- **Pure-Dunder macOS ImageIO Hardware Media Pipeline (`src/metal/imageio.ddr`)**: Zero-shim native JPEG, compressed PNG, WebP, HEIC, GIF, and TIFF decoding directly into path-cached Metal textures (`HeadlessApp.load_image_file` / `WindowedApp.load_image_file`), paired with aspect-preserving `ui.image_cover` / `ui.image_contain` and `.image_border(...)`, showcased with bundled photography & artwork in `docs/assets/`.
- **Pro Input Fields (`src/kit/inputs.ddr`) & Pro Data Visualization (`src/extra/charts.ddr`, `src/kit/data.ddr`)**: Recessed `InnerShadow` + 2px outer Focus Halo `text_input_pro` (8 crisp vector icons, validation states, password masking, horizontal scroll clipping, word/line navigation), `search_bar_pro` (`Aa` toggle, match badges, keycaps), multiline `text_area`, and tabular `number_input` steppers — alongside `NiceScale` + Catmull-Rom `LineAreaChart` (silky `AreaSlice` fills + floating Crosshair Tooltips), grouped `BarChartPro`, GPU `Arc` `DonutChart`, and `HistogramPro` (dashed `p50`/`p95`/`p99` percentile pills).
- **Modern Responsive Layout System (`src/layout/responsive.ddr`, `src/kit/responsive.ddr`) & Synchronous 120Hz Live macOS Window Resize**: Effortless Scandinavian/Linear responsiveness built in — `Breakpoint` (`Xs..Xl`), clamped `fluid()`, `auto_fit_cols()`, `adaptive_pad()`, `adaptive_gap()`, `auto_grid()`, `adaptive_stack()`, `wrap_bar()`, `section_card()`, and 3-tier `AdaptiveShell` (Wide desktop + optional right panel, Medium compact sidebar, and Compact `< 620px` frosted Liquid Glass slide-over drawer overlay). Paired with `CAMetalLayer.contentsGravity = topLeft` + atomic `CATransaction` drawable sizing + `WindowedApp.pump_events_responsive` / `run_responsive` for zero-rubber-band 120Hz live corner-drag reflow across `gui_test` and all 22 flagship apps!
- **Zero-AppKit Headless Mode**: Offscreen `MTLTexture` rendering, `HeadlessApp` automation driver (with dynamic `resize(w, h)` multi-breakpoint testing), layout invariant checks, pixel queries, and 2× Retina PNG snapshots run cleanly in CI/SSH with zero WindowServer dependency.
- **Blazing Dunder 2.0 Compile Speed**: Full 100-module framework root (`src/lib.ddr`, 16 subsystems) type-checks in **~73 ms**; all 24 examples (`22 flagship apps + gui_test + perf_bench`) average **~49 ms** (`31–70 ms`) across **203 `.ddr` files (117,891 LOC)** and **240/240 passing headless tests**.
- **22 Bespoke Concept-Art Themes (`docs/concept-art/`)**: Every flagship app ships with a distinct, curated visual design system paired with its reference concept art in `docs/concept-art/<app>.jpg` — spanning Light Architectural Studio, Scandinavian Daylight Ivory, Warm Cream Atelier, Prussian Blueprint, Teenage Engineering Anodized Aluminum & Graphite, Apple Liquid Glass Arctic Frost, Volcanic Obsidian, Deep Forest Slate, Espresso Atelier, and Institutional Obsidian.
- **100% `unsafe`-Free Application Code**: Declarative GPUI/Tailwind-like `Node` DSL and split `WindowedApp.pump_events_responsive` / `render_tree` loop let flagship apps run native 120Hz Metal windows with live resize reflow without a single `unsafe` block.

---

## Architecture — 16 Framework Subsystems (`src/`)

| Subsystem | Path | Highlights |
| :--- | :--- | :--- |
| **Core** | `src/core/` | Arena IDs, 2D geometry (`Vec2`, `Rect`, `Transform2D`), sRGB/OKLCH `Color`, `InputEvent`, `VirtualClock`, `UndoStack<T>`, pure-Dunder PNG encoder/decoder |
| **Reactive** | `src/reactive/` | Fine-grained `Signal<T>` graph w/ batching, analytic closed-form `Spring`, `CubicBezier`, `MotionBank` |
| **Style & Theme** | `src/style/` | Compact `Copy` `Style` + fluent builders, out-of-line `StyleExtras` (gradients, shadows, `Glass`, patterns), `Theme::dark`/`light`/`high_contrast` |
| **Scene & Canvas** | `src/scene/` | 16B-aligned `SdfInstance` (`AreaSlice`, `Arc`, `DashedLine`, `ImageQuad`), `GpuScene` clip stack, frustum culling, z-layer sorting, `Canvas` vector helper |
| **Objective-C Bridge** | `src/objc.ddr` | Pure-Dunder `objc_msgSend` typed dispatch, runtime class registration, autorelease pools |
| **Metal, ImageIO & CoreText** | `src/metal/` | `MetalRenderer`, pure-Dunder macOS `ImageIO` hardware decoder (`imageio.ddr`), embedded MSL SDF + 2-pass compute `backdrop_blur` shaders, `CustomShaderPipeline`, path-cached `ImageCache`, subpixel CoreText `FontSystem` + `TextMeasurer` |
| **Layout & Text** | `src/layout/` | Arena `LayoutTree` (Flexbox + CSS Grid + scroll clamping), responsive `Breakpoint`/`fluid`/`auto_fit_cols`/`adaptive_pad` (`responsive.ddr`), anchored `Overlay` placement solver, UTF-8 `TextSetter` (`TextRun` rich text) |
| **macOS Platform** | `src/macos/` | Lazy-loaded `MacApp`, `MacWindow` (zero-stretch `CAMetalLayer.contentsGravity = topLeft` + synchronous `set_live_resize_callback`), `CVDisplayLink` 120Hz pacing, `WakeHandle`, `NSPasteboard`, system dark mode (zero AppKit in headless) |
| **Runtime** | `src/runtime/` | Declarative `Node` DSL (`ui.image_cover`/`contain`, `CanvasOp::AreaSlice`/`Arc`/`DashedLine`), retained `SurfaceTree`, hitbox/drag/focus/scroll routing, chorded `Keymap`, `FramePipeline`, `HeadlessApp` (`resize`), `WindowedApp` (`pump_events_responsive` / `run_responsive`) |
| **Edit Engine** | `src/edit/` | Piece-Table UTF-8 `TextBuffer`, multi-cursor `CursorSet`, incremental `SyntaxHighlighter` (Dunder/Rust/MSL/SQL/JSON/MD/Diff), DP `fuzzy_score`, `CodeEditorState` |
| **Docking** | `src/dock/` | Arbitrary nested H/V split panes, tabbed groups, draggable sashes (`DockTree`) |
| **Widget Kit** | `src/kit/` | Responsive `AdaptiveShell` (frosted Liquid Glass compact drawer), `auto_grid`, `adaptive_stack`, `wrap_bar`, `section_card`, buttons, badges, toggles, sliders, DAW rotary knobs, pro v2 `text_input_pro` / `search_bar_pro` / `text_area` / `number_input`, color picker, v2 chart widgets (`line_area_chart_node`, `bar_chart_pro_node`, `donut_chart_node`, `histogram_pro_node`), `TreeView`, `VirtualTable`, `code_editor_view`, modals, toasts, Spotlight `CommandPalette` |
| **Pro Engines** | `src/pro/` | `VirtualGrid2D` (100M+ rows), infinite `WorldCanvas` + `SpatialIndex`, macOS `PtySession` + VT100 `TerminalState`, `run_git`/`AsyncProcess` + Mach `TelemetrySampler` |
| **Extra Domain** | `src/extra/` | `NiceScale` + Catmull-Rom `LineAreaChart`/`BarChartPro`/`DonutChart`/`HistogramPro`, 50k `CandlestickSeries` (Bollinger `AreaSlice` + `NiceScale` price grids), 50k `FlamegraphLayout`, `SquarifiedTreemap`, DAG `FormulaSheet`, `MarkdownDoc`, lazy `libsqlite3` `SqliteDb` |
| **Audio DSP** | `src/audio/` | 32-voice polyphonic synth (`AudioEngine`, ADSR, RBJ biquad, mixer/VU meters, Radix-2 FFT, WAV export) + lazy lock-free atomic SPSC CoreAudio `AudioOutput` |
| **3D & Compute** | `src/gpu3d/` | `Mat4`/`OrbitCamera`, procedural + Wavefront `.obj` meshes, `Depth32Float` PBR `Viewport3D` w/ live MSL hot-reload, 100k `ParticleSystem`, GPU `RasterCompositor` |

---

## Quick Start

Add Stilrent as a dependency in your `dunder.toml`:

```toml
name = "hello_stilrent"
version = "0.1.0"
root = "src/main.ddr"

[dependencies]
stilrent = { path = "/path/to/stilrent", capabilities = ["unsafe", "filesystem", "process"], native_libs = ["*"] }

[app]
bundle_id = "dev.stilrent.hello"
dpi_aware = true
```

Write a 100% `unsafe`-free 120Hz native Metal macOS app (`src/main.ddr`):

```dunder
import stilrent.kit.controls as ctrl
import stilrent.runtime.node as ui
import stilrent.runtime.windowed as windowed
import stilrent.style.theme as theme

const BTN_INC: u64 = 1

fn build_view(count: i32, th: &theme.Theme) -> ui.Node {
    ui.col()
        .size_full()
        .p(32.0)
        .gap(16.0)
        .items(.Center)
        .justify(.Center)
        .bg(th.bg_base)
        .child(
            ui.row()
                .px_py(20.0, 14.0)
                .gap(16.0)
                .items(.Center)
                .rounded(14.0)
                .squircle(4.2)
                .bg(th.bg_surface)
                .border(1.0, th.border_default)
                .child(ui.text(f"Stilrent Counter: {count}").font_size(18.0).bold().text_color(th.text_primary))
                .child(ctrl.button(th, "+ Increment", .Primary, BTN_INC))
        )
}

fn main() {
    th := theme.Theme::dark()
    cfg := windowed.WindowedConfig::default("Hello Stilrent", 720.0, 420.0)
    mut win := match windowed.WindowedApp::new(&cfg) {
        .Ok(w) => move w,
        .Err(_) => return,
    }
    defer win.dispose()

    mut count := 0
    mut events: []ui.UiEvent = []
    while win.is_running() {
        cont := match win.pump_events(&mut events) { .Ok(c) => c, .Err(_) => break }
        if !cont { break }
        for i in 0..events.len {
            match &events[i] {
                .Click(cid, _, _) => if cid == BTN_INC { count += 1 },
                _ => {},
            }
        }
        if win.needs_redraw() {
            tree := build_view(count, &th)
            _ := win.render_tree(&tree)
        }
    }
}
```

---

## Simple GUI Lab & Real-Hardware Apple Silicon Benchmarks

Want a clean, uncluttered GUI & layout playground or live hardware benchmarks? Launch directly from the repo root:

```bash
# Clean 4-tab Responsive GUI Lab (Responsive, Layouts, Controls, 120Hz 100k-Instance GPU Stress)
dunder run --example gui_test

# Preview or export 2x Retina snapshots at any viewport size (--size WxH)
dunder run --example gui_test -- --size 1440x900 --headless-snapshot /tmp/gui_xl.png
dunder run --example gui_test -- --size 860x780  --headless-snapshot /tmp/gui_md.png
dunder run --example gui_test -- --size 460x820  --headless-snapshot /tmp/gui_xs.png
dunder run --example gui_test -- --size 460x820  --drawer --headless-snapshot /tmp/gui_xs_drawer.png
dunder run --example gui_test -- --headless-snapshot /tmp/gui_layouts.png --tab layouts
dunder run --example gui_test -- --headless-snapshot /tmp/gui_controls.png --tab controls
dunder run --example gui_test -- --headless-snapshot /tmp/gui_stress.png --tab stress --count 50000

# Run the real Apple Silicon Metal + CoreText + Flexbox/Grid benchmark suite
dunder run --example perf_bench
```

### Verified Apple Silicon Performance (`dunder run --example perf_bench`)

| Benchmark | Median | Throughput | Notes |
| :--- | ---: | ---: | :--- |
| **Layout: Cold Flex (1,021 nodes)** | **204 µs** | **5.00 M nodes/s** | 20×50 nested Flexbox |
| **Layout: Cold Flex (10,101 nodes)** | **1.96 ms** | **5.15 M nodes/s** | 100×100 nested Flexbox |
| **Layout: Warm 10k Subtree Cache Hit** | **0.05 µs** | **O(1) skip** | 2,000 cache hits verified |
| **Layout: Flex + CSS Grid Reflow (503 nodes)** | **217 µs** | **2.32 M nodes/s** | 4-col CSS Grid + spans |
| **CoreText: Measure 100k ASCII chars** | **162 µs** | **615 M chars/s** | O(1) 128-entry ASCII advance table |
| **CoreText: Emit 20k Glyphs (`push_text`)** | **948 µs** | **21.1 M glyphs/s** | O(1) 128-entry `AsciiGlyphPage` |
| **`GpuScene`: Sort 50,000 Z-Layers** | **0.98 ms** | **51.0 M inst/s** | 16 interleaved layers, strictly stable |
| **Metal GPU: 1,000 SDF Squircles** | **1.87 ms** | **535 FPS** | `enc 17 µs`, incl. BGRA readback |
| **Metal GPU: 10,000 SDF Squircles** | **1.95 ms** | **513 FPS** | `enc 112 µs`, incl. BGRA readback |
| **Metal GPU: 50,000 SDF Squircles** | **2.92 ms** | **343 FPS** | `enc 390 µs`, incl. BGRA readback |
| **Metal GPU: 100,000 SDF Squircles** | **4.31 ms** | **232 FPS** | `enc 906 µs`, incl. BGRA readback |
| **Metal GPU: Liquid Glass Blur (1080p)** | **1.80 ms** | **557 FPS** | 2-pass compute frosted backdrop |
| **E2E `HeadlessApp`: Simple GUI (53 nodes)** | **4.33 ms** | **231 FPS** | Layout `47 µs`, Paint `17 µs` |
| **E2E `HeadlessApp`: Dense Pro GUI (650 nodes)** | **5.61 ms** | **178 FPS** | Layout `471 µs`, Paint `202 µs` |

---

## Running & Verifying Everything

Run the complete pure-Dunder verification harness across root framework + all 24 examples (`22 flagship apps + gui_test + perf_bench`; verified: **0 shims**, **203 `.ddr` files / 117,891 LOC**, **16/16 root suites + 24/24 examples = 240/240 tests passing**):

```bash
# Verify zero C/ObjC/Rust shims + type-check + run all root & flagship test suites
./scripts/verify_all.sh

# Also export 2880x1800 2x Retina PNG snapshots for every flagship app
./scripts/verify_all.sh --snapshots build/snapshots

# Verify a specific subset of apps
./scripts/verify_all.sh --only smed,hex,smedja
```

Launch any flagship app interactively (120Hz native macOS Metal window with synchronous live-resize reflow) or export an offscreen 2× Retina PNG at default (`1440×900`) or Split-View (`--size 860x780`) resolution from the repo root:

```bash
dunder run --example <name>
dunder run --example <name> -- --headless-snapshot /tmp/<name>.png
dunder run --example smedja -- --size 860x780 --headless-snapshot /tmp/smedja_split.png
```

---

## The 22 Flagship Pro Apps (`examples/`)

| # | App | Path | Category & Pro Capabilities | Run / Snapshot |
| :-: | :--- | :--- | :--- | :--- |
| 1 | **Smedja** | `examples/smedja/` | Zed/VS Code-class IDE: real workspace tree, split piece-table code editors, multi-cursor, minimap, diagnostics, symbol outline, live PTY GPU terminal, `Cmd+P` & `Cmd+Shift+P` | `dunder run --example smedja` |
| 2 | **Skal** | `examples/skal/` | GPU Terminal Multiplexer: live `/bin/zsh` macOS PTYs, single-draw-call `CellGrid`, 50k scrollback search, arbitrary H/V splits & tabs, TrueColor, 4 themes | `dunder run --example skal` |
| 3 | **Smed** | `examples/smed/` | Git Commit-Graph & Diff Studio: real `git` CLI loader + 5-lane GPU `CubicBezier` DAG, syntax + inline word-level split/unified diff, hunk staging, file blame, commit composer | `dunder run --example smed` |
| 4 | **Flamma** | `examples/flamma/` | Live macOS Telemetry & 50k-Span Flamegraph Profiler: Mach CPU/Memory/Process monitor, zoomable 50k Flamegraph, differential ±%, folded-stack & Chrome Trace JSON import | `dunder run --example flamma` |
| 5 | **Databas** | `examples/databas/` | Real SQLite Workbench: `libsqlite3` schema explorer, multi-tab SQL IDE, draggable ER-Diagram w/ Bezier FK wires, `VirtualGrid2D` results, visual `EXPLAIN QUERY PLAN` | `dunder run --example databas` |
| 6 | **Hex** | `examples/hex/` | 100M-Row Binary Hex & Mach-O Analyzer: 1.6 GB `VirtualGrid2D` hex/ASCII editor, ARM64 Mach-O & PNG structural overlays, LE/BE Data Inspector, Shannon entropy heatmap, binary diff | `dunder run --example hex` |
| 7 | **Forma** | `examples/forma/` | Figma-Class Vector & Liquid Glass Canvas: infinite `WorldCanvas`, Bezier pen + handles, 8-handle gizmo, smart snap guides, Liquid Glass cards, live SVG & PNG export | `dunder run --example forma` |
| 8 | **Nätverk** | `examples/natverk/` | Node-Based Procedural Shader Studio: 14 shader nodes, GPU Bezier wires, wire knife, live MSL codegen compiling on Apple Silicon Metal into a 120Hz `TextureTarget` preview | `dunder run --example natverk` |
| 9 | **Rymd** | `examples/rymd/` | Real-Time Metal 3D Viewport & Live MSL IDE: `Depth32Float` GGX PBR / Iridescent / Wireframe 3D viewport, live `.obj` loader, `OrbitCamera`, live `Cmd+R` shader hot-reload | `dunder run --example rymd` |
| 10 | **Pensel** | `examples/pensel/` | Multi-Layer GPU Raster Editor: Metal `RasterCompositor` (5 blend modes), brush/eraser/fill/eyedropper/marquee, Bezier levels curve, live 32-bin GPU RGB histogram, PNG export | `dunder run --example pensel` |
| 11 | **Tidslinje** | `examples/tidslinje/` | Non-Linear Motion & Keyframe Compositor: 120Hz multi-layer preview monitor w/ animated Liquid Glass lower-third, multi-track timeline w/ snap, interactive Bezier curve editor | `dunder run --example tidslinje` |
| 12 | **Typ** | `examples/typ/` | Font Foundry & Glyph Outline Editor: multi-contour Bezier outlines w/ live even-odd scanline fill, UPM metric rails, CoreText specimen waterfall, kerning & OpenType lab | `dunder run --example typ` |
| 13 | **Kalkylblad** | `examples/kalkylblad/` | 100k-Row Formula Spreadsheet Engine: `100,000 × 256` `VirtualGrid2D`, live DAG `FormulaSheet` (`SUM`/`IF`/`VLOOKUP`), conditional heat, live analytics charts, CSV export | `dunder run --example kalkylblad` |
| 14 | **Börs** | `examples/bors/` | 50k-Candle Financial Trading Workstation: GPU candlesticks / Heikin-Ashi, EMA/Bollinger/VWAP/RSI/MACD, synchronized crosshair, Fib/Trendline tools, L2 order book & depth chart | `dunder run --example bors` |
| 15 | **Karta** | `examples/karta/` | Dual-Pane File Manager & Disk Treemap: real macOS directory tabs, Miller/Detail views, fuzzy filter, drill-down `SquarifiedTreemap`, multi-format Quick Look, batch rename | `dunder run --example karta` |
| 16 | **Ritning** | `examples/ritning/` | Bidirectional Markdown Vault & Knowledge Graph: live split Markdown editor, `[[wikilink]]` parser, backlinks & unlinked mentions, force-directed interactive knowledge graph | `dunder run --example ritning` |
| 17 | **Plan** | `examples/plan/` | Kanban, Gantt Roadmap & Sprint Suite: draggable multi-column Kanban w/ WIP limits, Gantt timeline w/ Bezier dependency arrows, burndown & velocity charts | `dunder run --example plan` |
| 18 | **Klang** | `examples/klang/` | Multi-Track DAW, Piano Roll & Mixer: 6-track arrangement timeline + Bezier automation, Piano Roll + velocity lane, live 32-voice `AudioEngine` + FFT + VU meters + CoreAudio + WAV | `dunder run --example klang` |
| 19 | **Krets** | `examples/krets/` | Schematic CAD & Digital Logic Simulator: 12 IEEE logic parts, Manhattan wire routing, real-time 4-bit counter + 7-segment display, 7-channel logic analyzer oscilloscope, Netlist/BOM | `dunder run --example krets` |
| 20 | **Fysik** | `examples/fysik/` | 100,000-Particle GPU Compute Sandbox: 3 Apple Silicon compute kernels (~0.41ms/frame), SDF obstacle reflection, Verlet cloth mesh, 3 translucent Liquid Glass floating HUD panels | `dunder run --example fysik` |
| 21 | **Samtal** | `examples/samtal/` | Rich Team Chat & Threads Workspace: Apple Liquid Glass chrome, Markdown + syntax code blocks, reaction pills, slide-over Thread drawer, anchored `@mention` & `/command` popups | `dunder run --example samtal` |
| 22 | **Post** | `examples/post/` | HTTP / GraphQL / WebSocket API & Load-Testing Studio: `{{env}}` interpolation, live HTTP & mock runner, collapsible JSON tree + diff, timing waterfall, p50/p95/p99 load histogram | `dunder run --example post` |

---

## License

Built in pure Dunder 2.0 for macOS Apple Silicon (Metal).
