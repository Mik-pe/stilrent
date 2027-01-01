// Stilrent Web Host Runtime (`web/stilrent-web.js`)
// Zero-dependency reusable browser adapter for any Stilrent app compiled to WebAssembly (`--target wasm32`).
//
// Features:
//   - WebGPU 1.0 renderer consuming WGSL 1.0 shaders compiled LIVE inside WASM by Prisma (`prisma.compile_wgsl`)
//   - Full Stilrent v3 visual parity: Uber-SDF instanced pipeline, GPU CellGrid terminals,
//     5-mip Dual-Kawase compute pyramid + zero-overflow GlassDirtyTracker for True 3D Snell's Law Liquid Glass
//   - Browser Canvas2D native font metrics & DPR-crisp R8 glyph atlas rasterization
//   - Non-blocking async image decoding via fetch() + createImageBitmap() + copyExternalImageToTexture()
//   - 100% web-native interaction: PointerEvent + setPointerCapture, coalesced 120Hz drags,
//     smooth trackpad wheel & pinch-to-zoom, native right-click context menu, CSS cursors,
//     hidden native <textarea> IME + clipboard + mobile keyboard bridge, HiDPI ResizeObserver,
//     prefers-color-scheme & prefers-reduced-motion sync, ARIA live announcements, and 0% idle CPU RAF.

const SDF_INSTANCE_BYTES = 144;
const CELL_ENTRY_BYTES = 48;
const GRID_DESC_BYTES = 64;

const SDF_KIND_IMAGE_QUAD = 6;
const SDF_KIND_GLASS_RECT = 7;
const SDF_KIND_TEXTURE_TARGET = 8;
const SDF_FLAG_GLASS = 32;

const CURSOR_CSS = [
  'default',      // 0: Arrow
  'text',         // 1: IBeam
  'pointer',      // 2: Pointer
  'ew-resize',    // 3: ResizeEW
  'ns-resize',    // 4: ResizeNS
  'nwse-resize',  // 5: ResizeNWSE
  'nesw-resize',  // 6: ResizeNESW
  'grab',         // 7: Grab
  'grabbing',     // 8: Grabbing
  'crosshair',    // 9: Crosshair
  'not-allowed',  // 10: NotAllowed
];

// Map KeyboardEvent.code / KeyboardEvent.key to Stilrent canonical macOS virtual keycodes (src/core/input.ddr)
const CODE_TO_MAC_VK = {
  KeyA: 0, KeyS: 1, KeyD: 2, KeyF: 3, KeyH: 4, KeyG: 5, KeyZ: 6, KeyX: 7,
  KeyC: 8, KeyV: 9, IntlBackslash: 10, KeyB: 11, KeyQ: 12, KeyW: 13, KeyE: 14, KeyR: 15,
  KeyY: 16, KeyT: 17, Digit1: 18, Digit2: 19, Digit3: 20, Digit4: 21,
  Digit6: 22, Digit5: 23, Equal: 24, Digit9: 25, Digit7: 26, Minus: 27,
  Digit8: 28, Digit0: 29, BracketRight: 30, KeyO: 31, KeyU: 32, BracketLeft: 33,
  KeyI: 34, KeyP: 35, Enter: 36, NumpadEnter: 76, KeyL: 37, KeyJ: 38,
  Quote: 39, KeyK: 40, Semicolon: 41, Backslash: 42, Comma: 43, Slash: 44,
  KeyN: 45, KeyM: 46, Period: 47, Tab: 48, Space: 49, Backquote: 50,
  Backspace: 51, Escape: 53, NumpadAdd: 69, NumpadSubtract: 78, Numpad0: 82,
  Numpad1: 18, Numpad2: 19, Numpad3: 20, Numpad4: 21, Numpad5: 23,
  Numpad6: 22, Numpad7: 26, Numpad8: 28, Numpad9: 25,
  NumpadDecimal: 47, NumpadDivide: 44, NumpadEqual: 24, NumpadMultiply: 28,
  Delete: 117, Home: 115, End: 119, PageUp: 116, PageDown: 121,
  ArrowLeft: 123, ArrowRight: 124, ArrowDown: 125, ArrowUp: 126,
  F1: 122, F2: 120, F3: 99, F4: 118, F5: 96, F6: 97, F7: 98, F8: 100,
  F9: 101, F10: 109, F11: 103, F12: 111,
};

function asciiToMacVk(ch) {
  const c = ch.toLowerCase();
  const map = {
    a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11,
    q: 12, w: 13, e: 14, r: 15, y: 16, t: 17, '1': 18, '2': 19, '3': 20,
    '4': 21, '6': 22, '5': 23, '=': 24, '+': 24, '9': 25, '7': 26, '-': 27,
    '_': 27, '8': 28, '0': 29, ']': 30, o: 31, u: 32, '[': 33, i: 34, p: 35,
    l: 37, j: 38, "'": 39, k: 40, ';': 41, '\\': 42, ',': 43, '/': 44,
    n: 45, m: 46, '.': 47, '`': 50,
  };
  return map[c] ?? 0xffff;
}

function eventToMacVk(e) {
  // Respect ISO/Swedish/international character keys when modified with Cmd/Ctrl
  if ((e.metaKey || e.ctrlKey) && e.key && e.key.length === 1) {
    const byKey = asciiToMacVk(e.key);
    if (byKey !== 0xffff) return byKey;
  }
  if (e.code in CODE_TO_MAC_VK) return CODE_TO_MAC_VK[e.code];
  if (e.key && e.key.length === 1) return asciiToMacVk(e.key);
  return 0xffff;
}

function eventModifiers(e) {
  let bits = 0;
  if (e.shiftKey) bits |= 1;
  if (e.ctrlKey) bits |= 2;
  if (e.altKey) bits |= 4;
  if (e.metaKey) bits |= 8;
  return bits >>> 0;
}

function isMacBrowser() {
  if (typeof navigator === 'undefined') return false;
  const plat = navigator.userAgentData?.platform || navigator.platform || '';
  return /mac|iphone|ipad/i.test(plat);
}

function isBrowserReservedShortcut(e, mac) {
  const primary = mac ? !!e.metaKey : !!e.ctrlKey;
  if (!primary) return false;
  const k = (e.key || '').toLowerCase();
  // Preserve native browser tab/reload/address-bar/DevTools shortcuts
  if (k === 'r' || k === 'w' || k === 't' || k === 'l' || k === 'n' || k === 'q') return true;
  if ((mac && e.altKey && k === 'i') || (!mac && e.shiftKey && k === 'i')) return true;
  return false;
}

function isPrintableKeyEvent(e) {
  if (!e.key || e.key.length !== 1) return false;
  const cp = e.key.codePointAt(0);
  if (cp < 0x20 || cp === 0x7f) return false;
  if (e.metaKey) return false;
  // Allow macOS Option+char (@ [ ] { } \ | ~ €) and Windows/Linux AltGr+char,
  // while excluding pure Ctrl+letter shortcuts.
  const isAltGraph = typeof e.getModifierState === 'function' && e.getModifierState('AltGraph');
  if (e.ctrlKey && !isAltGraph) return false;
  return true;
}

function shouldPreventKeyDefault(e, mac, isTextFocused) {
  const primary = mac ? !!e.metaKey : !!e.ctrlKey;
  const k = (e.key || '').toLowerCase();
  if (e.key === 'Tab' || e.key === 'Escape' || e.key === 'F12' || (e.key === 'F10' && e.shiftKey)) {
    return true;
  }
  // Prevent Enter/navigation keys even when imeInput (<textarea>) is focused so Enter never
  // inserts a literal '\n' into imeInput and fires a duplicate TextInput("\n").
  if (
    e.key === 'Enter' || e.key === 'Backspace' || e.key === 'Delete' ||
    e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight' ||
    e.key === 'Home' || e.key === 'End' || e.key === 'PageUp' || e.key === 'PageDown'
  ) {
    return true;
  }
  if (!isTextFocused && (e.key === ' ' || e.key === 'Space')) {
    return true;
  }
  if (primary && !isBrowserReservedShortcut(e, mac)) {
    // Allow native copy/cut/paste events to run cleanly without preventDefault on keydown
    if (k === 'c' || k === 'x' || k === 'v') return false;
    if (
      k === 'a' || k === 'k' || k === 'p' || k === 'f' || k === 's' || k === 'z' || k === 'y' ||
      k === 'd' || k === 'b' || k === 'i' || k === 'u' || k === '=' || k === '+' || k === '-' ||
      k === '_' || k === '0' || k === '[' || k === ']' || k === '\\' || k === '/' || k === '.'
    ) {
      return true;
    }
  }
  return false;
}

function normalizeClipboardText(str) {
  if (!str) return '';
  return str.replace(/\r\n?/g, '\n');
}

function sanitizeDirectInputText(str) {
  if (!str) return '';
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += str[i];
    }
  }
  return out;
}

function classifyWheelEvent(e, viewportHeight) {
  // Genuine browser trackpad pinch-to-zoom sends ctrlKey=true, deltaMode=0, and small/fractional deltaY.
  // Discrete Windows/Linux Ctrl+Wheel sends deltaMode=1 or large integer pixel ticks (|deltaY| >= 50).
  const isTrackpadPinch = !!e.ctrlKey && e.deltaMode === 0 &&
    (!Number.isInteger(e.deltaY) || Math.abs(e.deltaY) < 50);
  if (isTrackpadPinch) {
    const mag = Math.max(-0.5, Math.min(0.5, -e.deltaY * 0.01));
    return { kind: 'magnify', delta: mag };
  }

  let dx = e.deltaX || 0;
  let dy = e.deltaY || 0;
  let precise = 0;
  let phase = 0; // 0 = ScrollPhase.None (activates smooth discrete wheel glide!), 2 = ScrollPhase.Changed
  if (e.deltaMode === 1) {
    // DOM_DELTA_LINE (discrete mouse wheel)
    dx *= 24.0;
    dy *= 24.0;
    precise = 0;
    phase = 0;
  } else if (e.deltaMode === 2) {
    // DOM_DELTA_PAGE
    const h = Math.max(1, viewportHeight || 800);
    dx *= h * 0.85;
    dy *= h * 0.85;
    precise = 0;
    phase = 0;
  } else {
    // DOM_DELTA_PIXEL: trackpad sends fractional or smooth small pixel deltas; mouse wheel sends ~100/120px ticks
    const isTrackpad = !Number.isInteger(dx) || !Number.isInteger(dy) ||
      (dy !== 0 && Math.abs(dy) < 48) || (dx !== 0 && Math.abs(dx) < 48);
    precise = isTrackpad ? 1 : 0;
    phase = isTrackpad ? 2 : 0;
  }

  // Shift+Wheel horizontal axis swap (when browser didn't already remap deltaY -> deltaX)
  if (e.shiftKey && dx === 0 && dy !== 0 && !e.ctrlKey && !e.metaKey) {
    dx = dy;
    dy = 0;
  }

  return { kind: 'scroll', dx, dy, precise, phase };
}

