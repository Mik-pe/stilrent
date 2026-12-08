# Stilrent Agent QA, Visual Inspection & Interactive Verification

Verify visuals, layout invariants, real interactions, and spring/morph animations of **any** Stilrent app in one command — 100% headlessly, zero AppKit/WindowServer needed.

## Quick Start (1 Command)

```bash
# Zero-config automated QA smoke test (1440x900 -> live clicks/Tab/wheel/settle -> 820x720)
./scripts/agent_qa.sh hem

# Run a custom interactive & animation verification script (inline or .qa file)
./scripts/agent_qa.sh --script "motion on; assert_safe_zone; snapshot s0.png; click_text Rooms; settle; assert_settled; assert_changed; snapshot s1.png" hem

# Dump structured UI tree + layout invariants & warnings to JSON
./scripts/agent_qa.sh --tree studio

# Fleet dashboard across all 43 examples (outputs summary.md + summary.json)
./scripts/agent_qa.sh --all --out /tmp/stilrent-qa/all --jobs 4
```

Every `AppRunner::run_pure` and `AppRunner::run_with` app supports the QA flags automatically with zero boilerplate:

```bash
cd examples/hem
dunder run -- --qa-smoke /tmp/qa/hem
dunder run -- --qa-tree /tmp/qa/hem_tree.json
dunder run -- --qa-script script.qa --qa-out /tmp/qa/hem_script
```

For manual `WindowedApp` apps, add a single call before creating the window:

```dunder
import stilrent.runtime.agent_qa as qa

match qa.run_cli_if_requested("My App", 1440.0, 900.0, &mut state, on_event, build_tree, clear_bg) {
    .Some(rc) => return rc,
    .None => {},
}
```

## Outputs to Inspect

### `--qa-smoke <dir>`
Produces:
- `01_desktop.png` + `tree_desktop.json` — Initial `1440x900` 2x Retina render & layout audit.
- `02_interacted.png` + `tree_interacted.json` — After enabling motion, clicking up to 4 live hitboxes, pressing `Tab`, scrolling with mouse wheel, and settling all springs/morphs.
- `03_compact.png` + `tree_compact.json` — Compact `820x720` responsive reflow & traffic-light safe-zone check.
- `report.json` — Pass/fail, `responsive` boolean, `pixel_diff_pct`, `tree_diff` (`added`/`removed`/`moved`/`label_changed`), `motion_frames`, `settled_cleanly`, invariants, and warnings.

### `--qa-tree <out.json>`
Writes structured JSON:
- `window`: `{ width, height, scale }`
- `invariants`: `{ safe_zone_ok, zero_size_interactive_count, offscreen_interactive_count, overlapping_clickables_count, clipped_interactive_count, active_motions, settled_cleanly }`
- `nodes`: Visible & interactive nodes with `stable_key`, `key_name`, `role`, `label`, `rect: [x,y,w,h]`, `click_id`, `drag_id`, `scroll_id`, `focus_id`, `cursor`, `z_layer`, `hovered`, `focused`, `clipped`.
- `warnings`: Concrete diagnostics with node keys/labels and pixel rects.

## `--qa-script` Command Reference

Scripts accept newline- or `;`-separated commands (`#` comments, single/double quoted strings).

| Command | Description |
|---|---|
| `size <w> <h>` | Resize viewport, emit `UiEvent::Resize`, re-render |
| `motion on\|off` | Toggle `SurfaceTree` spring/morph transitions |
| `snapshot <name.png>` | Save 2x Retina PNG & compute pixel-diff % vs previous snapshot |
| `tree <name.json>` | Write structured QA tree & invariant audit JSON |
| `click <x> <y>` | Left-click logical coordinates |
| `click_text <substr>` | Find visible node by case-insensitive label/text & click its center |
| `click_key <key>` | Find node by explicit `.key(...)` & click its center |
| `click_id <u64>` | Find visible node by `click_id` (decimal or `0x...`) & click its center |
| `dblclick <x> <y>` | Double-click logical coordinates |
| `rclick <x> <y>` | Right-click logical coordinates (triggers context menus) |
| `hover <x> <y>` | Move pointer to `(x, y)` |
| `hover_text <substr>` | Move pointer to center of matching visible node |
| `drag <x1> <y1> <x2> <y2> [steps]` | Smooth pointer drag (default 6 steps) |
| `wheel <x> <y> <dx> <dy>` | Dispatch trackpad/wheel scroll |
| `type <text>` | Dispatch `InputEvent::TextInput` |
| `key <chord>` | Dispatch key chord (`Tab`, `Shift+Tab`, `Enter`, `Escape`, `Space`, `ArrowUp/Down/Left/Right`, `Primary+k`, `F1`..`F12`, etc.) |
| `tick <ms>` | Step `VirtualClock` & `MotionBank` in ≤16ms increments + `UiEvent::Tick` |
| `settle [max_ms]` | Step animations until settled (default 2500ms) |
| `assert_safe_zone` | Assert macOS traffic-light safe zone `(0..76, 0..38)` is clear |
| `assert_text <substr>` | Assert visible node contains text (case-insensitive) |
| `assert_settled` | Assert `active_motions == 0` and `!is_animating()` |
| `assert_changed` | Assert pixel diff > 0% or UI tree changed since last baseline |

## Recommended Agent Loop

1. Run `./scripts/agent_qa.sh <app>` and read the 1-line summary + `report.json`.
2. Inspect `01_desktop.png`, `02_interacted.png`, and `03_compact.png` visually for alignment, typography, and contrast.
3. Read `warnings` in `report.json` or `tree_*.json` to pinpoint exact clipped, overlapping, offscreen, or zero-size controls by `key_name` and `rect`.
4. Write a targeted `--script` flow covering the exact user journey you changed (`click_text`, `type`, `key`, `settle`, `assert_text`, `assert_changed`, `assert_safe_zone`).
