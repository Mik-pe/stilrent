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
  KeyC: 8, KeyV: 9, KeyB: 11, KeyQ: 12, KeyW: 13, KeyE: 14, KeyR: 15,
  KeyY: 16, KeyT: 17, Digit1: 18, Digit2: 19, Digit3: 20, Digit4: 21,
  Digit6: 22, Digit5: 23, Equal: 24, Digit9: 25, Digit7: 26, Minus: 27,
  Digit8: 28, Digit0: 29, BracketRight: 30, KeyO: 31, KeyU: 32, BracketLeft: 33,
  KeyI: 34, KeyP: 35, Enter: 36, NumpadEnter: 76, KeyL: 37, KeyJ: 38,
  Quote: 39, KeyK: 40, Semicolon: 41, Backslash: 42, Comma: 43, Slash: 44,
  KeyN: 45, KeyM: 46, Period: 47, Tab: 48, Space: 49, Backquote: 50,
  Backspace: 51, Escape: 53, NumpadAdd: 69, NumpadSubtract: 78, Numpad0: 82,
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
  const plat = navigator.userAgentData?.platform || navigator.platform || '';
  return /mac|iphone|ipad/i.test(plat);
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
      case 1: return `600 ${sz} -apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", system-ui, sans-serif`;
      case 2: return `italic 400 ${sz} -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif`;
      case 3: return `italic 600 ${sz} -apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", system-ui, sans-serif`;
      case 4: return `400 ${sz} ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace`;
      case 5: return `600 ${sz} ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace`;
      case 6: return `400 ${sz} Georgia, "New York", ui-serif, serif`;
      default: return `400 ${sz} -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif`;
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
    const ascent = mH.fontBoundingBoxAscent || mH.actualBoundingBoxAscent || sizePt * 0.82;
    const descent = mH.fontBoundingBoxDescent || mH.actualBoundingBoxDescent || sizePt * 0.22;
    const leading = Math.max(0, sizePt * 0.08);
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
    const pxSize = sizePt * s;
    const ch = String.fromCodePoint(cp);
    this.setFont(familyId, pxSize);
    const tm = this.ctx.measureText(ch);
    const advPt = tm.width / s;

    if (cp === 32 || cp === 9 || cp === 10 || cp === 13 || cp === 0xa0) {
      outMetaF32[0] = 0; outMetaF32[1] = 0; outMetaF32[2] = 0; outMetaF32[3] = 0; outMetaF32[4] = advPt;
      return 0;
    }

    const left = Math.ceil(tm.actualBoundingBoxLeft || pxSize * 0.25) + 4;
    const right = Math.ceil(Math.max(tm.actualBoundingBoxRight || 0, tm.width)) + 4;
    const asc = Math.ceil(tm.actualBoundingBoxAscent || tm.fontBoundingBoxAscent || pxSize * 0.95) + 4;
    const desc = Math.ceil(tm.actualBoundingBoxDescent || tm.fontBoundingBoxDescent || pxSize * 0.35) + 4;

    const cw = Math.min(384, Math.max(8, left + right));
    const chH = Math.min(384, Math.max(8, asc + desc));
    if (this.canvas.width < cw || this.canvas.height < chH) {
      this.canvas.width = Math.max(this.canvas.width, cw);
      this.canvas.height = Math.max(this.canvas.height, chH);
      this.lastFont = '';
    }

    const ctx = this.ctx;
    ctx.clearRect(0, 0, cw, chH);
    this.setFont(familyId, pxSize);
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#ffffff';
    const originX = left;
    const baselineY = asc;
    ctx.fillText(ch, originX, baselineY);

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

  isGlassDirty(instIdx) {
    while (this.cursor < this.slots.length && this.slots[this.cursor].instIdx < instIdx) {
      if (!this.slots[this.cursor].dirty) this.undirtyCount--;
      this.cursor++;
    }
    if (this.cursor < this.slots.length && this.slots[this.cursor].instIdx === instIdx) {
      return this.slots[this.cursor].dirty;
    }
    return true;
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

  markInst(instF32, i) {
    if (this.undirtyCount <= 0) return;
    const fBase = i * 36;
    const bx = instF32[fBase + 0], by = instF32[fBase + 1];
    const bw = instF32[fBase + 2], bh = instF32[fBase + 3];
    const cx = instF32[fBase + 16], cy = instF32[fBase + 17];
    const cw = instF32[fBase + 18], ch = instF32[fBase + 19];
    const x0 = Math.max(bx, cx), y0 = Math.max(by, cy);
    const x1 = Math.min(bx + bw, cx + cw), y1 = Math.min(by + bh, cy + ch);
    if (x1 <= x0 || y1 <= y0) return;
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
    this.sceneUniBuf = device.createBuffer({
      size: 64,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.cellUniBuf = device.createBuffer({
      size: 256 * 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    // Offscreen canvas + 5-mip Dual-Kawase backdrop pyramid
    this.canvasTex = null; this.canvasView = null;
    this.canvasW = 0; this.canvasH = 0;
    this.backdropTex = null; this.backdropView = null;
    this.backdropMipCount = 0;
    this.mipTmp = []; // individual 1-mip textures to avoid simultaneous read+write aliasing
    this.mip2Polish = null; this.mip2PolishView = null;
    this.backdropW = 0; this.backdropH = 0;

    this.glassTracker = new GlassDirtyTracker();
    this.sceneUniformsF32 = new Float32Array(8);
    this.sceneUniformsU32 = new Uint32Array(this.sceneUniformsF32.buffer);
    this.cellUniformsF32 = new Float32Array(16);
    this.cellUniformsU32 = new Uint32Array(this.cellUniformsF32.buffer);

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
    const tex = this.device.createTexture({
      size: [w, h],
      format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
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
    if (!entry || w <= 0 || h <= 0) return;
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
  }

  ensureStorageBuffers(instBytes, extraBytes, cellBytes) {
    const grow = (curBuf, curCap, needed) => {
      const req = Math.max(256, needed);
      if (curBuf && curCap >= req) return [curBuf, curCap];
      let next = curCap > 0 ? curCap : 65536;
      while (next < req) next *= 2;
      if (curBuf) curBuf.destroy();
      const nb = this.device.createBuffer({
        size: next,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      return [nb, next];
    };
    [this.instBuf, this.instCap] = grow(this.instBuf, this.instCap, instBytes);
    [this.extraBuf, this.extraCap] = grow(this.extraBuf, this.extraCap, extraBytes);
    [this.cellBuf, this.cellCap] = grow(this.cellBuf, this.cellCap, cellBytes);
  }

  ensureGlassTargets(pw, ph) {
    if (this.canvasTex && this.canvasW === pw && this.canvasH === ph) return;
    if (this.canvasTex) this.canvasTex.destroy();
    if (this.backdropTex) this.backdropTex.destroy();
    for (const m of this.mipTmp) m.tex.destroy();
    if (this.mip2Polish) this.mip2Polish.destroy();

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
  }

  encodeBackdropPyramid(encoder) {
    const dev = this.device;
    const mips = this.backdropMipCount;
    const dispatch = (pipe, srcView, dstView, w, h) => {
      const bg = dev.createBindGroup({
        layout: this.blurBgl,
        entries: [
          { binding: 0, resource: srcView },
          { binding: 1, resource: dstView },
          { binding: 2, resource: this.linearSampler },
        ],
      });
      const cp = encoder.beginComputePass();
      cp.setPipeline(pipe);
      cp.setBindGroup(0, bg);
      cp.dispatchWorkgroups(Math.ceil(w / 16), Math.ceil(h / 16), 1);
      cp.end();
    };

    // 1. Sharp 1:1 copy canvas -> mip 0
    dispatch(this.reducePipe, this.canvasView, this.mipTmp[0].view, this.mipTmp[0].w, this.mipTmp[0].h);
    // 2. 13-tap Dual-Kawase downsample pyramid (with 9-tap tent polish on mip 2!)
    for (let k = 1; k < mips; k++) {
      dispatch(this.blurHPipe, this.mipTmp[k - 1].view, this.mipTmp[k].view, this.mipTmp[k].w, this.mipTmp[k].h);
      if (k === 2 && this.mip2PolishView) {
        dispatch(this.blurVPipe, this.mipTmp[2].view, this.mip2PolishView, this.mipTmp[2].w, this.mipTmp[2].h);
        dispatch(this.blurVPipe, this.mip2PolishView, this.mipTmp[2].view, this.mipTmp[2].w, this.mipTmp[2].h);
      }
    }
    // 3. Hardware copy mipTmp[0..mips-1] -> single hardware-mipmapped backdropTex
    for (let k = 0; k < mips; k++) {
      encoder.copyTextureToTexture(
        { texture: this.mipTmp[k].tex },
        { texture: this.backdropTex, mipLevel: k },
        [this.mipTmp[k].w, this.mipTmp[k].h, 1],
      );
    }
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

    const memU8 = new Uint8Array(memBuf);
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

    const resolveImgView = (imgId) => {
      if (!imgId || !texMap || imgId >= texMap.length) return fallbackView;
      const h = texMap[imgId];
      return this.textures.get(h)?.view || fallbackView;
    };

    const targetView = useOffscreen ? this.canvasView : swapView;
    const sdfPipe = useOffscreen ? this.sdfPipeCanvas : this.sdfPipeSwap;
    const cellPipe = useOffscreen ? this.cellPipeCanvas : this.cellPipeSwap;

    const bgCache = new Map();
    const getSdfBindGroup = (imgId) => {
      let bg = bgCache.get(imgId);
      if (bg) return bg;
      bg = this.device.createBindGroup({
        layout: this.sdfBgl,
        entries: [
          { binding: 0, resource: { buffer: this.instBuf } },
          { binding: 1, resource: { buffer: this.extraBuf } },
          { binding: 2, resource: glyphView },
          { binding: 3, resource: resolveImgView(imgId) },
          { binding: 4, resource: backdropView },
          { binding: 5, resource: this.linearSampler },
          { binding: 15, resource: { buffer: this.sceneUniBuf, size: 32 } },
        ],
      });
      bgCache.set(imgId, bg);
      return bg;
    };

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

    let blurPasses = 0;
    if (instCount > 0 && instPtr > 0) {
      const instF32 = new Float32Array(memBuf, instPtr, instCount * 36);
      const instU32 = new Uint32Array(memBuf, instPtr, instCount * 36);
      if (useOffscreen) {
        this.glassTracker.prepare(instF32, instU32, instCount);
      }

      let curTexId = -1;
      let i = 0;
      while (i < instCount) {
        const fBase = i * 36;
        const kind = instU32[fBase + 28];
        const flags = instU32[fBase + 29];
        const isGlass = kind === SDF_KIND_GLASS_RECT || (flags & SDF_FLAG_GLASS) !== 0;

        if (isGlass && useOffscreen) {
          if (this.glassTracker.isGlassDirty(i)) {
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
          if (curTexId !== 0) {
            pass.setBindGroup(0, getSdfBindGroup(0));
            curTexId = 0;
          }
          pass.draw(4, 1, 0, i);
          this.glassTracker.markInst(instF32, i);
          i++;
          continue;
        }

        const texId = (kind === SDF_KIND_IMAGE_QUAD || kind === SDF_KIND_TEXTURE_TARGET)
          ? instU32[fBase + 32]
          : 0;
        let j = i + 1;
        while (j < instCount) {
          const jb = j * 36;
          const jk = instU32[jb + 28];
          const jf = instU32[jb + 29];
          if (useOffscreen && (jk === SDF_KIND_GLASS_RECT || (jf & SDF_FLAG_GLASS) !== 0)) break;
          const jt = (jk === SDF_KIND_IMAGE_QUAD || jk === SDF_KIND_TEXTURE_TARGET) ? instU32[jb + 32] : 0;
          if (jt !== texId) break;
          j++;
        }

        if (texId !== curTexId) {
          pass.setBindGroup(0, getSdfBindGroup(texId));
          curTexId = texId;
        }
        pass.draw(4, j - i, 0, i);

        if (useOffscreen) {
          for (let k = i; k < j; k++) this.glassTracker.markInst(instF32, k);
        }
        i = j;
      }
    }

    // Optional GPU CellGrid draws (terminals / hex grids)
    if (gridCount > 0 && gridPtr > 0 && cellCount > 0) {
      const gridF32 = new Float32Array(memBuf, gridPtr, gridCount * 16);
      const gridU32 = new Uint32Array(memBuf, gridPtr, gridCount * 16);
      const neededCellUni = Math.max(256, gridCount * 256);
      if (this.cellUniBuf.size < neededCellUni) {
        this.cellUniBuf.destroy();
        this.cellUniBuf = this.device.createBuffer({
          size: neededCellUni,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
      }
      pass.setPipeline(cellPipe);
      for (let gi = 0; gi < gridCount; gi++) {
        const gb = gi * 16;
        const count = gridU32[gb + 11];
        if (count === 0) continue;
        this.cellUniformsF32[0] = gridF32[gb + 0];
        this.cellUniformsF32[1] = gridF32[gb + 1];
        this.cellUniformsF32[2] = gridF32[gb + 2];
        this.cellUniformsF32[3] = gridF32[gb + 3];
        this.cellUniformsF32[4] = gridF32[gb + 4];
        this.cellUniformsF32[5] = gridF32[gb + 5];
        this.cellUniformsF32[6] = gridF32[gb + 6];
        this.cellUniformsF32[7] = gridF32[gb + 7];
        this.cellUniformsU32[8] = gridU32[gb + 8];
        this.cellUniformsU32[9] = gridU32[gb + 9];
        this.cellUniformsF32[10] = vw;
        this.cellUniformsF32[11] = -vh; // negative viewport_h signals WebGPU Y-up NDC in CELL_VERT_PRISMA!
        this.cellUniformsU32[12] = gridU32[gb + 10];
        const uniOffset = gi * 256;
        this.device.queue.writeBuffer(this.cellUniBuf, uniOffset, this.cellUniformsF32, 0, 16);
        const cellBg = this.device.createBindGroup({
          layout: this.cellBgl,
          entries: [
            { binding: 0, resource: { buffer: this.cellBuf } },
            { binding: 1, resource: glyphView },
            { binding: 2, resource: this.linearSampler },
            { binding: 15, resource: { buffer: this.cellUniBuf, offset: uniOffset, size: 64 } },
          ],
        });
        pass.setBindGroup(0, cellBg);
        pass.draw(4, count, 0, 0);
      }
    }

    pass.end();

    if (useOffscreen) {
      const presentBg = this.device.createBindGroup({
        layout: this.presentBgl,
        entries: [
          { binding: 0, resource: this.canvasView },
          { binding: 1, resource: this.nearestSampler },
        ],
      });
      const ppass = encoder.beginRenderPass({
        colorAttachments: [{ view: swapView, loadOp: 'clear', storeOp: 'store', clearValue }],
      });
      ppass.setPipeline(this.presentPipe);
      ppass.setBindGroup(0, presentBg);
      ppass.draw(3, 1, 0, 0);
      ppass.end();
    }

    this.device.queue.submit([encoder.finish()]);
    return blurPasses;
  }
}

/**
 * Mounts any Stilrent WebAssembly app (`--target wasm32`) onto an HTMLCanvasElement.
 *
 * @param {HTMLCanvasElement} canvas
 * @param {string | URL} wasmUrl
 * @param {{ assetBaseUrl?: string, onStatus?: (msg: string) => void, onError?: (err: Error) => void }} [options]
 */
export async function mountStilrentApp(canvas, wasmUrl, options = {}) {
  const assetBaseUrl = (options.assetBaseUrl ?? 'assets/').replace(/\/?$/, '/');
  const onStatus = options.onStatus || (() => {});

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
  device.lost.then((info) => {
    console.error('[Stilrent WebGPU] Device lost:', info.message);
  });

  // Initial canvas HiDPI sizing
  const getLogicalSize = () => {
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width || window.innerWidth));
    const h = Math.max(1, Math.round(rect.height || window.innerHeight));
    const dpr = Math.max(1, Math.min(4, window.devicePixelRatio || 1));
    return { w, h, dpr };
  };
  const syncCanvasBacking = () => {
    const { w, h, dpr } = getLogicalSize();
    const pw = Math.max(1, Math.round(w * dpr));
    const ph = Math.max(1, Math.round(h * dpr));
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    return { w, h, dpr };
  };
  syncCanvasBacking();

  const gpu = new StilrentWebGpuRenderer(canvas, device, swapFormat);
  const fonts = new WebFontEngine();
  const decoder = new TextDecoder('utf-8');
  const encoder = new TextEncoder();

  // Hidden native <textarea> IME + mobile keyboard + clipboard bridge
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

  // Accessibility & native focus setup on canvas
  if (!canvas.hasAttribute('tabindex')) canvas.setAttribute('tabindex', '0');
  if (!canvas.hasAttribute('role')) canvas.setAttribute('role', 'application');
  canvas.style.outline = 'none';
  canvas.style.cursor = 'default';
  canvas.style.touchAction = 'none';
  canvas.style.userSelect = 'none';
  canvas.style.webkitUserSelect = 'none';

  const darkMq = window.matchMedia('(prefers-color-scheme: dark)');
  const motionMq = window.matchMedia('(prefers-reduced-motion: reduce)');

  let instance = null;
  let rafId = 0;
  let destroyed = false;
  let isTextFocused = false;
  let isComposing = false;
  let activePointerId = -1;
  let syncedClipboard = '';
  const imageStates = new Map(); // path -> { status: 0|1|-1, handle, w, h }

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
      if (destroyed || !instance) return;
      const keepGoing = instance.exports.stilrent_web_tick(ts);
      if (keepGoing) scheduleFrame();
    });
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
      const { w, h, dpr } = syncCanvasBacking();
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
      fetch(url)
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
          return res.blob();
        })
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
          if (instance) {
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
        imeInput.style.left = `${Math.round(rect.left + x)}px`;
        imeInput.style.top = `${Math.round(rect.top + y)}px`;
        imeInput.style.width = `${Math.max(2, Math.round(w))}px`;
        imeInput.style.height = `${Math.max(16, Math.round(h))}px`;
        imeInput.value = '';
        if (document.activeElement !== imeInput) {
          imeInput.focus({ preventScroll: true });
        }
      } else {
        imeInput.style.left = '-9999px';
        imeInput.value = '';
        if (document.activeElement === imeInput) {
          canvas.focus({ preventScroll: true });
        }
      }
    },
    web_clipboard_write: (ptr, len) => {
      const text = readUtf8(ptr, len);
      syncedClipboard = text;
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
        const val = localStorage.getItem('stilrent:' + readUtf8(kPtr, kLen));
        if (val === null) return -1;
        const bytes = encoder.encode(val);
        const n = Math.min(bytes.length, cap);
        new Uint8Array(getMem(), outPtr, n).set(bytes.subarray(0, n));
        return n;
      } catch (_) {
        return -1;
      }
    },
    web_storage_set: (kPtr, kLen, vPtr, vLen) => {
      try {
        localStorage.setItem('stilrent:' + readUtf8(kPtr, kLen), readUtf8(vPtr, vLen));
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

  const toCanvasLocal = (e) => {
    const rect = canvas.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  };

  // Multi-click tracker (pointerdown doesn't always carry e.detail on touch/all browsers)
  let lastDownTs = 0;
  let lastDownX = 0;
  let lastDownY = 0;
  let lastDownBtn = -1;
  let clickCount = 1;

  listen(canvas, 'pointerdown', (e) => {
    if (e.button === 2) e.preventDefault();
    const [x, y] = toCanvasLocal(e);
    const now = performance.now();
    if (e.button === lastDownBtn && now - lastDownTs < 420 && Math.hypot(x - lastDownX, y - lastDownY) < 6) {
      clickCount = Math.min(3, clickCount + 1);
    } else {
      clickCount = 1;
    }
    lastDownTs = now; lastDownX = x; lastDownY = y; lastDownBtn = e.button;

    if (e.button === 0) {
      try {
        canvas.setPointerCapture(e.pointerId);
        activePointerId = e.pointerId;
        document.documentElement.style.cursor = canvas.style.cursor || 'default';
      } catch (_) {}
    }
    if (!isTextFocused) {
      canvas.focus({ preventScroll: true });
    }
    instance.exports.stilrent_web_mouse_down(x, y, e.button, clickCount, eventModifiers(e));
    // Tick synchronously on pointerdown for ultra-low-latency response & immediate IME focus!
    const keep = instance.exports.stilrent_web_tick(performance.now());
    if (keep) scheduleFrame();
  });

  listen(canvas, 'pointermove', (e) => {
    const mods = eventModifiers(e);
    const [x, y] = toCanvasLocal(e);
    instance.exports.stilrent_web_mouse_move(x, y, mods);
    scheduleFrame();
  });

  const handlePointerEnd = (e) => {
    if (activePointerId === e.pointerId) {
      try { canvas.releasePointerCapture(e.pointerId); } catch (_) {}
      activePointerId = -1;
      document.documentElement.style.cursor = '';
    }
    const [x, y] = toCanvasLocal(e);
    instance.exports.stilrent_web_mouse_up(x, y, e.button, eventModifiers(e));
    const keep = instance.exports.stilrent_web_tick(performance.now());
    if (keep) scheduleFrame();
  };
  listen(canvas, 'pointerup', handlePointerEnd);
  listen(canvas, 'pointercancel', handlePointerEnd);

  listen(canvas, 'pointerleave', () => {
    if (activePointerId === -1) {
      instance.exports.stilrent_web_mouse_leave();
      scheduleFrame();
    }
  });

  // Prevent browser right-click context menu so Stilrent's native context_menu_pro owns right-click
  listen(canvas, 'contextmenu', (e) => {
    e.preventDefault();
  });

  // Native smooth trackpad scroll, mouse wheel & pinch-to-zoom
  listen(canvas, 'wheel', (e) => {
    e.preventDefault();
    const [x, y] = toCanvasLocal(e);
    const mods = eventModifiers(e);
    if (e.ctrlKey && e.deltaMode === 0) {
      // Browser trackpad pinch-to-zoom gesture
      instance.exports.stilrent_web_magnify(x, y, -e.deltaY * 0.01, mods);
      scheduleFrame();
      return;
    }
    let dx = e.deltaX;
    let dy = e.deltaY;
    let precise = 0;
    if (e.deltaMode === 1) {
      // DOM_DELTA_LINE (discrete mouse wheel)
      dx *= 20.0;
      dy *= 20.0;
      precise = 0;
    } else if (e.deltaMode === 2) {
      // DOM_DELTA_PAGE
      const { h } = getLogicalSize();
      dx *= h * 0.85;
      dy *= h * 0.85;
      precise = 0;
    } else {
      // DOM_DELTA_PIXEL: trackpad sends fractional or smooth pixel deltas; mouse wheel sends ~100/120px ticks
      const isTrackpad = !Number.isInteger(dx) || !Number.isInteger(dy) ||
        Math.abs(dy) < 48 || (dx !== 0 && Math.abs(dx) < 48);
      precise = isTrackpad ? 1 : 0;
    }
    instance.exports.stilrent_web_wheel(x, y, dx, dy, precise, 2, mods);
    scheduleFrame();
  }, { passive: false });

  // Keyboard routing (shared between canvas and hidden IME textarea)
  const mac = isMacBrowser();
  const isBrowserReservedShortcut = (e) => {
    const primary = mac ? e.metaKey : e.ctrlKey;
    if (!primary) return false;
    const k = (e.key || '').toLowerCase();
    // Preserve native browser tab/reload/address-bar/DevTools shortcuts
    if (k === 'r' || k === 'w' || k === 't' || k === 'l' || k === 'n' || k === 'q') return true;
    if ((mac && e.altKey && k === 'i') || (!mac && e.shiftKey && k === 'i')) return true;
    return false;
  };

  const handleKeyDown = (e) => {
    if (isComposing || e.isComposing || e.keyCode === 229) return;
    if (isBrowserReservedShortcut(e)) return;

    const vk = eventToMacVk(e);
    let mods = eventModifiers(e);
    // On Windows/Linux browsers, normalize Ctrl+<cmd-shortcut> cleanly while preserving Ctrl on macOS
    const primary = mac ? e.metaKey : e.ctrlKey;
    if (!mac && e.ctrlKey && ['k', 'a', 'c', 'v', 'x', 'z', 'y', 'f', 's', 'p'].includes((e.key || '').toLowerCase())) {
      mods |= 8; // MOD_CMD for cross-platform Stilrent shortcuts
    }

    // Intercept Tab, Escape, F12, Shift+F10, Cmd+K, Arrow navigation, Backspace outside IME
    const k = (e.key || '').toLowerCase();
    const shouldPrevent =
      e.key === 'Tab' || e.key === 'Escape' || e.key === 'F12' ||
      (e.key === 'F10' && e.shiftKey) ||
      (primary && (k === 'k' || k === 'p' || k === 'f' || k === 's' || k === 'z')) ||
      (!isTextFocused && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', ' ', 'Home', 'End', 'PageUp', 'PageDown', 'Backspace'].includes(e.key));
    if (shouldPrevent) e.preventDefault();

    // If a text input is focused, let native copy/paste/cut events handle clipboard and input events handle text!
    const printable = e.key && e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey;
    if (isTextFocused && primary && (k === 'v' || k === 'c' || k === 'x')) {
      // Allow browser copy/paste/cut event to fire on imeInput, AND also notify Stilrent for Cmd+C/X
      if (k !== 'v') {
        instance.exports.stilrent_web_key_down(vk, mods, e.repeat ? 1 : 0, 0, 0);
        scheduleFrame();
      }
      return;
    }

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
    const vk = eventToMacVk(e);
    instance.exports.stilrent_web_key_up(vk, eventModifiers(e));
    scheduleFrame();
  };

  listen(canvas, 'keydown', handleKeyDown);
  listen(canvas, 'keyup', handleKeyUp);
  listen(imeInput, 'keydown', handleKeyDown);
  listen(imeInput, 'keyup', handleKeyUp);

  // Native IME composition + text input + clipboard paste/copy on hidden <textarea>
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
    const data = e.data || imeInput.value || '';
    imeInput.value = '';
    if (data.length > 0) {
      const tb = writeUtf8Scratch(data);
      instance.exports.stilrent_web_ime_commit(tb.ptr, tb.len);
      freeScratch(tb.ptr);
      scheduleFrame();
    }
  });
  listen(imeInput, 'input', () => {
    if (isComposing) return;
    const val = imeInput.value;
    imeInput.value = '';
    if (val.length > 0) {
      const tb = writeUtf8Scratch(val);
      instance.exports.stilrent_web_text_input(tb.ptr, tb.len);
      freeScratch(tb.ptr);
      scheduleFrame();
    }
  });
  listen(imeInput, 'paste', (e) => {
    e.preventDefault();
    const text = e.clipboardData?.getData('text/plain') || '';
    syncedClipboard = text;
    if (text.length > 0) {
      const tb = writeUtf8Scratch(text);
      instance.exports.stilrent_web_text_input(tb.ptr, tb.len);
      freeScratch(tb.ptr);
      scheduleFrame();
    }
  });
  listen(window, 'paste', (e) => {
    if (document.activeElement === imeInput) return;
    const text = e.clipboardData?.getData('text/plain') || '';
    syncedClipboard = text;
    if (text.length > 0) {
      const tb = writeUtf8Scratch(text);
      instance.exports.stilrent_web_text_input(tb.ptr, tb.len);
      freeScratch(tb.ptr);
      scheduleFrame();
    }
  });

  // Live HiDPI ResizeObserver + DPR watcher (zero-flicker synchronous redraw!)
  const handleResize = () => {
    if (destroyed || !instance) return;
    const { w, h, dpr } = syncCanvasBacking();
    instance.exports.stilrent_web_resize(w, h, dpr);
    const keep = instance.exports.stilrent_web_tick(performance.now());
    if (keep) scheduleFrame();
  };
  const ro = new ResizeObserver(handleResize);
  ro.observe(canvas);
  cleanups.push(() => ro.disconnect());
  listen(window, 'resize', handleResize);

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

  // Focus/blur & tab visibility (0% background CPU!)
  listen(window, 'focus', () => { instance.exports.stilrent_web_focus(1); scheduleFrame(); });
  listen(window, 'blur', () => { instance.exports.stilrent_web_focus(0); scheduleFrame(); });
  listen(document, 'visibilitychange', () => {
    if (!document.hidden) scheduleFrame();
  });

  // Focus canvas cleanly on mount
  canvas.focus({ preventScroll: true });

  // Return clean library controller handle
  return {
    getStats() {
      const ptr = instance.exports.stilrent_web_alloc(64);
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
        viewport: getLogicalSize(),
        shaderCount: gpu.shaderModules.filter(Boolean).length,
        shaderErrors: [...gpu.shaderErrors],
      };
    },
    getCompiledWgsl(slot) {
      return gpu.shaderSources[slot] || '';
    },
    destroy() {
      destroyed = true;
      document.documentElement.style.cursor = '';
      if (rafId) cancelAnimationFrame(rafId);
      for (const fn of cleanups) fn();
      imeInput.remove();
      a11yLive.remove();
    },
  };
}