// Browser Canvas2D font metrics & crisp HiDPI alpha glyph rasterizer
class WebFontEngine {
  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = 256;
    this.canvas.height = 256;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    this.lastFont = '';
  }

  cssFont(familyId, sizePx) {
    const sz = `${sizePx}px`;
    switch (familyId) {
      case 1: return `600 ${sz} -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif`;
      case 2: return `italic 400 ${sz} -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif`;
      case 3: return `italic 600 ${sz} -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif`;
      case 4: return `400 ${sz} ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace`;
      case 5: return `600 ${sz} ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace`;
      case 6: return `400 ${sz} Georgia, "New York", ui-serif, serif`;
      case 7: return `700 ${sz} Georgia, "New York", ui-serif, serif`;
      case 8: return `500 ${sz} ui-rounded, "SF Pro Rounded", "Arial Rounded MT Bold", Nunito, system-ui, sans-serif`;
      case 9: return `800 ${sz} ui-rounded, "SF Pro Rounded", "Arial Rounded MT Bold", Nunito, system-ui, sans-serif`;
      case 10: return `500 ${sz} "Avenir Next Condensed", "Arial Narrow", "Roboto Condensed", sans-serif-condensed, sans-serif`;
      case 11: return `800 ${sz} "Avenir Next Condensed", "Arial Narrow", "Roboto Condensed", sans-serif-condensed, sans-serif`;
      case 12: return `400 ${sz} "American Typewriter", Rockwell, "Roboto Slab", serif-monospace, serif`;
      case 13: return `700 ${sz} "American Typewriter", Rockwell, "Roboto Slab", serif-monospace, serif`;
      case 14: return `400 ${sz} "Bradley Hand", "Segoe Print", casual, cursive`;
      case 15: return `700 ${sz} "Marker Felt", "Segoe Print", casual, cursive`;
      default: return `400 ${sz} -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif`;
    }
  }

  setFont(familyId, sizePx) {
    const f = this.cssFont(familyId, sizePx);
    if (f !== this.lastFont) {
      this.ctx.font = f;
      this.lastFont = f;
    }
  }

  metrics(familyId, sizePt) {
    this.setFont(familyId, sizePt);
    const mH = this.ctx.measureText('Hg');
    const mx = this.ctx.measureText('x');
    const mCap = this.ctx.measureText('H');
    const hasFontBBox = mH.fontBoundingBoxAscent > 0 && mH.fontBoundingBoxDescent > 0;
    const ascent = hasFontBBox ? mH.fontBoundingBoxAscent : (mH.actualBoundingBoxAscent || sizePt * 0.82);
    const descent = hasFontBBox ? mH.fontBoundingBoxDescent : (mH.actualBoundingBoxDescent || sizePt * 0.22);
    // CSS fontBoundingBoxAscent + fontBoundingBoxDescent already includes font line-gap (matches CoreText CTFontGetLeading == 0)
    const leading = hasFontBBox ? 0 : Math.max(0, sizePt * 0.08);
    const xHeight = mx.actualBoundingBoxAscent || sizePt * 0.52;
    const capHeight = mCap.actualBoundingBoxAscent || sizePt * 0.72;
    return [ascent, descent, leading, xHeight, capHeight];
  }

  asciiAdvances(familyId, sizePt, outF32) {
    this.setFont(familyId, sizePt);
    for (let c = 0; c < 128; c++) {
      if (c < 32 || c === 127) {
        outF32[c] = c === 9 ? sizePt * 0.6 * 4 : 0;
      } else {
        outF32[c] = this.ctx.measureText(String.fromCharCode(c)).width;
      }
    }
  }

  measureCodepoint(familyId, sizePt, cp) {
    if (cp <= 0) return 0;
    this.setFont(familyId, sizePt);
    return this.ctx.measureText(String.fromCodePoint(cp)).width;
  }

  rasterizeGlyph(familyId, sizePt, scale, cp, outMetaF32, outBufU8, bufCap) {
    const s = Math.max(1, Math.min(4, scale));
    const ch = String.fromCodePoint(cp);
    // Measure at logical sizePt and rasterize via ctx.scale(s, s) so macOS Retina `-apple-system`
    // keeps SF Pro Text optical sizing (matching asciiAdvances & macOS CoreText 1:1!).
    this.setFont(familyId, sizePt);
    const tm = this.ctx.measureText(ch);
    const advPt = tm.width;

    if (cp === 32 || cp === 9 || cp === 10 || cp === 13 || cp === 0xa0) {
      outMetaF32[0] = 0; outMetaF32[1] = 0; outMetaF32[2] = 0; outMetaF32[3] = 0; outMetaF32[4] = advPt;
      return 0;
    }

    const bbLeft = (typeof tm.actualBoundingBoxLeft === 'number' && Number.isFinite(tm.actualBoundingBoxLeft))
      ? Math.max(0, tm.actualBoundingBoxLeft)
      : sizePt * 0.25;
    const bbRight = (typeof tm.actualBoundingBoxRight === 'number' && Number.isFinite(tm.actualBoundingBoxRight))
      ? Math.max(tm.actualBoundingBoxRight, tm.width)
      : Math.max(tm.width, sizePt * 0.75);
    const bbAsc = (typeof tm.actualBoundingBoxAscent === 'number' && Number.isFinite(tm.actualBoundingBoxAscent) && tm.actualBoundingBoxAscent > 0)
      ? tm.actualBoundingBoxAscent
      : (tm.fontBoundingBoxAscent || sizePt * 0.95);
    const bbDesc = (typeof tm.actualBoundingBoxDescent === 'number' && Number.isFinite(tm.actualBoundingBoxDescent))
      ? Math.max(0, tm.actualBoundingBoxDescent)
      : (tm.fontBoundingBoxDescent || sizePt * 0.35);

    const left = Math.ceil(bbLeft * s) + 4;
    const right = Math.ceil(bbRight * s) + 4;
    const asc = Math.ceil(bbAsc * s) + 4;
    const desc = Math.ceil(bbDesc * s) + 4;

    const cw = Math.min(384, Math.max(8, left + right));
    const chH = Math.min(384, Math.max(8, asc + desc));
    if (this.canvas.width < cw || this.canvas.height < chH) {
      this.canvas.width = Math.max(this.canvas.width, cw);
      this.canvas.height = Math.max(this.canvas.height, chH);
      this.lastFont = '';
    }

    const ctx = this.ctx;
    ctx.clearRect(0, 0, cw, chH);
    const originX = left;
    const baselineY = asc;
    ctx.save();
    ctx.scale(s, s);
    this.setFont(familyId, sizePt);
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#ffffff';
    ctx.fillText(ch, originX / s, baselineY / s);
    ctx.restore();

    const img = ctx.getImageData(0, 0, cw, chH).data;
    let minX = cw, minY = chH, maxX = -1, maxY = -1;
    for (let y = 0; y < chH; y++) {
      const rowOff = y * cw * 4;
      for (let x = 0; x < cw; x++) {
        if (img[rowOff + x * 4 + 3] > 0) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }

    if (maxX < minX || maxY < minY) {
      outMetaF32[0] = 0; outMetaF32[1] = 0; outMetaF32[2] = 0; outMetaF32[3] = 0; outMetaF32[4] = advPt;
      return 0;
    }

    // 1px clean AA border inside canvas bounds
    minX = Math.max(0, minX - 1);
    minY = Math.max(0, minY - 1);
    maxX = Math.min(cw - 1, maxX + 1);
    maxY = Math.min(chH - 1, maxY + 1);

    const w = maxX - minX + 1;
    const h = maxY - minY + 1;
    const total = w * h;
    if (total > bufCap) {
      outMetaF32[0] = 0; outMetaF32[1] = 0; outMetaF32[2] = 0; outMetaF32[3] = 0; outMetaF32[4] = advPt;
      return 0;
    }

    let dst = 0;
    for (let y = minY; y <= maxY; y++) {
      const rowOff = y * cw * 4;
      for (let x = minX; x <= maxX; x++) {
        outBufU8[dst++] = img[rowOff + x * 4 + 3];
      }
    }

    outMetaF32[0] = w;
    outMetaF32[1] = h;
    outMetaF32[2] = minX - originX;
    outMetaF32[3] = baselineY - minY;
    outMetaF32[4] = advPt;
    return total;
  }
}

// Zero-overflow per-glass-panel dirty tracker (1:1 mirror of src/metal/renderer.ddr)
function rectsOverlapStrict(ax0, ay0, ax1, ay1, bx0, by0, bx1, by1) {
  return !(ax1 <= bx0 + 0.5 || ax0 >= bx1 - 0.5 || ay1 <= by0 + 0.5 || ay0 >= by1 - 0.5);
}

function instOverlapStrict(instF32, aIdx, bIdx) {
  const ab = aIdx * 36;
  const bb = bIdx * 36;
  return rectsOverlapStrict(
    instF32[ab], instF32[ab + 1], instF32[ab] + instF32[ab + 2], instF32[ab + 1] + instF32[ab + 3],
    instF32[bb], instF32[bb + 1], instF32[bb] + instF32[bb + 2], instF32[bb + 1] + instF32[bb + 3],
  );
}

function rectInsideInst(rx0, ry0, rx1, ry1, instF32, idx) {
  const b = idx * 36;
  const ix0 = instF32[b];
  const iy0 = instF32[b + 1];
  const ix1 = ix0 + instF32[b + 2];
  const iy1 = iy0 + instF32[b + 3];
  return rx0 >= ix0 - 1.0 && ry0 >= iy0 - 1.0 && rx1 <= ix1 + 1.0 && ry1 <= iy1 + 1.0;
}

class GlassDirtyTracker {
  constructor() {
    this.slots = [];
    this.cursor = 0;
    this.undirtyCount = 0;
    this.ux0 = 0; this.uy0 = 0; this.ux1 = 0; this.uy1 = 0;
  }

  prepare(instF32, instU32, instCount) {
    this.slots.length = 0;
    this.cursor = 0;
    this.undirtyCount = 0;
    for (let i = 0; i < instCount; i++) {
      const fBase = i * 36; // 144 / 4
      const kind = instU32[fBase + 28];
      const flags = instU32[fBase + 29];
      if (kind === SDF_KIND_GLASS_RECT || (flags & SDF_FLAG_GLASS) !== 0) {
        const bx = instF32[fBase + 0], by = instF32[fBase + 1];
        const bw = instF32[fBase + 2], bh = instF32[fBase + 3];
        const cx = instF32[fBase + 16], cy = instF32[fBase + 17];
        const cw = instF32[fBase + 18], ch = instF32[fBase + 19];
        const x0 = Math.max(bx, cx);
        const y0 = Math.max(by, cy);
        const x1 = Math.min(bx + bw, cx + cw);
        const y1 = Math.min(by + bh, cy + ch);
        this.slots.push({ instIdx: i, x0, y0, x1, y1, dirty: true });
      }
    }
  }

  advanceTo(instIdx) {
    while (this.cursor < this.slots.length && this.slots[this.cursor].instIdx < instIdx) {
      if (!this.slots[this.cursor].dirty) this.undirtyCount--;
      this.cursor++;
    }
  }

  isInstDirty(instIdx) {
    let k = this.cursor;
    while (k < this.slots.length) {
      const s = this.slots[k];
      if (s.instIdx === instIdx) return s.dirty;
      if (s.instIdx > instIdx) break;
      k++;
    }
    return true;
  }

  isGlassDirty(instIdx) {
    this.advanceTo(instIdx);
    return this.isInstDirty(instIdx);
  }

  markAllClean() {
    const n = this.slots.length;
    if (this.cursor >= n) { this.undirtyCount = 0; return; }
    this.undirtyCount = n - this.cursor;
    let ux0 = this.slots[this.cursor].x0;
    let uy0 = this.slots[this.cursor].y0;
    let ux1 = this.slots[this.cursor].x1;
    let uy1 = this.slots[this.cursor].y1;
    for (let k = this.cursor; k < n; k++) {
      const s = this.slots[k];
      s.dirty = false;
      if (s.x0 < ux0) ux0 = s.x0;
      if (s.y0 < uy0) uy0 = s.y0;
      if (s.x1 > ux1) ux1 = s.x1;
      if (s.y1 > uy1) uy1 = s.y1;
    }
    this.ux0 = ux0; this.uy0 = uy0; this.ux1 = ux1; this.uy1 = uy1;
  }

  markRect(x0, y0, x1, y1) {
    if (this.undirtyCount <= 0 || x1 <= x0 || y1 <= y0) return;
    if (!rectsOverlapStrict(x0, y0, x1, y1, this.ux0, this.uy0, this.ux1, this.uy1)) return;
    for (let k = this.cursor; k < this.slots.length; k++) {
      const s = this.slots[k];
      if (!s.dirty && rectsOverlapStrict(x0, y0, x1, y1, s.x0, s.y0, s.x1, s.y1)) {
        s.dirty = true;
        this.undirtyCount--;
        if (this.undirtyCount <= 0) return;
      }
    }
  }

  markInst(instF32, i) {
    if (this.undirtyCount <= 0) return;
    const fBase = i * 36;
    const bx = instF32[fBase + 0], by = instF32[fBase + 1];
    const bw = instF32[fBase + 2], bh = instF32[fBase + 3];
    const cx = instF32[fBase + 16], cy = instF32[fBase + 17];
    const cw = instF32[fBase + 18], ch = instF32[fBase + 19];
    const x0 = Math.max(bx, cx), y0 = Math.max(by, cy);
    const x1 = Math.min(bx + bw, cx + cw), y1 = Math.min(by + bh, cy + ch);
    this.markRect(x0, y0, x1, y1);
  }
}

// A 3D stage (`gpu3d/stage.ddr`): the program says each shape once and then every frame's pieces,
// and what they become is a texture that the scene shows as any picture.
class WebStage {
  constructor(gpu, code) {
    this.gpu = gpu;
    const dev = this.dev = gpu.device;
    const mod = dev.createShaderModule({ label: 'stilrent_stage', code });
    mod.getCompilationInfo().then((info) => {
      for (const m of info.messages) if (m.type === 'error') console.error(`[Stilrent stage] L${m.lineNum}: ${m.message}`);
    });
    const both = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    const frame = dev.createBindGroupLayout({ entries: [
      { binding: 0, visibility: both, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    ] });
    const shade = dev.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'comparison' } },
    ] });
    this.frameLayout = frame;
    const one = dev.createPipelineLayout({ bindGroupLayouts: [frame] });
    const two = dev.createPipelineLayout({ bindGroupLayouts: [frame, shade] });
    const buffers = [{ arrayStride: 36, attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32x3' },
      { shaderLocation: 2, offset: 24, format: 'float32x3' },
    ] }];
    const depth = (compare, writes) => ({ format: 'depth32float', depthCompare: compare, depthWriteEnabled: writes });
    const targets = [{ format: 'rgba8unorm' }];
    this.shade = dev.createRenderPipeline({ layout: one, vertex: { module: mod, entryPoint: 'shade_vs', buffers }, depthStencil: depth('less', true) });
    this.piece = dev.createRenderPipeline({
      layout: two, vertex: { module: mod, entryPoint: 'piece_vs', buffers }, fragment: { module: mod, entryPoint: 'piece_fs', targets },
      depthStencil: depth('less', true), multisample: { count: 4 },
    });
    this.sky = dev.createRenderPipeline({
      layout: two, vertex: { module: mod, entryPoint: 'sky_vs' }, fragment: { module: mod, entryPoint: 'sky_fs', targets },
      depthStencil: depth('less-equal', false), multisample: { count: 4 },
    });
    this.map = dev.createTexture({ size: [2048, 2048], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING }).createView();
    this.shadeGroup = dev.createBindGroup({ layout: shade, entries: [
      { binding: 0, resource: this.map },
      { binding: 1, resource: dev.createSampler({ compare: 'less-equal', magFilter: 'linear', minFilter: 'linear' }) },
    ] });
    this.frame = dev.createBuffer({ size: 304, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.shapes = [];
    this.room = 0;
    this.w = 0;
    this.h = 0;
  }

  keep(id, vertices, indices) {
    const buffer = (data, usage) => {
      const b = this.dev.createBuffer({ size: data.byteLength, usage: usage | GPUBufferUsage.COPY_DST });
      this.dev.queue.writeBuffer(b, 0, data);
      return b;
    };
    this.shapes[id] = { v: buffer(vertices, GPUBufferUsage.VERTEX), i: buffer(indices, GPUBufferUsage.INDEX), n: indices.length };
  }

  draw(handle, w, h, frame, pieces, runs) {
    const out = this.gpu.textures.get(handle);
    if (!out) return;
    const dev = this.dev;
    if (pieces.byteLength > this.room || !this.room) {
      if (this.pieces) this.pieces.destroy();
      this.room = Math.max(96 * 64, pieces.byteLength * 2);
      this.pieces = dev.createBuffer({ size: this.room, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      this.group = dev.createBindGroup({ layout: this.frameLayout, entries: [
        { binding: 0, resource: { buffer: this.frame } }, { binding: 1, resource: { buffer: this.pieces } },
      ] });
    }
    if (this.w !== w || this.h !== h) {
      if (this.many) { this.many.destroy(); this.depth.destroy(); }
      const make = (format) => dev.createTexture({ size: [w, h], format, sampleCount: 4, usage: GPUTextureUsage.RENDER_ATTACHMENT });
      this.many = make('rgba8unorm');
      this.depth = make('depth32float');
      this.w = w;
      this.h = h;
    }
    dev.queue.writeBuffer(this.frame, 0, frame);
    if (pieces.length) dev.queue.writeBuffer(this.pieces, 0, pieces);
    const enc = dev.createCommandEncoder();
    const all = (pass) => {
      for (let r = 0; r + 2 < runs.length; r += 3) {
        const s = this.shapes[runs[r]];
        if (!s) continue;
        pass.setVertexBuffer(0, s.v);
        pass.setIndexBuffer(s.i, 'uint32');
        pass.drawIndexed(s.n, runs[r + 2], 0, 0, runs[r + 1]);
      }
    };
    const first = enc.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: this.map, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } });
    first.setPipeline(this.shade);
    first.setBindGroup(0, this.group);
    all(first);
    first.end();
    const second = enc.beginRenderPass({
      colorAttachments: [{ view: this.many.createView(), resolveTarget: out.view, clearValue: [0, 0, 0, 1], loadOp: 'clear', storeOp: 'discard' }],
      depthStencilAttachment: { view: this.depth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' },
    });
    second.setPipeline(this.piece);
    second.setBindGroup(0, this.group);
    second.setBindGroup(1, this.shadeGroup);
    all(second);
    second.setPipeline(this.sky);
    second.draw(3);
    second.end();
    dev.queue.submit([enc.finish()]);
  }
}

// The program's own sound: it makes the samples and this plays them one after another. A browser
// keeps it quiet until the person has touched the page or a key.
class WebSpeaker {
  open(rate) {
    if (this.ctx) return true;
    const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Ctx) return false;
    try { this.ctx = new Ctx({ sampleRate: rate, latencyHint: 'interactive' }); } catch (_) { return false; }
    this.rate = rate;
    this.next = 0;
    this.gain = this.ctx.createGain();
    this.gain.connect(this.ctx.destination);
    return true;
  }

  wake() { if (this.ctx && this.ctx.state !== 'running') this.ctx.resume().catch(() => {}); }

  // While nothing may sound, what is made is let go of rather than heard late.
  push(samples, frames) {
    if (this.ctx.state !== 'running' || frames <= 0) return;
    const b = this.ctx.createBuffer(2, frames, this.rate);
    const l = b.getChannelData(0);
    const r = b.getChannelData(1);
    for (let i = 0; i < frames; i++) { l[i] = samples[i * 2]; r[i] = samples[i * 2 + 1]; }
    const src = this.ctx.createBufferSource();
    src.buffer = b;
    src.connect(this.gain);
    const now = this.ctx.currentTime;
    if (this.next < now + 0.005) this.next = now + 0.012;
    src.start(this.next);
    this.next += frames / this.rate;
  }

  // -1 while nothing may sound, so that the program lets its tones pass by the clock.
  queued() {
    if (this.ctx.state !== 'running') return -1;
    return Math.max(0, Math.round((this.next - this.ctx.currentTime) * this.rate));
  }

  close() { if (this.ctx) this.ctx.close().catch(() => {}); this.ctx = null; }
}

// WebGPU renderer powered by Prisma-compiled WGSL 1.0 shaders
class StilrentWebGpuRenderer {
  constructor(canvas, device, swapFormat) {
    this.canvas = canvas;
    this.device = device;
    this.swapFormat = swapFormat;
    this.ctx = canvas.getContext('webgpu');
    this.ctx.configure({ device, format: swapFormat, alphaMode: 'opaque' });

    this.shaderModules = new Array(9).fill(null);
    this.shaderSources = new Array(9).fill('');
    this.shaderErrors = [];
    this.pipelinesReady = false;

    this.textures = new Map(); // handle -> { tex, view, width, height, format }
    this.nextTexHandle = 1;

    this.linearSampler = device.createSampler({
      minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'linear',
      addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge',
    });
    this.nearestSampler = device.createSampler({
      minFilter: 'nearest', magFilter: 'nearest', mipmapFilter: 'nearest',
      addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge',
    });

    this.instBuf = null; this.instCap = 0;
    this.extraBuf = null; this.extraCap = 0;
    this.cellBuf = null; this.cellCap = 0;
    this.bufGen = 0;
    this.cellBufGen = 0;
    this.cellUniGen = 0;
    this.targetGen = 0;

    this.sceneUniBuf = device.createBuffer({
      size: 64,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.cellUniBuf = device.createBuffer({
      size: 256 * 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.cellUniStaging = new ArrayBuffer(256 * 16);
    this.cellUniStagingF32 = new Float32Array(this.cellUniStaging);
    this.cellUniStagingU32 = new Uint32Array(this.cellUniStaging);

    // Offscreen canvas + 5-mip Dual-Kawase backdrop pyramid
    this.canvasTex = null; this.canvasView = null;
    this.canvasW = 0; this.canvasH = 0;
    this.backdropTex = null; this.backdropView = null;
    this.backdropMipCount = 0;
    this.mipTmp = []; // individual 1-mip textures to avoid simultaneous read+write aliasing
    this.mip2Polish = null; this.mip2PolishView = null;
    this.backdropW = 0; this.backdropH = 0;

    // Persistent GPUBindGroup caches (zero per-frame GPUBindGroup churn!)
    this.blurPassGroups = [];
    this.presentBg = null;
    this.sdfBgCache = new Map();
    this.sdfBgKey = '';
    this.cellBgCache = new Map();
    this.cellBgKey = '';

    // Cached WASM memory view & scratch arrays
    this.cachedMemBuf = null;
    this.cachedMemU8 = null;
    this.gridOrderScratch = [];

    this.glassTracker = new GlassDirtyTracker();
    this.sceneUniformsF32 = new Float32Array(8);
    this.sceneUniformsU32 = new Uint32Array(this.sceneUniformsF32.buffer);

    // 1x1 dummy backdrop for non-glass scenes
    this.dummyBackdrop = device.createTexture({
      size: [1, 1], format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: this.dummyBackdrop }, new Uint8Array([0, 0, 0, 255]), { bytesPerRow: 4 }, [1, 1],
    );
    this.dummyBackdropView = this.dummyBackdrop.createView();
  }

  setShader(slot, wgslCode) {
    if (slot < 0 || slot >= 9) return false;
    this.shaderSources[slot] = wgslCode;
    const mod = this.device.createShaderModule({
      label: `stilrent_prisma_shader_${slot}`,
      code: wgslCode,
    });
    mod.getCompilationInfo().then((info) => {
      for (const msg of info.messages) {
        if (msg.type === 'error') {
          const text = `Shader ${slot} WGSL error L${msg.lineNum}:${msg.linePos}: ${msg.message}`;
          this.shaderErrors.push(text);
          console.error(`[Stilrent WebGPU] ${text}`);
        } else if (msg.type === 'warning') {
          console.warn(`[Stilrent WebGPU] Shader ${slot} WGSL warning L${msg.lineNum}: ${msg.message}`);
        }
      }
    });
    this.shaderModules[slot] = mod;
    return true;
  }

  initPipelines() {
    const dev = this.device;
    for (let i = 0; i < 9; i++) {
      if (!this.shaderModules[i]) return false;
    }

    this.sdfBgl = dev.createBindGroupLayout({
      label: 'stilrent_sdf_bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 15, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ],
    });
    const sdfLayout = dev.createPipelineLayout({ bindGroupLayouts: [this.sdfBgl] });

    const premulBlend = {
      color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    };

    const makeSdfPipe = (format, label) => dev.createRenderPipeline({
      label,
      layout: sdfLayout,
      vertex: { module: this.shaderModules[0], entryPoint: 'main' },
      fragment: {
        module: this.shaderModules[1], entryPoint: 'main',
        targets: [{ format, blend: premulBlend }],
      },
      primitive: { topology: 'triangle-strip' },
    });
    this.sdfPipeCanvas = makeSdfPipe('rgba8unorm', 'stilrent_sdf_canvas');
    this.sdfPipeSwap = makeSdfPipe(this.swapFormat, 'stilrent_sdf_swap');

    this.cellBgl = dev.createBindGroupLayout({
      label: 'stilrent_cell_bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 15, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ],
    });
    const cellLayout = dev.createPipelineLayout({ bindGroupLayouts: [this.cellBgl] });
    const makeCellPipe = (format, label) => dev.createRenderPipeline({
      label,
      layout: cellLayout,
      vertex: { module: this.shaderModules[2], entryPoint: 'main' },
      fragment: {
        module: this.shaderModules[3], entryPoint: 'main',
        targets: [{ format, blend: premulBlend }],
      },
      primitive: { topology: 'triangle-strip' },
    });
    this.cellPipeCanvas = makeCellPipe('rgba8unorm', 'stilrent_cell_canvas');
    this.cellPipeSwap = makeCellPipe(this.swapFormat, 'stilrent_cell_swap');

    // Compute pipelines for 5-mip Dual-Kawase backdrop pyramid
    this.blurBgl = dev.createBindGroupLayout({
      label: 'stilrent_blur_bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      ],
    });
    const blurLayout = dev.createPipelineLayout({ bindGroupLayouts: [this.blurBgl] });
    this.reducePipe = dev.createComputePipeline({
      label: 'stilrent_backdrop_reduce',
      layout: blurLayout,
      compute: { module: this.shaderModules[4], entryPoint: 'main' },
    });
    this.blurHPipe = dev.createComputePipeline({
      label: 'stilrent_backdrop_blur_h',
      layout: blurLayout,
      compute: { module: this.shaderModules[5], entryPoint: 'main' },
    });
    this.blurVPipe = dev.createComputePipeline({
      label: 'stilrent_backdrop_blur_v',
      layout: blurLayout,
      compute: { module: this.shaderModules[6], entryPoint: 'main' },
    });

    // Present blit pipeline (offscreen rgba8unorm canvas -> swapchain)
    this.presentBgl = dev.createBindGroupLayout({
      label: 'stilrent_present_bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      ],
    });
    this.presentPipe = dev.createRenderPipeline({
      label: 'stilrent_present',
      layout: dev.createPipelineLayout({ bindGroupLayouts: [this.presentBgl] }),
      vertex: { module: this.shaderModules[7], entryPoint: 'main' },
      fragment: {
        module: this.shaderModules[8], entryPoint: 'main',
        targets: [{ format: this.swapFormat }],
      },
      primitive: { topology: 'triangle-list' },
    });

    this.ensureStorageBuffers(4096, 4096, 4096);
    this.pipelinesReady = true;
    return true;
  }

  createTexture(fmtCode, width, height) {
    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);
    const format = fmtCode === 0 ? 'r8unorm' : (fmtCode === 2 ? 'bgra8unorm' : 'rgba8unorm');
    const usage = fmtCode === 0
      ? (GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST)
      : (GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT);
    const tex = this.device.createTexture({
      size: [w, h],
      format,
      usage,
    });
    const handle = this.nextTexHandle++;
    this.textures.set(handle, { tex, view: tex.createView(), width: w, height: h, format });
    return handle;
  }

  createTextureFromBitmap(bitmap) {
    const w = Math.max(1, bitmap.width | 0);
    const h = Math.max(1, bitmap.height | 0);
    const tex = this.device.createTexture({
      size: [w, h],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.device.queue.copyExternalImageToTexture(
      { source: bitmap },
      { texture: tex },
      [w, h],
    );
    const handle = this.nextTexHandle++;
    this.textures.set(handle, { tex, view: tex.createView(), width: w, height: h, format: 'rgba8unorm' });
    return { handle, width: w, height: h };
  }

  uploadTextureRegion(handle, x, y, w, h, dataU8, bytesPerRow) {
    const entry = this.textures.get(handle);
    if (!entry || w <= 0 || h <= 0 || x < 0 || y < 0) return;
    if (x + w > entry.width || y + h > entry.height) return;
    if (bytesPerRow <= 0 || bytesPerRow * h > dataU8.byteLength) return;
    this.device.queue.writeTexture(
      { texture: entry.tex, origin: { x, y, z: 0 } },
      dataU8,
      { bytesPerRow, rowsPerImage: h },
      { width: w, height: h, depthOrArrayLayers: 1 },
    );
  }

  destroyTexture(handle) {
    const entry = this.textures.get(handle);
    if (!entry) return;
    entry.tex.destroy();
    this.textures.delete(handle);
    this.sdfBgCache.delete(handle);
    this.cellBgCache.clear();
  }

  ensureStorageBuffers(instBytes, extraBytes, cellBytes) {
    const grow = (curBuf, curCap, needed) => {
      const req = Math.max(256, needed);
      if (curBuf && curCap >= req) return [curBuf, curCap, false];
      let next = curCap > 0 ? curCap : 65536;
      while (next < req) next *= 2;
      if (curBuf) curBuf.destroy();
      const nb = this.device.createBuffer({
        size: next,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      return [nb, next, true];
    };
    let instGrew = false, extraGrew = false, cellGrew = false;
    [this.instBuf, this.instCap, instGrew] = grow(this.instBuf, this.instCap, instBytes);
    [this.extraBuf, this.extraCap, extraGrew] = grow(this.extraBuf, this.extraCap, extraBytes);
    [this.cellBuf, this.cellCap, cellGrew] = grow(this.cellBuf, this.cellCap, cellBytes);
    if (instGrew || extraGrew) {
      this.bufGen++;
      this.sdfBgCache.clear();
    }
    if (cellGrew) {
      this.cellBufGen++;
      this.cellBgCache.clear();
    }
  }

  ensureGlassTargets(pw, ph) {
    if (this.canvasTex && this.canvasW === pw && this.canvasH === ph) return;
    if (this.canvasTex) this.canvasTex.destroy();
    if (this.backdropTex) this.backdropTex.destroy();
    for (const m of this.mipTmp) m.tex.destroy();
    if (this.mip2Polish) {
      this.mip2Polish.destroy();
      this.mip2Polish = null;
      this.mip2PolishView = null;
    }

    this.canvasW = pw;
    this.canvasH = ph;
    this.canvasTex = this.device.createTexture({
      label: 'stilrent_canvas_tex',
      size: [pw, ph],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    this.canvasView = this.canvasTex.createView();

    let maxDim = Math.max(pw, ph);
    let mips = 1;
    while (maxDim > 1 && mips < 5) { maxDim = maxDim >> 1; mips++; }
    this.backdropMipCount = mips;
    this.backdropW = pw;
    this.backdropH = ph;

    this.backdropTex = this.device.createTexture({
      label: 'stilrent_backdrop_pyramid',
      size: [pw, ph],
      mipLevelCount: mips,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.backdropView = this.backdropTex.createView({ baseMipLevel: 0, mipLevelCount: mips });

    this.mipTmp = [];
    let mw = pw, mh = ph;
    for (let k = 0; k < mips; k++) {
      const tex = this.device.createTexture({
        label: `stilrent_backdrop_mip_tmp_${k}`,
        size: [mw, mh],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
      });
      this.mipTmp.push({ tex, view: tex.createView(), w: mw, h: mh });
      if (k === 2) {
        this.mip2Polish = this.device.createTexture({
          label: 'stilrent_backdrop_mip2_polish',
          size: [mw, mh],
          format: 'rgba8unorm',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
        });
        this.mip2PolishView = this.mip2Polish.createView();
      }
      mw = Math.max(1, mw >> 1);
      mh = Math.max(1, mh >> 1);
    }

    // Pre-build persistent compute & present GPUBindGroups once per canvas resize!
    this.blurPassGroups = [];
    const makeBlurBg = (srcView, dstView) => this.device.createBindGroup({
      layout: this.blurBgl,
      entries: [
        { binding: 0, resource: srcView },
        { binding: 1, resource: dstView },
        { binding: 2, resource: this.linearSampler },
      ],
    });
    this.blurPassGroups.push({
      pipe: this.reducePipe,
      bg: makeBlurBg(this.canvasView, this.mipTmp[0].view),
      wgX: Math.ceil(this.mipTmp[0].w / 16),
      wgY: Math.ceil(this.mipTmp[0].h / 16),
    });
    for (let k = 1; k < mips; k++) {
      const wgX = Math.ceil(this.mipTmp[k].w / 16);
      const wgY = Math.ceil(this.mipTmp[k].h / 16);
      this.blurPassGroups.push({
        pipe: this.blurHPipe,
        bg: makeBlurBg(this.mipTmp[k - 1].view, this.mipTmp[k].view),
        wgX,
        wgY,
      });
      if (k === 2 && this.mip2PolishView) {
        this.blurPassGroups.push({
          pipe: this.blurVPipe,
          bg: makeBlurBg(this.mipTmp[2].view, this.mip2PolishView),
          wgX,
          wgY,
        });
        this.blurPassGroups.push({
          pipe: this.blurVPipe,
          bg: makeBlurBg(this.mip2PolishView, this.mipTmp[2].view),
          wgX,
          wgY,
        });
      }
    }
    this.presentBg = this.device.createBindGroup({
      layout: this.presentBgl,
      entries: [
        { binding: 0, resource: this.canvasView },
        { binding: 1, resource: this.nearestSampler },
      ],
    });
    this.targetGen++;
    this.sdfBgCache.clear();
  }

  encodeBackdropPyramid(encoder) {
    const mips = this.backdropMipCount;
    for (let i = 0; i < this.blurPassGroups.length; i++) {
      const step = this.blurPassGroups[i];
      const cp = encoder.beginComputePass();
      cp.setPipeline(step.pipe);
      cp.setBindGroup(0, step.bg);
      cp.dispatchWorkgroups(step.wgX, step.wgY, 1);
      cp.end();
    }
    for (let k = 0; k < mips; k++) {
      encoder.copyTextureToTexture(
        { texture: this.mipTmp[k].tex },
        { texture: this.backdropTex, mipLevel: k },
        [this.mipTmp[k].w, this.mipTmp[k].h, 1],
      );
    }
  }

  dispose() {
    this.pipelinesReady = false;
    this.sdfBgCache.clear();
    this.cellBgCache.clear();
    this.blurPassGroups.length = 0;
    this.presentBg = null;
    if (this.instBuf) { this.instBuf.destroy(); this.instBuf = null; }
    if (this.extraBuf) { this.extraBuf.destroy(); this.extraBuf = null; }
    if (this.cellBuf) { this.cellBuf.destroy(); this.cellBuf = null; }
    if (this.sceneUniBuf) { this.sceneUniBuf.destroy(); this.sceneUniBuf = null; }
    if (this.cellUniBuf) { this.cellUniBuf.destroy(); this.cellUniBuf = null; }
    if (this.canvasTex) { this.canvasTex.destroy(); this.canvasTex = null; }
    if (this.backdropTex) { this.backdropTex.destroy(); this.backdropTex = null; }
    for (const m of this.mipTmp) m.tex.destroy();
    this.mipTmp.length = 0;
    if (this.mip2Polish) { this.mip2Polish.destroy(); this.mip2Polish = null; }
    if (this.dummyBackdrop) { this.dummyBackdrop.destroy(); this.dummyBackdrop = null; }
    for (const entry of this.textures.values()) entry.tex.destroy();
    this.textures.clear();
    try { this.ctx.unconfigure(); } catch (_) {}
  }

  submitScene(
    memBuf,
    vw, vh, scale, timeSecs,
    clearR, clearG, clearB, clearA,
    glyphHandle, fallbackHandle, hasGlass,
    instPtr, instCount,
    extraPtr, extraVec4Count,
    cellPtr, cellCount,
    gridPtr, gridCount,
    texMapPtr, texMapCount,
  ) {
    if (!this.pipelinesReady) return 0;
    const pw = this.canvas.width;
    const ph = this.canvas.height;
    if (pw <= 0 || ph <= 0) return 0;

    let swapTex;
    try {
      swapTex = this.ctx.getCurrentTexture();
    } catch (_) {
      return 0;
    }
    const swapView = swapTex.createView();

    const instBytes = instCount * SDF_INSTANCE_BYTES;
    const extraBytes = extraVec4Count * 16;
    const cellBytes = cellCount * CELL_ENTRY_BYTES;
    this.ensureStorageBuffers(instBytes, extraBytes, cellBytes);

    if (this.cachedMemBuf !== memBuf) {
      this.cachedMemBuf = memBuf;
      this.cachedMemU8 = new Uint8Array(memBuf);
    }
    const memU8 = this.cachedMemU8;
    if (instCount > 0 && instPtr > 0) {
      this.device.queue.writeBuffer(this.instBuf, 0, memU8, instPtr, instBytes);
    }
    if (extraVec4Count > 0 && extraPtr > 0) {
      this.device.queue.writeBuffer(this.extraBuf, 0, memU8, extraPtr, extraBytes);
    }
    if (cellCount > 0 && cellPtr > 0) {
      this.device.queue.writeBuffer(this.cellBuf, 0, memU8, cellPtr, cellBytes);
    }

    const useOffscreen = !!hasGlass;
    if (useOffscreen) {
      this.ensureGlassTargets(pw, ph);
    }

    // SceneUniforms: u_flags bit 0 = 1u selects WebGPU Y-up NDC in SDF_VERT_PRISMA!
    this.sceneUniformsF32[0] = vw;
    this.sceneUniformsF32[1] = vh;
    this.sceneUniformsF32[2] = scale;
    this.sceneUniformsF32[3] = timeSecs;
    this.sceneUniformsF32[4] = useOffscreen ? this.backdropW : 0;
    this.sceneUniformsF32[5] = useOffscreen ? this.backdropH : 0;
    this.sceneUniformsU32[6] = 1; // WebGPU Y-up NDC flag!
    this.sceneUniformsU32[7] = useOffscreen ? Math.max(0, this.backdropMipCount - 1) : 0;
    this.device.queue.writeBuffer(this.sceneUniBuf, 0, this.sceneUniformsF32);

    const glyphView = this.textures.get(glyphHandle)?.view || this.dummyBackdropView;
    const fallbackView = this.textures.get(fallbackHandle)?.view || this.dummyBackdropView;
    const backdropView = useOffscreen ? this.backdropView : this.dummyBackdropView;
    const texMap = (texMapPtr > 0 && texMapCount > 0) ? new Uint32Array(memBuf, texMapPtr, texMapCount) : null;

    const resolveImgHandle = (imgId) => {
      if (!imgId || !texMap || imgId >= texMap.length) return fallbackHandle;
      const h = texMap[imgId];
      return this.textures.has(h) ? h : fallbackHandle;
    };

    const sdfKey = `${this.bufGen}:${useOffscreen ? this.targetGen : 0}:${glyphHandle}:${useOffscreen ? 1 : 0}`;
    if (this.sdfBgKey !== sdfKey) {
      this.sdfBgCache.clear();
      this.sdfBgKey = sdfKey;
    }

    const getSdfBindGroup = (imgId) => {
      const h = resolveImgHandle(imgId);
      let bg = this.sdfBgCache.get(h);
      if (bg) return bg;
      const imgView = this.textures.get(h)?.view || fallbackView;
      bg = this.device.createBindGroup({
        layout: this.sdfBgl,
        entries: [
          { binding: 0, resource: { buffer: this.instBuf } },
          { binding: 1, resource: { buffer: this.extraBuf } },
          { binding: 2, resource: glyphView },
          { binding: 3, resource: imgView },
          { binding: 4, resource: backdropView },
          { binding: 5, resource: this.linearSampler },
          { binding: 15, resource: { buffer: this.sceneUniBuf, size: 32 } },
        ],
      });
      this.sdfBgCache.set(h, bg);
      return bg;
    };

    // Prepare z-sorted GPU CellGrid descriptors & batched uniform upload (1:1 Metal parity!)
    const hasGrids = gridCount > 0 && gridPtr > 0 && cellCount > 0;
    let gridF32 = null;
    let gridU32 = null;
    let gridI32 = null;
    const gridOrder = this.gridOrderScratch;
    gridOrder.length = 0;
    if (hasGrids) {
      gridF32 = new Float32Array(memBuf, gridPtr, gridCount * 16);
      gridU32 = new Uint32Array(memBuf, gridPtr, gridCount * 16);
      gridI32 = new Int32Array(memBuf, gridPtr, gridCount * 16);
      for (let gi = 0; gi < gridCount; gi++) gridOrder.push(gi);
      for (let gi = 1; gi < gridCount; gi++) {
        const curIdx = gridOrder[gi];
        const curZ = gridI32[curIdx * 16 + 12];
        let j = gi - 1;
        while (j >= 0 && gridI32[gridOrder[j] * 16 + 12] > curZ) {
          gridOrder[j + 1] = gridOrder[j];
          j--;
        }
        gridOrder[j + 1] = curIdx;
      }

      const neededCellUni = Math.max(256, gridCount * 256);
      if (this.cellUniBuf.size < neededCellUni) {
        this.cellUniBuf.destroy();
        this.cellUniBuf = this.device.createBuffer({
          size: neededCellUni,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        this.cellUniGen++;
        this.cellBgCache.clear();
      }
      if (this.cellUniStaging.byteLength < neededCellUni) {
        this.cellUniStaging = new ArrayBuffer(neededCellUni);
        this.cellUniStagingF32 = new Float32Array(this.cellUniStaging);
        this.cellUniStagingU32 = new Uint32Array(this.cellUniStaging);
      }
      for (let oi = 0; oi < gridCount; oi++) {
        const gi = gridOrder[oi];
        const gb = gi * 16;
        const ub = oi * 64; // 256 bytes / 4
        this.cellUniStagingF32[ub + 0] = gridF32[gb + 0];
        this.cellUniStagingF32[ub + 1] = gridF32[gb + 1];
        this.cellUniStagingF32[ub + 2] = gridF32[gb + 2];
        this.cellUniStagingF32[ub + 3] = gridF32[gb + 3];
        this.cellUniStagingF32[ub + 4] = gridF32[gb + 4];
        this.cellUniStagingF32[ub + 5] = gridF32[gb + 5];
        this.cellUniStagingF32[ub + 6] = gridF32[gb + 6];
        this.cellUniStagingF32[ub + 7] = gridF32[gb + 7];
        this.cellUniStagingU32[ub + 8] = gridU32[gb + 8];
        this.cellUniStagingU32[ub + 9] = gridU32[gb + 9];
        this.cellUniStagingF32[ub + 10] = vw;
        this.cellUniStagingF32[ub + 11] = -vh; // negative viewport_h signals WebGPU Y-up NDC in CELL_VERT_PRISMA!
        this.cellUniStagingU32[ub + 12] = gridU32[gb + 10];
      }
      this.device.queue.writeBuffer(this.cellUniBuf, 0, this.cellUniStaging, 0, gridCount * 256);

      const cellKey = `${this.cellBufGen}:${this.cellUniGen}:${glyphHandle}`;
      if (this.cellBgKey !== cellKey) {
        this.cellBgCache.clear();
        this.cellBgKey = cellKey;
      }
    }

    const getCellBindGroup = (oi) => {
      let bg = this.cellBgCache.get(oi);
      if (bg) return bg;
      bg = this.device.createBindGroup({
        layout: this.cellBgl,
        entries: [
          { binding: 0, resource: { buffer: this.cellBuf } },
          { binding: 1, resource: glyphView },
          { binding: 2, resource: this.linearSampler },
          { binding: 15, resource: { buffer: this.cellUniBuf, offset: oi * 256, size: 64 } },
        ],
      });
      this.cellBgCache.set(oi, bg);
      return bg;
    };

    const targetView = useOffscreen ? this.canvasView : swapView;
    const sdfPipe = useOffscreen ? this.sdfPipeCanvas : this.sdfPipeSwap;
    const cellPipe = useOffscreen ? this.cellPipeCanvas : this.cellPipeSwap;

    const encoder = this.device.createCommandEncoder();
    const clearValue = { r: clearR, g: clearG, b: clearB, a: clearA };

    let pass = encoder.beginRenderPass({
      colorAttachments: [{
        view: targetView,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue,
      }],
    });
    pass.setPipeline(sdfPipe);

    let gridCursor = 0;
    const emitCellGridRange = (maxZ, bounded) => {
      if (!hasGrids || gridCursor >= gridCount) return false;
      let emitted = false;
      while (gridCursor < gridCount) {
        const gi = gridOrder[gridCursor];
        const gb = gi * 16;
        const gz = gridI32[gb + 12];
        if (bounded && gz > maxZ) break;
        const count = gridU32[gb + 11];
        if (count > 0) {
          if (!emitted) {
            pass.setPipeline(cellPipe);
            emitted = true;
          }
          pass.setBindGroup(0, getCellBindGroup(gridCursor));
          pass.draw(4, count, 0, 0);
          if (useOffscreen && this.glassTracker.undirtyCount > 0) {
            const gx0 = gridF32[gb + 0];
            const gy0 = gridF32[gb + 1];
            const gx1 = gx0 + gridU32[gb + 8] * gridF32[gb + 2];
            const gy1 = gy0 + gridU32[gb + 9] * gridF32[gb + 3];
            const cx0 = gridF32[gb + 4];
            const cy0 = gridF32[gb + 5];
            const cx1 = cx0 + gridF32[gb + 6];
            const cy1 = cy0 + gridF32[gb + 7];
            this.glassTracker.markRect(
              Math.max(gx0, cx0), Math.max(gy0, cy0),
              Math.min(gx1, cx1), Math.min(gy1, cy1),
            );
          }
        }
        gridCursor++;
      }
      if (emitted) {
        pass.setPipeline(sdfPipe);
      }
      return emitted;
    };

    let blurPasses = 0;
    if (instCount > 0 && instPtr > 0) {
      const instF32 = new Float32Array(memBuf, instPtr, instCount * 36);
      const instU32 = new Uint32Array(memBuf, instPtr, instCount * 36);
      const instI32 = new Int32Array(memBuf, instPtr, instCount * 36);
      if (useOffscreen) {
        this.glassTracker.prepare(instF32, instU32, instCount);
      }

      let curTexId = -1;
      let i = 0;
      while (i < instCount) {
        const fBase = i * 36;
        const instZ = instI32[fBase + 33];
        if (hasGrids && gridCursor < gridCount && emitCellGridRange(instZ - 1, true)) {
          curTexId = -1;
        }

        const kind = instU32[fBase + 28];
        const flags = instU32[fBase + 29];
        const isGlass = kind === SDF_KIND_GLASS_RECT || (flags & SDF_FLAG_GLASS) !== 0;

        if (isGlass && useOffscreen) {
          this.glassTracker.advanceTo(i);
          // Flush same-z CellGrids not nested inside this glass panel (1:1 Metal parity!)
          if (hasGrids && gridCursor < gridCount) {
            const gi = gridOrder[gridCursor];
            const gb = gi * 16;
            if (gridI32[gb + 12] === instZ) {
              const gx0 = gridF32[gb + 0];
              const gy0 = gridF32[gb + 1];
              const gx1 = gx0 + gridU32[gb + 8] * gridF32[gb + 2];
              const gy1 = gy0 + gridU32[gb + 9] * gridF32[gb + 3];
              if (!rectInsideInst(gx0, gy0, gx1, gy1, instF32, i)) {
                if (emitCellGridRange(instZ, true)) curTexId = -1;
              }
            }
          }

          if (this.glassTracker.isInstDirty(i)) {
            pass.end();
            this.encodeBackdropPyramid(encoder);
            blurPasses++;
            this.glassTracker.markAllClean();
            pass = encoder.beginRenderPass({
              colorAttachments: [{ view: targetView, loadOp: 'load', storeOp: 'store' }],
            });
            pass.setPipeline(sdfPipe);
            curTexId = -1;
          }

          // Batch consecutive clean non-overlapping glass rects at this z_layer (1:1 Metal parity!)
          let gEnd = i + 1;
          while (gEnd < instCount) {
            const gb = gEnd * 36;
            const gk = instU32[gb + 28];
            const gf = instU32[gb + 29];
            if (!(gk === SDF_KIND_GLASS_RECT || (gf & SDF_FLAG_GLASS) !== 0)) break;
            if (instI32[gb + 33] !== instZ) break;
            if (this.glassTracker.isInstDirty(gEnd)) break;
            let overlapsPrev = false;
            for (let prev = i; prev < gEnd; prev++) {
              if (instOverlapStrict(instF32, prev, gEnd)) {
                overlapsPrev = true;
                break;
              }
            }
            if (overlapsPrev) break;
            gEnd++;
          }

          if (curTexId !== 0) {
            pass.setBindGroup(0, getSdfBindGroup(0));
            curTexId = 0;
          }
          pass.draw(4, gEnd - i, 0, i);
          this.glassTracker.advanceTo(gEnd);
          for (let k = i; k < gEnd; k++) {
            this.glassTracker.markInst(instF32, k);
          }
          i = gEnd;
          continue;
        }

        const texId = (kind === SDF_KIND_IMAGE_QUAD || kind === SDF_KIND_TEXTURE_TARGET)
          ? instU32[fBase + 32]
          : 0;
        const hasPendingGrids = hasGrids && gridCursor < gridCount;
        const nextGridZ = hasPendingGrids ? gridI32[gridOrder[gridCursor] * 16 + 12] : 0x7fffffff;
        let j = i + 1;
        while (j < instCount) {
          const jb = j * 36;
          const jk = instU32[jb + 28];
          const jf = instU32[jb + 29];
          if (useOffscreen && (jk === SDF_KIND_GLASS_RECT || (jf & SDF_FLAG_GLASS) !== 0)) break;
          const jt = (jk === SDF_KIND_IMAGE_QUAD || jk === SDF_KIND_TEXTURE_TARGET) ? instU32[jb + 32] : 0;
          if (jt !== texId) break;
          if (hasPendingGrids && instI32[jb + 33] > nextGridZ) break;
          j++;
        }

        if (texId !== curTexId) {
          pass.setBindGroup(0, getSdfBindGroup(texId));
          curTexId = texId;
        }
        pass.draw(4, j - i, 0, i);

        if (useOffscreen && this.glassTracker.undirtyCount > 0) {
          for (let k = i; k < j; k++) {
            this.glassTracker.markInst(instF32, k);
            if (this.glassTracker.undirtyCount <= 0) break;
          }
        }
        i = j;
      }
    }

    // Emit any remaining GPU CellGrids (z_layer >= last SDF instance)
    if (hasGrids && gridCursor < gridCount) {
      emitCellGridRange(0, false);
    }

    pass.end();

    if (useOffscreen && this.presentBg) {
      const ppass = encoder.beginRenderPass({
        colorAttachments: [{ view: swapView, loadOp: 'clear', storeOp: 'store', clearValue }],
      });
      ppass.setPipeline(this.presentPipe);
      ppass.setBindGroup(0, this.presentBg);
      ppass.draw(3, 1, 0, 0);
      ppass.end();
    }

    this.device.queue.submit([encoder.finish()]);
    return blurPasses;
  }
}

function computeCanvasBacking(rectW, rectH, dprIn, devicePixelSize, maxTexDim, allowFallback, fallbackW, fallbackH) {
  const dpr = Math.max(1, Math.min(4, dprIn || 1));
  const limit = Math.max(256, maxTexDim || 8192);
  let pw = 0;
  let ph = 0;
  if (devicePixelSize && devicePixelSize.inlineSize > 0 && devicePixelSize.blockSize > 0) {
    pw = Math.round(devicePixelSize.inlineSize);
    ph = Math.round(devicePixelSize.blockSize);
  } else {
    const cssW = rectW > 0 ? rectW : (allowFallback ? (fallbackW || 1280) : 0);
    const cssH = rectH > 0 ? rectH : (allowFallback ? (fallbackH || 800) : 0);
    if (cssW <= 0 || cssH <= 0) {
      return { valid: false, pw: 0, ph: 0, w: 0, h: 0, dpr };
    }
    pw = Math.max(1, Math.round(cssW * dpr));
    ph = Math.max(1, Math.round(cssH * dpr));
  }
  pw = Math.max(1, Math.min(limit, pw));
  ph = Math.max(1, Math.min(limit, ph));
  // Derive logical size directly from exact physical backing size so w * dpr === pw (zero fractional-DPR blur!)
  const w = pw / dpr;
  const h = ph / dpr;
  return { valid: true, pw, ph, w, h, dpr };
}

/**
 * Mounts any Stilrent WebAssembly app (`--target wasm32`) onto an HTMLCanvasElement.
 *
 * @param {HTMLCanvasElement} canvas
 * @param {string | URL} wasmUrl
 * @param {{ assetBaseUrl?: string, onStatus?: (msg: string) => void, onError?: (err: Error) => void }} [options]
 */
// A name for an entry that no other has, on any device; they sort as they were made, by the time in
// milliseconds as those `kit/kept.ddr` makes itself do.
let lastId = 0;
function newId() {
  lastId = Math.max(lastId + 1, Date.now());
  let id = lastId + '-';
  for (const b of crypto.getRandomValues(new Uint8Array(6))) id += (b % 36).toString(36);
  return id;
}

// The entries kept as `<log>/<id>`: with `asked` as `<log>/<after>` the ids that sort after that one,
// a line each, as many as a reading of 64 KiB holds. One kept as "" was ended.
function entriesKept(storage, asked) {
  const cut = asked.lastIndexOf('/') + 1;
  const log = 'stilrent:' + asked.slice(0, cut);
  const after = asked.slice(cut);
  const ids = [];
  for (const k of storage.keys()) {
    if (!k.startsWith(log)) continue;
    const id = k.slice(log.length);
    if (id > after && !/[/\n]/.test(id) && storage.getItem(k)) ids.push(id);
  }
  ids.sort();
  let many = 0;
  for (let size = 0; many < ids.length && (size += ids[many].length + 1) <= 20000; many++);
  return ids.slice(0, many).join('\n');
}

// A picture kept in storage under `kept:<key>#<which>`, as `web_pick_picture` leaves one.
async function keptPicture(path) {
  const cut = path.lastIndexOf('#');
  const held = localStorage.getItem('stilrent:' + path.slice(5, cut < 0 ? undefined : cut)) || '';
  const [head, body] = held.split(',');
  if (!/^data:image\/(jpeg|png);base64$/.test(head)) throw new Error('no picture is kept there');
  return new Blob([Uint8Array.from(atob(body), (c) => c.charCodeAt(0))], { type: head.slice(5, -7) });
}

// `file` upright and small enough to be kept: a JPEG in a data address of less than 48 KiB.
async function smallPicture(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  try {
    for (let most = 1024; most >= 128; most = Math.round(most * 0.8)) {
      const by = Math.min(1, most / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(bmp.width * by));
      c.height = Math.max(1, Math.round(bmp.height * by));
      const g = c.getContext('2d');
      g.fillStyle = '#fff';
      g.fillRect(0, 0, c.width, c.height);
      g.drawImage(bmp, 0, 0, c.width, c.height);
      const said = c.toDataURL('image/jpeg', 0.8);
      if (said.length < 48 * 1024) return said;
    }
  } finally {
    bmp.close();
  }
  throw new Error('too large');
}

// Photos picked for `kit/photo.ddr`, each as a file under its name, in the page's own database.
const PHOTO_SIDE = 2560;
const photoStore = (mode, ask) => new Promise((resolve, reject) => {
  const open = indexedDB.open('stilrent', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('photos');
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const db = open.result;
    const work = db.transaction('photos', mode);
    const req = ask(work.objectStore('photos'));
    work.oncomplete = () => { db.close(); resolve(req.result); };
    work.onabort = work.onerror = () => { db.close(); reject(work.error); };
  };
});

const jpegOf = (canvas, quality) => new Promise((resolve, reject) => {
  canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('no picture came of it'))), 'image/jpeg', quality);
});

// `blob` upright, drawn no larger than `most` along its longer side.
async function photoCanvas(blob, most) {
  const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  try {
    const by = Math.min(1, most / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(bmp.width * by));
    c.height = Math.max(1, Math.round(bmp.height * by));
    const g = c.getContext('2d', { willReadFrequently: true });
    g.imageSmoothingQuality = 'high';
    g.drawImage(bmp, 0, 0, c.width, c.height);
    return c;
  } finally {
    bmp.close();
  }
}

// What becomes of a photo the program saves, where its page says nothing else (`options.onPhoto`).
function downloadPhoto(blob, title) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${title}.jpg`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

// The person picks one picture; `then` is given its file.
function pickImage(then) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  // In the page while the person picks: one outside it may be let go of before it answers.
  input.style.display = 'none';
  document.body.appendChild(input);
  input.oncancel = () => input.remove();
  input.onchange = () => {
    const file = input.files && input.files[0];
    input.remove();
    if (file) then(file);
  };
  input.click();
}

export async function mountStilrentApp(canvas, wasmUrl, options = {}) {
  const assetBaseUrl = (options.assetBaseUrl ?? 'assets/').replace(/\/?$/, '/');
  const onStatus = options.onStatus || (() => {});
  const onError = options.onError || (() => {});

  if (!navigator.gpu) {
    throw new Error('WebGPU is not available in this browser. Please use Chrome/Edge 113+ or Safari 26+ with WebGPU enabled.');
  }

  onStatus('Requesting WebGPU adapter…');
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) {
    throw new Error('Failed to acquire a WebGPU hardware adapter.');
  }
  const device = await adapter.requestDevice();
  const swapFormat = navigator.gpu.getPreferredCanvasFormat();
  const maxTexDim = device.limits?.maxTextureDimension2D || 8192;

  let instance = null;
  let rafId = 0;
  let destroyed = false;

  device.lost.then((info) => {
    const msg = `[Stilrent WebGPU] Device lost (${info.reason || 'unknown'}): ${info.message || ''}`;
    console.error(msg);
    if (!destroyed) {
      destroyed = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      onError(new Error(msg));
    }
  });

  // HiDPI canvas sizing (prefers ResizeObserver devicePixelContentBoxSize for exact fractional-DPR crispness)
  let lastDevicePixelSize = null;
  let lastLogicalW = 1280;
  let lastLogicalH = 800;
  let lastDpr = Math.max(1, Math.min(4, window.devicePixelRatio || 1));

  // How far the canvas goes on past `options.page` on each side, once the program is known to take it.
  let around = { top: 0, right: 0, bottom: 0, left: 0 };
  const readAround = () => {
    if (!('edges' in canvas.dataset)) return false;
    const [c, p] = [canvas, options.page].map((e) => e.getBoundingClientRect());
    const next = { top: p.top - c.top, right: c.right - p.right, bottom: c.bottom - p.bottom, left: p.left - c.left };
    const moved = Object.keys(next).some((k) => Math.abs(next[k] - around[k]) > 0.01);
    around = next;
    if (moved) instance.exports.stilrent_web_around(next.top, next.right, next.bottom, next.left);
    return moved;
  };
  const pageSize = (res) => [res.w - around.left - around.right, res.h - around.top - around.bottom];

  const getLogicalSize = (allowFallback = true) => {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.max(1, Math.min(4, window.devicePixelRatio || 1));
    const res = computeCanvasBacking(
      rect.width,
      rect.height,
      dpr,
      lastDevicePixelSize,
      maxTexDim,
      allowFallback,
      window.innerWidth,
      window.innerHeight,
    );
    if (!res.valid) {
      return { valid: false, w: lastLogicalW, h: lastLogicalH, dpr: lastDpr, pw: canvas.width, ph: canvas.height };
    }
    return res;
  };

  const syncCanvasBacking = (allowFallback = true) => {
    const res = getLogicalSize(allowFallback);
    if (!res.valid) return res;
    if (canvas.width !== res.pw || canvas.height !== res.ph) {
      canvas.width = res.pw;
      canvas.height = res.ph;
    }
    lastLogicalW = res.w;
    lastLogicalH = res.h;
    lastDpr = res.dpr;
    return res;
  };
  syncCanvasBacking(true);

  const gpu = new StilrentWebGpuRenderer(canvas, device, swapFormat);
  const fonts = new WebFontEngine();
  const speaker = new WebSpeaker();
  let stage = null;
  const decoder = new TextDecoder('utf-8');
  const encoder = new TextEncoder();

  // Hidden native <textarea> IME + mobile keyboard + clipboard bridge
  // What imeInput holds that was passed on already, and whether a Backspace key was, too.
  let typed = '';
  let deletesByKey = false;
  const forgetTyped = () => {
    typed = '';
    deletesByKey = false;
    if (imeInput.value !== '') imeInput.value = '';
  };
  const imeInput = document.createElement('textarea');
  imeInput.setAttribute('aria-label', 'Stilrent text input');
  imeInput.setAttribute('autocomplete', 'off');
  imeInput.setAttribute('autocorrect', 'off');
  imeInput.setAttribute('autocapitalize', 'off');
  imeInput.setAttribute('spellcheck', 'false');
  Object.assign(imeInput.style, {
    position: 'fixed', left: '-9999px', top: '0px', width: '1px', height: '1px',
    opacity: '0', padding: '0', border: '0', margin: '0', outline: 'none',
    background: 'transparent', color: 'transparent', caretColor: 'transparent',
    resize: 'none', overflow: 'hidden', pointerEvents: 'none', zIndex: '-1',
  });
  document.body.appendChild(imeInput);

  // Screen-reader ARIA live region
  const a11yLive = document.createElement('div');
  a11yLive.setAttribute('role', 'status');
  a11yLive.setAttribute('aria-live', 'polite');
  Object.assign(a11yLive.style, {
    position: 'fixed', width: '1px', height: '1px', overflow: 'hidden',
    clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap', pointerEvents: 'none',
  });
  document.body.appendChild(a11yLive);

  // Accessibility, native focus & overscroll bounce prevention on canvas
  if (!canvas.hasAttribute('tabindex')) canvas.setAttribute('tabindex', '0');
  if (!canvas.hasAttribute('role')) canvas.setAttribute('role', 'application');
  canvas.style.outline = 'none';
  canvas.style.cursor = 'default';
  canvas.style.touchAction = 'none';
  canvas.style.overscrollBehavior = 'none';
  canvas.style.userSelect = 'none';
  canvas.style.webkitUserSelect = 'none';
  const prevDocOverscroll = document.documentElement.style.overscrollBehavior;
  document.documentElement.style.overscrollBehavior = 'none';

  const darkMq = window.matchMedia('(prefers-color-scheme: dark)');
  const motionMq = window.matchMedia('(prefers-reduced-motion: reduce)');
  const mac = isMacBrowser();

  let isTextFocused = false;
  let isComposing = false;
  let activePointerId = -1;
  let activePointerBtn = 0;
  let pressedButtons = 0;
  let syncedClipboard = '';
  let lastClipboardWriteTs = 0;
  let lastSentW = lastLogicalW;
  let lastSentH = lastLogicalH;
  let lastSentDpr = lastDpr;
  const imageStates = new Map(); // path -> { status: 0|1|-1, handle, w, h }

  // Photos by name: one that waits to be read (a canvas), null while it is looked for, false once read.
  const photos = new Map();
  // Where the program's texts are kept: the page's own storage, or one its host gives.
  const storage = options.storage || {
    keys: () => Object.keys(localStorage),
    getItem: (k) => localStorage.getItem(k),
    setItem: (k, v) => localStorage.setItem(k, v),
  };
  const getMem = () => instance.exports.memory.buffer;
  const readUtf8 = (ptr, len) => {
    if (!ptr || len <= 0) return '';
    return decoder.decode(new Uint8Array(getMem(), ptr, len));
  };
  const writeUtf8Scratch = (str) => {
    const bytes = encoder.encode(str);
    if (bytes.length === 0) return { ptr: 0, len: 0 };
    const ptr = instance.exports.stilrent_web_alloc(bytes.length);
    if (!ptr) return { ptr: 0, len: 0 };
    new Uint8Array(getMem(), ptr, bytes.length).set(bytes);
    return { ptr, len: bytes.length };
  };
  const freeScratch = (ptr) => {
    if (ptr > 0) instance.exports.stilrent_web_free(ptr);
  };

  const scheduleFrame = () => {
    if (destroyed || document.hidden || rafId !== 0 || !instance) return;
    rafId = requestAnimationFrame((ts) => {
      rafId = 0;
      if (destroyed || document.hidden || !instance) return;
      const keepGoing = instance.exports.stilrent_web_tick(ts);
      if (keepGoing) scheduleFrame();
    });
  };

  // Something the program waits for came: it hears a tick and is drawn anew.
  const assetReady = () => {
    if (!instance || destroyed) return;
    instance.exports.stilrent_web_notify_asset_ready();
    scheduleFrame();
  };

  const resolveAssetUrl = (relPath) => {
    if (/^https?:\/\/|^data:|^blob:|\//.test(relPath)) return relPath;
    // Strip leading docs/assets/ if an app passes a repo-relative path
    const cleaned = relPath.replace(/^(\.\.\/)*docs\/assets\//, '').replace(/^assets\//, '');
    return assetBaseUrl + cleaned;
  };

  const stilrentWebImports = {
    web_now_ms: () => performance.now(),
    web_log: (ptr, len) => console.log('[Stilrent]', readUtf8(ptr, len)),
    web_get_viewport: (outPtr) => {
      const res = syncCanvasBacking(true);
      const [w, h] = pageSize(res);
      const { dpr } = res;
      lastSentW = w; lastSentH = h; lastSentDpr = dpr;
      const f32 = new Float32Array(getMem(), outPtr, 3);
      f32[0] = w; f32[1] = h; f32[2] = dpr;
    },
    web_get_system_prefs: (outPtr) => {
      const i32 = new Int32Array(getMem(), outPtr, 2);
      i32[0] = darkMq.matches ? 1 : 0;
      i32[1] = motionMq.matches ? 1 : 0;
    },
    web_request_frame: () => scheduleFrame(),

    web_gpu_set_shader: (slot, ptr, len) => {
      const wgsl = readUtf8(ptr, len);
      return gpu.setShader(slot, wgsl) ? 1 : 0;
    },
    web_gpu_init_pipelines: () => (gpu.initPipelines() ? 1 : 0),
    web_gpu_submit_scene: (
      vw, vh, scale, timeSecs,
      clearR, clearG, clearB, clearA,
      glyphHandle, fallbackHandle, hasGlass,
      instPtr, instCount,
      extraPtr, extraCount,
      cellPtr, cellCount,
      gridPtr, gridCount,
      texMapPtr, texMapCount,
    ) => gpu.submitScene(
      getMem(),
      vw, vh, scale, timeSecs,
      clearR, clearG, clearB, clearA,
      glyphHandle, fallbackHandle, hasGlass !== 0,
      instPtr, instCount,
      extraPtr, extraCount,
      cellPtr, cellCount,
      gridPtr, gridCount,
      texMapPtr, texMapCount,
    ),

    web_tex_create: (fmt, w, h) => gpu.createTexture(fmt, w, h),
    web_tex_upload_region: (handle, x, y, w, h, dataPtr, bpr) => {
      if (!dataPtr || w <= 0 || h <= 0) return;
      const bytes = new Uint8Array(getMem(), dataPtr, bpr * h);
      gpu.uploadTextureRegion(handle, x, y, w, h, bytes, bpr);
    },
    web_tex_destroy: (handle) => gpu.destroyTexture(handle),

    web_image_request: (pathPtr, pathLen, outInfoPtr) => {
      const path = readUtf8(pathPtr, pathLen);
      const out = new Int32Array(getMem(), outInfoPtr, 3);
      const existing = imageStates.get(path);
      if (existing) {
        out[0] = existing.handle;
        out[1] = existing.w;
        out[2] = existing.h;
        return existing.status;
      }
      const entry = { status: 0, handle: 0, w: 0, h: 0 };
      imageStates.set(path, entry);
      const url = resolveAssetUrl(path);
      (path.startsWith('kept:') ? keptPicture(path) : fetch(url).then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
        return res.blob();
      }))
        .then((blob) => createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }))
        .then((bmp) => {
          if (destroyed) { bmp.close(); return; }
          const { handle, width, height } = gpu.createTextureFromBitmap(bmp);
          bmp.close();
          entry.status = 1;
          entry.handle = handle;
          entry.w = width;
          entry.h = height;
          if (instance) {
            instance.exports.stilrent_web_notify_asset_ready();
            scheduleFrame();
          }
        })
        .catch((err) => {
          console.warn('[Stilrent] Failed to load image asset:', path, err);
          entry.status = -1;
          if (instance && !destroyed) {
            instance.exports.stilrent_web_notify_asset_ready();
          }
        });
      out[0] = 0; out[1] = 0; out[2] = 0;
      return 0;
    },

    web_font_metrics: (familyId, sizePt, outPtr) => {
      const m = fonts.metrics(familyId >>> 0, sizePt);
      const f32 = new Float32Array(getMem(), outPtr, 5);
      for (let i = 0; i < 5; i++) f32[i] = m[i];
    },
    web_font_ascii_advances: (familyId, sizePt, outPtr) => {
      const f32 = new Float32Array(getMem(), outPtr, 128);
      fonts.asciiAdvances(familyId >>> 0, sizePt, f32);
    },
    web_font_measure_cp: (familyId, sizePt, cp) => fonts.measureCodepoint(familyId >>> 0, sizePt, cp >>> 0),
    web_font_rasterize_glyph: (familyId, sizePt, scale, cp, outMetaPtr, outBufPtr, bufCap) => {
      const meta = new Float32Array(getMem(), outMetaPtr, 5);
      const buf = new Uint8Array(getMem(), outBufPtr, bufCap);
      return fonts.rasterizeGlyph(familyId >>> 0, sizePt, scale, cp >>> 0, meta, buf, bufCap);
    },

    web_audio_open: (rate) => (speaker.open(rate) ? 1 : 0),
    web_audio_push: (ptr, frames) => speaker.push(new Float32Array(getMem(), ptr, frames * 2), frames),
    web_audio_queued: () => speaker.queued(),
    web_audio_volume: (v) => { if (speaker.gain) speaker.gain.gain.value = v; },
    web_stage_begin: (ptr, len) => {
      try { stage = new WebStage(gpu, readUtf8(ptr, len)); return 1; } catch (err) { console.error('[Stilrent stage]', err); return 0; }
    },
    web_stage_shape: (id, vPtr, vLen, iPtr, iLen) => stage.keep(id, new Float32Array(getMem(), vPtr, vLen), new Uint32Array(getMem(), iPtr, iLen)),
    web_stage_draw: (tex, w, h, fPtr, pPtr, pieces, rPtr, runs) => stage.draw(
      tex, w, h, new Float32Array(getMem(), fPtr, 76),
      pieces ? new Float32Array(getMem(), pPtr, pieces * 24) : new Float32Array(0),
      runs ? new Uint32Array(getMem(), rPtr, runs * 3) : new Uint32Array(0),
    ),

    web_set_cursor: (kind) => {
      const css = CURSOR_CSS[kind] || 'default';
      canvas.style.cursor = css;
      if (activePointerId !== -1) {
        document.documentElement.style.cursor = css;
      }
    },
    web_set_title: (ptr, len) => {
      const t = readUtf8(ptr, len);
      if (t) {
        document.title = t;
        canvas.setAttribute('aria-label', t);
      }
    },
    web_set_theme_bg: (r, g, b, dark) => {
      const ri = Math.round(Math.max(0, Math.min(1, r)) * 255);
      const gi = Math.round(Math.max(0, Math.min(1, g)) * 255);
      const bi = Math.round(Math.max(0, Math.min(1, b)) * 255);
      const hex = `#${ri.toString(16).padStart(2, '0')}${gi.toString(16).padStart(2, '0')}${bi.toString(16).padStart(2, '0')}`;
      document.documentElement.style.backgroundColor = hex;
      document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
      document.body.style.backgroundColor = hex;
      let meta = document.querySelector('meta[name="theme-color"]');
      if (!meta) {
        meta = document.createElement('meta');
        meta.name = 'theme-color';
        document.head.appendChild(meta);
      }
      meta.content = hex;
    },
    web_set_text_input_state: (focused, x, y, w, h) => {
      isTextFocused = focused !== 0;
      if (isTextFocused) {
        const rect = canvas.getBoundingClientRect();
        imeInput.style.left = `${Math.round(rect.left + around.left + x)}px`;
        imeInput.style.top = `${Math.round(rect.top + around.top + y)}px`;
        imeInput.style.width = `${Math.max(2, Math.round(w))}px`;
        imeInput.style.height = `${Math.max(16, Math.round(h))}px`;
        if (document.activeElement !== imeInput) {
          imeInput.focus({ preventScroll: true });
        }
      } else {
        if (isComposing) {
          isComposing = false;
          if (instance) instance.exports.stilrent_web_ime_preedit(0, 0, 0, 0);
        }
        imeInput.style.left = '-9999px';
        forgetTyped();
        if (document.activeElement === imeInput) {
          canvas.focus({ preventScroll: true });
        }
      }
    },
    web_clipboard_write: (ptr, len) => {
      const text = readUtf8(ptr, len);
      syncedClipboard = text;
      lastClipboardWriteTs = performance.now();
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).catch(() => {});
      }
      return 1;
    },
    web_clipboard_read: (outPtr, cap) => {
      if (!syncedClipboard) return 0;
      const bytes = encoder.encode(syncedClipboard);
      const n = Math.min(bytes.length, cap);
      new Uint8Array(getMem(), outPtr, n).set(bytes.subarray(0, n));
      return n;
    },
    web_a11y_announce: (ptr, len) => {
      a11yLive.textContent = readUtf8(ptr, len);
    },
    web_storage_get: (kPtr, kLen, outPtr, cap) => {
      try {
        const key = readUtf8(kPtr, kLen);
        const val = key === 'host.id' ? newId()
          : key.startsWith('host.entries:') ? entriesKept(storage, key.slice(13))
            : storage.getItem('stilrent:' + key);
        if (val === null) return -1;
        const bytes = encoder.encode(val);
        const n = Math.min(bytes.length, cap);
        new Uint8Array(getMem(), outPtr, n).set(bytes.subarray(0, n));
        return n;
      } catch (_) {
        return -1;
      }
    },
    web_wall_clock: (outPtr) => {
      const now = new Date();
      const out = new Float64Array(getMem(), outPtr, 2);
      out[0] = Math.floor(now.getTime() / 1000);
      out[1] = -now.getTimezoneOffset();
    },
    web_pick_picture: (kPtr, kLen) => {
      const key = readUtf8(kPtr, kLen);
      pickImage(async (file) => {
        if (destroyed) return;
        try {
          storage.setItem('stilrent:' + key, await smallPicture(file));
        } catch (err) {
          console.warn('[Stilrent] The picture could not be kept', err);
        }
        assetReady();
      });
    },
    web_photo_pick: (kPtr, kLen) => {
      const key = readUtf8(kPtr, kLen);
      pickImage(async (file) => {
        try {
          const c = await photoCanvas(file, PHOTO_SIDE);
          if (destroyed) return;
          photos.set(key, c);
          assetReady();
          const kept = { type: 'image/jpeg', data: await (await jpegOf(c, 0.94)).arrayBuffer() };
          await photoStore('readwrite', (s) => s.put(kept, key));
        } catch (err) {
          console.warn('[Stilrent] The photo could not be read or kept', err);
        }
      });
    },
    web_photo_size: (kPtr, kLen, out) => {
      const key = readUtf8(kPtr, kLen);
      if (!photos.has(key)) {
        photos.set(key, null);
        photoStore('readonly', (s) => s.get(key)).then(async (kept) => {
          if (!kept) return;
          const c = await photoCanvas(new Blob([kept.data], { type: kept.type }), PHOTO_SIDE);
          // One picked meanwhile stands.
          if (destroyed || photos.get(key) !== null) return;
          photos.set(key, c);
          assetReady();
        }).catch((err) => console.warn('[Stilrent] The photo kept could not be read', err));
      }
      const c = photos.get(key);
      if (!c) return 0;
      new Int32Array(getMem(), out, 2).set([c.width, c.height]);
      return 1;
    },
    web_photo_read: (kPtr, kLen, to, len) => {
      const key = readUtf8(kPtr, kLen);
      const c = photos.get(key);
      if (!c || len !== c.width * c.height * 4) return 0;
      new Uint8Array(getMem(), to, len).set(c.getContext('2d').getImageData(0, 0, c.width, c.height).data);
      photos.set(key, false);
      return 1;
    },
    web_photo_save: (tPtr, tLen, w, h, from) => {
      const title = readUtf8(tPtr, tLen);
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(getMem(), from, w * h * 4).slice(), w, h), 0, 0);
      jpegOf(c, 0.94).then((blob) => (options.onPhoto || downloadPhoto)(blob, title, w, h))
        .catch((err) => console.warn('[Stilrent] The photo could not be saved', err));
    },
    web_photo_forget: (kPtr, kLen) => {
      const key = readUtf8(kPtr, kLen);
      photos.set(key, false);
      photoStore('readwrite', (s) => s.delete(key)).catch(() => {});
    },
    web_storage_set: (kPtr, kLen, vPtr, vLen) => {
      try {
        storage.setItem('stilrent:' + readUtf8(kPtr, kLen), readUtf8(vPtr, vLen));
      } catch (_) {}
    },
  };

  onStatus('Fetching & compiling WebAssembly module…');
  const wasmRes = await fetch(wasmUrl);
  if (!wasmRes.ok) {
    throw new Error(`Failed to fetch ${wasmUrl}: HTTP ${wasmRes.status}`);
  }
  const wasmBytes = await wasmRes.arrayBuffer();
  const wasmMod = await WebAssembly.compile(wasmBytes);

  // Strictly typed WASM imports: zero stubbed native imports needed!
  const importObj = {
    stilrent_web: stilrentWebImports,
    dunder: {
      print_i32: (v) => console.log('[Stilrent]', v),
      print_i64: (v) => console.log('[Stilrent]', v),
      print_u32: (v) => console.log('[Stilrent]', v >>> 0),
      print_u64: (v) => console.log('[Stilrent]', v),
      print_bool: (v) => console.log('[Stilrent]', Boolean(v)),
      print_rune: (v) => console.log('[Stilrent]', String.fromCodePoint(v)),
      print_f32: (v) => console.log('[Stilrent]', v),
      print_f64: (v) => console.log('[Stilrent]', v),
      print_string: (ptr) => {
        const dv = new DataView(getMem());
        const len = Number(dv.getBigUint64(ptr, true));
        console.log('[Stilrent]', readUtf8(ptr + 8, len));
      },
    },
  };

  onStatus('Initializing Stilrent + Prisma WGSL pipelines…');
  instance = await WebAssembly.instantiate(wasmMod, importObj);

  // Inform WASM runtime of host OS convention (macOS Cmd vs Windows/Linux Ctrl) BEFORE main()
  if (typeof instance.exports.stilrent_web_set_host_is_macos === 'function') {
    instance.exports.stilrent_web_set_host_is_macos(mac ? 1 : 0);
  }

  // Whether it is played with fingers, so that a game shows its own keys from its first frame.
  if (typeof instance.exports.stilrent_web_set_host_has_touch === 'function') {
    instance.exports.stilrent_web_set_host_has_touch(matchMedia('(pointer: coarse)').matches ? 1 : 0);
  }

  // The canvas may be laid out larger than the page, for a program that knows to fill it: `data-edges`
  // says so, for the host's own style to go by.
  if (options.page && typeof instance.exports.stilrent_web_around === 'function') {
    canvas.dataset.edges = '';
    readAround();
  }

  // Run Dunder `main()` -> AppRunner::run_pure mounts WebSession, compiles all 9 Prisma shaders -> WGSL, renders Frame 1!
  const rc = instance.exports.main();
  if (rc !== 0) {
    throw new Error(`Stilrent WASM main() exited with status ${rc}`);
  }

  // =========================================================================
  // Web-Native DOM Event Wiring
  // =========================================================================
  const cleanups = [];
  const listen = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };

  // Only within a touch or a key may a page begin to sound; a lifted finger counts and one put down
  // may not.
  for (const type of ['pointerdown', 'pointerup', 'touchend', 'keydown']) listen(window, type, () => speaker.wake(), { capture: true, passive: true });
  cleanups.push(() => speaker.close());

  const toCanvasLocal = (e) => {
    const rect = canvas.getBoundingClientRect();
    return [e.clientX - rect.left - around.left, e.clientY - rect.top - around.top];
  };

  // Multi-click tracker (pointerdown doesn't always carry e.detail on touch/all browsers)
  let lastDownTs = 0;
  let lastDownX = 0;
  let lastDownY = 0;
  let lastDownBtn = -1;
  let clickCount = 1;

  // A finger scrolls what is under it, which the program tells from a tap or a drag. Every finger
  // is told, and the program picks: one scrolls and presses, and a node with `on_finger` has all
  // of its own. A program built before it took touches gets them as a mouse.
  const takesTouch = typeof instance.exports.stilrent_web_touch === 'function';
  if (takesTouch) canvas.dataset.touch = '';
  const fingers = new Set();
  let touchedLast = false;
  // Fingers whose end was never told, as when the window lost them.
  const dropFinger = (id) => {
    if (!fingers.delete(id)) return;
    instance.exports.stilrent_web_touch(3, id, 0, 0, performance.now());
    scheduleFrame();
  };
  const dropFingers = () => { for (const id of [...fingers]) dropFinger(id); };
  // The mouse a browser plays after a tap would take the focus back from a field it brought up.
  listen(canvas, 'mousedown', (e) => { if (touchedLast) e.preventDefault(); });
  const onTouch = (kind, e) => {
    if (!takesTouch || e.pointerType !== 'touch') return false;
    if (kind === 0) {
      touchedLast = true;
      // The first finger of a touch: any still held was never told to lift.
      if (e.isPrimary) dropFingers();
    } else if (!fingers.has(e.pointerId)) return true;
    if (kind === 0) {
      fingers.add(e.pointerId);
      try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
      if (!isTextFocused) canvas.focus({ preventScroll: true });
    } else if (kind > 1) {
      fingers.delete(e.pointerId);
    }
    const [x, y] = toCanvasLocal(e);
    instance.exports.stilrent_web_touch(kind, e.pointerId, x, y, e.timeStamp);
    // A press shows at once, and a field takes the keyboard within the person's own gesture.
    if (kind === 1 || instance.exports.stilrent_web_tick(performance.now())) scheduleFrame();
    return true;
  };

  listen(canvas, 'pointerdown', (e) => {
    touchedLast = false;
    if (onTouch(0, e)) return;
    // Ignore secondary touch fingers while a primary pointer interaction is active
    if (e.isPrimary === false && activePointerId !== -1) return;
    if (e.button === 2 && !e.shiftKey) e.preventDefault();
    const [x, y] = toCanvasLocal(e);
    const now = performance.now();
    if (e.button === lastDownBtn && now - lastDownTs < 420 && Math.hypot(x - lastDownX, y - lastDownY) < 6) {
      clickCount = Math.min(3, clickCount + 1);
    } else {
      clickCount = 1;
    }
    lastDownTs = now; lastDownX = x; lastDownY = y; lastDownBtn = e.button;

    if (e.button >= 0 && e.button < 16) {
      pressedButtons |= (1 << e.button);
    }
    if (activePointerId === -1 && (e.button === 0 || e.button === 1 || e.button === 2)) {
      try {
        canvas.setPointerCapture(e.pointerId);
        activePointerId = e.pointerId;
        activePointerBtn = e.button;
        document.documentElement.style.cursor = canvas.style.cursor || 'default';
      } catch (_) {}
    }
    if (!isTextFocused) {
      canvas.focus({ preventScroll: true });
    }
    instance.exports.stilrent_web_mouse_down(x, y, e.button, clickCount, eventModifiers(e));
    // Tick synchronously on pointerdown for ultra-low-latency response & immediate IME focus inside user gesture!
    const keep = instance.exports.stilrent_web_tick(performance.now());
    if (keep) scheduleFrame();
  });

  listen(canvas, 'pointermove', (e) => {
    if (onTouch(1, e)) return;
    if (e.isPrimary === false && activePointerId !== -1) return;
    const mods = eventModifiers(e);
    if (activePointerId === e.pointerId && typeof e.getCoalescedEvents === 'function') {
      const coalesced = e.getCoalescedEvents();
      if (coalesced && coalesced.length > 0) {
        const rect = canvas.getBoundingClientRect();
        for (let i = 0; i < coalesced.length; i++) {
          const ce = coalesced[i];
          instance.exports.stilrent_web_mouse_move(ce.clientX - rect.left - around.left, ce.clientY - rect.top - around.top, mods);
        }
        scheduleFrame();
        return;
      }
    }
    const [x, y] = toCanvasLocal(e);
    instance.exports.stilrent_web_mouse_move(x, y, mods);
    scheduleFrame();
  });

  const handlePointerEnd = (e) => {
    if (e.isPrimary === false && activePointerId !== -1 && e.pointerId !== activePointerId) return;
    if (e.button >= 0 && e.button < 16) {
      pressedButtons &= ~(1 << e.button);
    }
    if (activePointerId === e.pointerId && pressedButtons === 0) {
      try { canvas.releasePointerCapture(e.pointerId); } catch (_) {}
      activePointerId = -1;
      document.documentElement.style.cursor = '';
    }
    const [x, y] = toCanvasLocal(e);
    instance.exports.stilrent_web_mouse_up(x, y, e.button, eventModifiers(e));
    const keep = instance.exports.stilrent_web_tick(performance.now());
    if (keep) scheduleFrame();
  };
  listen(canvas, 'pointerup', (e) => { if (!onTouch(2, e)) handlePointerEnd(e); });
  listen(canvas, 'pointercancel', (e) => {
    if (onTouch(3, e)) return;
    pressedButtons = 0;
    handlePointerEnd(e);
  });

  // Guard against browser-revoked pointer capture (Alt-Tab, OS dialogs, Escape)
  listen(canvas, 'lostpointercapture', (e) => {
    dropFinger(e.pointerId);
    if (activePointerId === e.pointerId) {
      const btn = activePointerBtn;
      activePointerId = -1;
      document.documentElement.style.cursor = '';
      if (pressedButtons !== 0) {
        pressedButtons = 0;
        const [x, y] = toCanvasLocal(e);
        instance.exports.stilrent_web_mouse_up(x, y, btn, 0);
        scheduleFrame();
      }
    }
  });

  listen(canvas, 'pointerleave', (e) => {
    if (takesTouch && e.pointerType === 'touch') return;
    if (activePointerId === -1 && pressedButtons === 0) {
      instance.exports.stilrent_web_mouse_leave();
      scheduleFrame();
    }
  });

  // Prevent browser right-click context menu so Stilrent owns right-click (Shift+RightClick keeps DevTools access)
  listen(canvas, 'contextmenu', (e) => {
    if (!e.shiftKey) e.preventDefault();
  });

  // Native smooth trackpad scroll, mouse wheel (with discrete glide), Shift+Wheel & pinch-to-zoom
  listen(canvas, 'wheel', (e) => {
    e.preventDefault();
    const [x, y] = toCanvasLocal(e);
    const mods = eventModifiers(e);
    const res = classifyWheelEvent(e, lastLogicalH);
    if (res.kind === 'magnify') {
      instance.exports.stilrent_web_magnify(x, y, res.delta, mods);
    } else {
      instance.exports.stilrent_web_wheel(x, y, res.dx, res.dy, res.precise, res.phase, mods);
    }
    scheduleFrame();
  }, { passive: false });

  // Keyboard routing (shared between canvas and hidden IME textarea)
  const handleKeyDown = (e) => {
    if (isComposing || e.isComposing || e.keyCode === 229) return;
    if (isBrowserReservedShortcut(e, mac)) return;

    if (e.key === 'Backspace') {
      deletesByKey = true;
    } else if (!isPrintableKeyEvent(e) && !['Shift', 'Alt', 'AltGraph', 'Control', 'Meta', 'CapsLock'].includes(e.key)) {
      forgetTyped();
    }
    const vk = eventToMacVk(e);
    const mods = eventModifiers(e);
    const primary = mac ? e.metaKey : e.ctrlKey;
    const k = (e.key || '').toLowerCase();

    if (shouldPreventKeyDefault(e, mac, isTextFocused)) {
      e.preventDefault();
    }

    // Native clipboard handling:
    // - Primary+V: let browser fire unified `paste` event (avoids double-paste & needs zero async read permission!)
    // - Primary+C / Primary+X: tick synchronously inside the keydown user gesture so navigator.clipboard.writeText
    //   succeeds in Safari/Firefox/Chrome AND `copy`/`cut` listeners can populate e.clipboardData!
    if (primary && !e.altKey && (k === 'v' || k === 'c' || k === 'x')) {
      if (k === 'v') {
        return;
      }
      instance.exports.stilrent_web_key_down(vk, mods, e.repeat ? 1 : 0, 0, 0);
      const keep = instance.exports.stilrent_web_tick(performance.now());
      if (keep) scheduleFrame();
      return;
    }

    const printable = isPrintableKeyEvent(e);
    let txtBuf = { ptr: 0, len: 0 };
    if (printable && !isTextFocused) {
      txtBuf = writeUtf8Scratch(e.key);
    }
    instance.exports.stilrent_web_key_down(vk, mods, e.repeat ? 1 : 0, txtBuf.ptr, txtBuf.len);
    freeScratch(txtBuf.ptr);

    // When NOT routed through imeInput (e.g., direct typing while canvas focused), emit TextInput too
    if (printable && !isTextFocused) {
      const tb = writeUtf8Scratch(e.key);
      if (tb.len > 0) instance.exports.stilrent_web_text_input(tb.ptr, tb.len);
      freeScratch(tb.ptr);
    }
    scheduleFrame();
  };

  const handleKeyUp = (e) => {
    if (isComposing || e.isComposing || e.keyCode === 229) return;
    const vk = eventToMacVk(e);
    instance.exports.stilrent_web_key_up(vk, eventModifiers(e));
    scheduleFrame();
  };

  listen(canvas, 'keydown', handleKeyDown);
  listen(canvas, 'keyup', handleKeyUp);
  listen(imeInput, 'keydown', handleKeyDown);
  listen(imeInput, 'keyup', handleKeyUp);

  // Native IME composition + text input + clipboard copy/cut/paste bridge
  listen(imeInput, 'compositionstart', () => { isComposing = true; });
  listen(imeInput, 'compositionupdate', (e) => {
    const data = e.data || '';
    const tb = writeUtf8Scratch(data);
    instance.exports.stilrent_web_ime_preedit(tb.ptr, tb.len, tb.len, tb.len);
    freeScratch(tb.ptr);
    scheduleFrame();
  });
  listen(imeInput, 'compositionend', (e) => {
    isComposing = false;
    const data = e.data || (imeInput.value.startsWith(typed) ? imeInput.value.slice(typed.length) : imeInput.value);
    forgetTyped();
    if (data.length > 0) {
      const tb = writeUtf8Scratch(data);
      instance.exports.stilrent_web_ime_commit(tb.ptr, tb.len);
      freeScratch(tb.ptr);
    } else {
      instance.exports.stilrent_web_ime_preedit(0, 0, 0, 0);
    }
    scheduleFrame();
  });
  listen(imeInput, 'compositioncancel', () => {
    if (!isComposing) return;
    isComposing = false;
    forgetTyped();
    instance.exports.stilrent_web_ime_preedit(0, 0, 0, 0);
    scheduleFrame();
  });
  // What was typed stays in imeInput until the caret goes elsewhere: a keyboard hands its letters over
  // from another process, and one on its way is lost when the value is written under it. Only what is
  // new since `typed` is passed on; what the keyboard itself took back is taken back first.
  listen(imeInput, 'input', () => {
    if (isComposing) return;
    const raw = imeInput.value;
    let same = 0;
    while (same < raw.length && same < typed.length && raw[same] === typed[same]) same++;
    const gone = deletesByKey ? 0 : Array.from(typed.slice(same)).length;
    deletesByKey = false;
    typed = raw;
    for (let i = 0; i < gone; i++) {
      instance.exports.stilrent_web_key_down(0x33, 0, 0, 0, 0);
      instance.exports.stilrent_web_key_up(0x33, 0);
    }
    const val = sanitizeDirectInputText(raw.slice(same));
    if (val.length > 0) {
      const tb = writeUtf8Scratch(val);
      instance.exports.stilrent_web_text_input(tb.ptr, tb.len);
      freeScratch(tb.ptr);
    }
    if (gone > 0 || val.length > 0) scheduleFrame();
  });
  listen(canvas, 'pointerdown', () => { if (!isComposing) forgetTyped(); });

  const handleClipboardCopyOrCut = (e) => {
    if (performance.now() - lastClipboardWriteTs < 250 && syncedClipboard.length > 0 && e.clipboardData) {
      e.preventDefault();
      e.clipboardData.setData('text/plain', syncedClipboard);
    }
  };
  listen(imeInput, 'copy', handleClipboardCopyOrCut);
  listen(imeInput, 'cut', handleClipboardCopyOrCut);
  listen(window, 'copy', handleClipboardCopyOrCut);
  listen(window, 'cut', handleClipboardCopyOrCut);

  const handlePaste = (e) => {
    if (e.target === imeInput && e.currentTarget === window) return;
    const active = document.activeElement;
    if (e.currentTarget === window && active !== canvas && active !== imeInput && active !== document.body) {
      return;
    }
    e.preventDefault();
    const text = normalizeClipboardText(e.clipboardData?.getData('text/plain') || '');
    syncedClipboard = text;
    if (text.length > 0) {
      const tb = writeUtf8Scratch(text);
      instance.exports.stilrent_web_text_input(tb.ptr, tb.len);
      freeScratch(tb.ptr);
      scheduleFrame();
    }
  };
  listen(imeInput, 'paste', handlePaste);
  listen(window, 'paste', handlePaste);

  // Live HiDPI ResizeObserver + DPR watcher (deduplicated zero-flicker synchronous redraw!)
  const handleResize = (entries) => {
    if (destroyed || !instance) return;
    if (Array.isArray(entries) && entries.length > 0) {
      const dp = entries[0]?.devicePixelContentBoxSize;
      if (dp && dp.length > 0 && dp[0].inlineSize > 0 && dp[0].blockSize > 0) {
        lastDevicePixelSize = dp[0];
      } else {
        lastDevicePixelSize = null;
      }
    } else {
      lastDevicePixelSize = null;
    }
    const res = syncCanvasBacking(false);
    if (!res.valid) return;
    const moved = readAround();
    const [w, h] = pageSize(res);
    if (
      !moved &&
      Math.abs(w - lastSentW) <= 0.01 &&
      Math.abs(h - lastSentH) <= 0.01 &&
      Math.abs(res.dpr - lastSentDpr) <= 0.005
    ) {
      return;
    }
    lastSentW = w;
    lastSentH = h;
    lastSentDpr = res.dpr;
    instance.exports.stilrent_web_resize(w, h, res.dpr);
    const keep = instance.exports.stilrent_web_tick(performance.now());
    if (keep) scheduleFrame();
  };
  const ro = new ResizeObserver(handleResize);
  try {
    ro.observe(canvas, { box: 'device-pixel-content-box' });
  } catch (_) {
    ro.observe(canvas);
  }
  cleanups.push(() => ro.disconnect());
  if ('edges' in canvas.dataset) {
    const po = new ResizeObserver(() => handleResize());
    po.observe(options.page);
    cleanups.push(() => po.disconnect());
  }
  listen(window, 'resize', () => handleResize());

  // Watch devicePixelRatio changes (moving window between Retina & standard displays)
  let dprMq = null;
  const watchDpr = () => {
    if (dprMq) dprMq.removeEventListener('change', onDprChange);
    dprMq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    dprMq.addEventListener('change', onDprChange);
  };
  const onDprChange = () => { watchDpr(); handleResize(); };
  watchDpr();
  cleanups.push(() => { if (dprMq) dprMq.removeEventListener('change', onDprChange); });

  // System dark-mode & reduced-motion media queries
  const pushPrefs = () => {
    instance.exports.stilrent_web_system_prefs(darkMq.matches ? 1 : 0, motionMq.matches ? 1 : 0);
    scheduleFrame();
  };
  listen(darkMq, 'change', pushPrefs);
  listen(motionMq, 'change', pushPrefs);

  // Focus/blur, embedded canvas focusout & tab visibility (0% background CPU + zero stuck modifiers/drags/IME!)
  const handleAppBlur = () => {
    if (destroyed || !instance) return;
    if (isComposing) {
      isComposing = false;
      forgetTyped();
      instance.exports.stilrent_web_ime_preedit(0, 0, 0, 0);
    }
    dropFingers();
    if (activePointerId !== -1) {
      try { canvas.releasePointerCapture(activePointerId); } catch (_) {}
      activePointerId = -1;
      document.documentElement.style.cursor = '';
    }
    pressedButtons = 0;
    instance.exports.stilrent_web_mouse_leave();
    instance.exports.stilrent_web_focus(0);
    if (!document.hidden) scheduleFrame();
  };

  listen(window, 'focus', () => {
    if (destroyed || !instance) return;
    instance.exports.stilrent_web_focus(1);
    scheduleFrame();
  });
  listen(window, 'blur', handleAppBlur);

  const handleFocusOut = (e) => {
    const next = e.relatedTarget;
    if (next === canvas || next === imeInput) return;
    handleAppBlur();
  };
  listen(canvas, 'focusout', handleFocusOut);
  listen(imeInput, 'focusout', handleFocusOut);

  listen(document, 'visibilitychange', () => {
    if (document.hidden) {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      handleAppBlur();
    } else if (!destroyed && instance) {
      scheduleFrame();
    }
  });

  // Focus canvas cleanly on mount
  canvas.focus({ preventScroll: true });

  // Return clean library controller handle
  return {
    getStats() {
      if (destroyed || !instance) return null;
      const ptr = instance.exports.stilrent_web_alloc(64);
      if (!ptr) return null;
      instance.exports.stilrent_web_get_stats(ptr);
      const dv = new DataView(getMem());
      const arr = [];
      for (let i = 0; i < 8; i++) arr.push(dv.getFloat64(ptr + i * 8, true));
      instance.exports.stilrent_web_free(ptr);
      return {
        frameCount: arr[0],
        nodeCount: arr[1],
        instanceCount: arr[2],
        layoutUs: arr[3],
        paintUs: arr[4],
        gpuUs: arr[5],
        glassPasses: arr[6],
        animating: arr[7] > 0.5,
        cursor: canvas.style.cursor || 'default',
        textFocused: isTextFocused,
        dpr: window.devicePixelRatio || 1,
        viewport: { w: lastLogicalW, h: lastLogicalH, dpr: lastDpr },
        shaderCount: gpu.shaderModules.filter(Boolean).length,
        shaderErrors: [...gpu.shaderErrors],
      };
    },
    getCompiledWgsl(slot) {
      return gpu.shaderSources[slot] || '';
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      document.documentElement.style.cursor = '';
      document.documentElement.style.overscrollBehavior = prevDocOverscroll;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      for (const fn of cleanups) fn();
      gpu.dispose();
      imeInput.remove();
      a11yLive.remove();
    },
  };
}

export const _stilrentWebInternals = {
  CODE_TO_MAC_VK,
  eventToMacVk,
  eventModifiers,
  isBrowserReservedShortcut,
  isPrintableKeyEvent,
  shouldPreventKeyDefault,
  normalizeClipboardText,
  sanitizeDirectInputText,
  classifyWheelEvent,
  computeCanvasBacking,
  GlassDirtyTracker,
  StilrentWebGpuRenderer,
  WebFontEngine,
};
