/**
 * engine.ts — the Hermes wing: partially dissolved, optionally flapping, shedding particles on a
 * seamless loop. Pure TypeScript, no DOM, no dependencies, deterministic (seeded; no Math.random).
 *
 *   const engine = createWingBreeze(sourceImage, settings)   // sourceImage: { width, height, data: RGBA bytes }
 *   const frame = engine.render(tSeconds)                    // Uint32Array, width*height, RGBA little-endian
 *   ctx.putImageData(new ImageData(new Uint8ClampedArray(frame.buffer), w, h), 0, 0)
 *
 * The same settings + the same source image always produce the same pixels, and render(0) equals
 * render(loop.durationSec) exactly.
 */

/* ------------------------------------------------------------------ types */

export interface RGBAImage {
  width: number
  height: number
  data: Uint8ClampedArray | Uint8Array
}
/** 0..255 per pixel, stretched over the wing's bounding box (any resolution). */
export interface MaskImage {
  width: number
  height: number
  data: Uint8Array
}
/** JSON-friendly mask: run-length "value x count" pairs, row-major (what presets store). */
export interface MaskRLE {
  width: number
  height: number
  rle: string
}

export interface WingBreezeSettings {
  /** Output size in device pixels. */
  width: number
  height: number
  /** Background colour "#rrggbb", or null for a transparent background (particles then fade by alpha). */
  background: string | null
  /** Dot colour: "#rrggbb" (or any CSS colour `parseColorRGB` reads). */
  ink: string
  wing: {
    /** Wing width as % of the output width (redither source only). */
    widthPct: number
    /** Size of one dither dot in device pixels (integer >= 1). */
    dotSize: number
    /** Offset of the wing centre, % of output width / height. */
    offsetXPct: number
    offsetYPct: number
    /** "redither": dither the source picture at any size. "bitmap": use the source's alpha>127 pixels as the dots, 1:1. */
    source: 'redither' | 'bitmap'
    /** Levels applied before dithering (redither only). */
    gain: number
    floor: number
    gamma: number
  }
  flap: {
    enabled: boolean
    /** Whole flaps per loop (keeps the loop seamless). */
    flapsPerLoop: number
    amplitudeDeg: number
    /** Resting angle of the wing (+ = up). */
    dihedralDeg: number
    /** 0..0.8: how much quicker the downstroke is than the upstroke. */
    downstrokeSnap: number
    /** Extra bend of the outer wing at the wrist, and how far it lags behind the shoulder. */
    outerBendDeg: number
    outerLagDeg: number
    /** Wrist position along the span, % from shoulder to tip. */
    wristAtPct: number
    /** Feather twist about the span on each stroke. */
    twistDeg: number
    /** Tilts the flap axis: 0 = tip moves up/down on screen, ±90 = toward/away from the viewer. */
    viewTiltDeg: number
    /** Perspective camera distance in wing widths (smaller = stronger perspective). */
    cameraDistance: number
    /** 0 = flat, 1 = full lambert lighting change as the surface turns. */
    lighting: number
    /** Shoulder (hinge) position, % of the wing box. */
    shoulderXPct: number
    shoulderYPct: number
  }
  dissolve: {
    /** Share of the wing (or of each painted region) that is dissolved, 0..100. */
    strengthPct: number
    /** Noise mixed into the dissolve front, 0..100. */
    raggedPct: number
    /** 0 = salt-and-pepper edge, 100 = clumpy edge. */
    clumpsPct: number
    /** Size of the clumps (relative units). */
    clumpSize: number
    /** Direction the dissolve eats in from: 0 = from the tip toward the shoulder. */
    fromAngleDeg: number
    /** "whole": the whole wing can dissolve. "mask": only where `mask` > 0, scaled by the mask value. */
    regions: 'whole' | 'mask'
    /** A MaskImage, or a MaskRLE from a preset file (decoded automatically). */
    mask: MaskImage | MaskRLE | null
  }
  particles: {
    /** Share of dissolved dots that become particles, 0..100 (the rest just vanish). */
    amountPct: number
    /** Horizontal wind, % of output width per second, and its build-up (% / s²). */
    windSpeed: number
    gust: number
    /** Upward drift and random vertical spread, % of output height per second. */
    lift: number
    spread: number
    /** Travelling wave shared by neighbouring particles. Height % of output height, length % of width. */
    waveHeight: number
    waveLength: number
    /** Whole wave cycles per loop (0 = the wave stands still). */
    wavesPerLoop: number
    /** Per-particle flutter, in dots. */
    flutter: number
    /** Life of continuously shed particles (s) and its random variation (%). */
    lifeSec: number
    lifeVariationPct: number
    /** A particle is fully faded by this % of the distance to the frame edge it is heading for. */
    goneByPctToEdge: number
    /** Fade-in, % of a particle's life. */
    fadeInPct: number
    /** "smooth" alpha fade, or "dither": 1-bit, particles drop out one by one. */
    fade: 'smooth' | 'dither'
  }
  emission: {
    /** "downstroke": particles burst off on the downstroke. "continuous": a steady stream. */
    mode: 'downstroke' | 'continuous'
    burstEveryNFlaps: number
    /** Where the burst peaks in the downstroke (0 = top of stroke, 100 = bottom) and how long it lasts (% of the downstroke). */
    burstAtPct: number
    burstLengthPct: number
    /** Share of loose dots released in each burst (a different random set each time). */
    shedPerBurstPct: number
    burstLifeSec: number
    /** Share of particles that keep shedding continuously between bursts. */
    tricklePct: number
    /** Particles inherit the wing's speed at release (× this), bled off over flingDragSec. */
    fling: number
    flingDragSec: number
  }
  loop: {
    durationSec: number
    seed: number
  }
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends MaskImage | MaskRLE | null ? T[K] : T[K] extends object | null ? DeepPartial<T[K]> : T[K]
}

export const DEFAULTS: WingBreezeSettings = {
  width: 1920,
  height: 1080,
  background: '#022d3a',
  ink: '#6e9cb2',
  wing: { widthPct: 34, dotSize: 2, offsetXPct: -8, offsetYPct: 0, source: 'redither', gain: 1.15, floor: 0.04, gamma: 1 },
  flap: {
    enabled: true, flapsPerLoop: 2, amplitudeDeg: 16, dihedralDeg: 3, downstrokeSnap: 0.3, outerBendDeg: 14, outerLagDeg: 45,
    wristAtPct: 42, twistDeg: 10, viewTiltDeg: 35, cameraDistance: 4, lighting: 1, shoulderXPct: 3, shoulderYPct: 62,
  },
  dissolve: { strengthPct: 45, raggedPct: 45, clumpsPct: 35, clumpSize: 6, fromAngleDeg: 0, regions: 'whole', mask: null },
  particles: {
    amountPct: 75, windSpeed: 4.5, gust: 2, lift: 1.4, spread: 1.1, waveHeight: 1.6, waveLength: 32, wavesPerLoop: 1, flutter: 1,
    lifeSec: 2.2, lifeVariationPct: 50, goneByPctToEdge: 55, fadeInPct: 12, fade: 'smooth',
  },
  emission: {
    mode: 'downstroke', burstEveryNFlaps: 1, burstAtPct: 45, burstLengthPct: 35, shedPerBurstPct: 55, burstLifeSec: 1.2,
    tricklePct: 6, fling: 0.6, flingDragSec: 0.3,
  },
  loop: { durationSec: 4, seed: 7 },
}

export function decodeMaskRLE(m: MaskRLE): MaskImage {
  const data = new Uint8Array(m.width * m.height)
  let p = 0
  for (const tok of m.rle.split(',')) {
    const [v, c] = tok.split('x').map(Number)
    data.fill(v, p, p + c)
    p += c
  }
  return { width: m.width, height: m.height, data }
}

/** A group's defaults with the partial's own values laid over them (undefined keys leave the default). */
function mergeGroup<T extends object>(base: T, partial: DeepPartial<T> | undefined): T {
  const merged = { ...base } as Record<string, unknown>
  if (partial) {
    for (const [key, value] of Object.entries(partial)) {
      if (value !== undefined) {merged[key] = value}
    }
  }
  return merged as T
}

/** Deep-merge partial settings over a base (DEFAULTS by default). Masks are taken by reference. */
export function withDefaults(partial: DeepPartial<WingBreezeSettings> = {}, base: WingBreezeSettings = DEFAULTS): WingBreezeSettings {
  const merged: WingBreezeSettings = {
    width: partial.width ?? base.width,
    height: partial.height ?? base.height,
    background: partial.background !== undefined ? partial.background : base.background,
    ink: partial.ink ?? base.ink,
    wing: mergeGroup(base.wing, partial.wing),
    flap: mergeGroup(base.flap, partial.flap),
    dissolve: mergeGroup(base.dissolve, partial.dissolve),
    particles: mergeGroup(base.particles, partial.particles),
    emission: mergeGroup(base.emission, partial.emission),
    loop: mergeGroup(base.loop, partial.loop),
  }
  const mask = merged.dissolve.mask
  merged.dissolve = { ...merged.dissolve, mask: !mask ? null : 'rle' in mask ? decodeMaskRLE(mask) : mask }
  return merged
}

export interface WingBreezeInfo {
  cellsW: number
  cellsH: number
  dots: number
  eligible: number
  dissolved: number
  particles: number
  /** Wing box on the output, device px, rest pose. */
  box: { x: number; y: number; w: number; h: number }
}

export interface WingBreeze {
  readonly settings: WingBreezeSettings
  /** Seconds in one seamless loop. */
  readonly duration: number
  /** Change any settings; only the work that depends on them is redone. */
  update(partial: DeepPartial<WingBreezeSettings>): void
  /** Swap the source picture. */
  setSource(image: RGBAImage): void
  /** Call after changing the pixels of the current mask in place. */
  invalidateMask(): void
  /** Draw time t (seconds, wraps at duration) into `out` (or an internal buffer) and return it. */
  render(t: number, out?: Uint32Array, opts?: { restPose?: boolean }): Uint32Array
  info(): WingBreezeInfo
  /** Rest-pose dots in cell coordinates (for overlays / tools). */
  dots(): { n: number; gx: Int16Array; gy: Int16Array; cellsW: number; cellsH: number }
}

/* ------------------------------------------------------------------ helpers */

export function hash(a: number, b: number, c: number, d: number): number {
  let h = (a * 374761393 + b * 668265263 + c * 2147483647 + d * 1274126177) | 0
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  h ^= h >>> 16
  return (h >>> 0) / 4294967296
}

function vnoise(x: number, y: number, seed: number): number {
  const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi, u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf)
  const a = hash(xi, yi, seed, 91), b = hash(xi + 1, yi, seed, 91), c = hash(xi, yi + 1, seed, 91), d = hash(xi + 1, yi + 1, seed, 91)
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v
}

const sstep = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x))

const HEX6 = /^#?([\da-f]{6})$/i
const HEX3 = /^#?([\da-f]{3})$/i
const RGB_FN = /^rgba?\((.*)\)$/i
const SRGB_FN = /^color\(\s*srgb\s+(.*)\)$/i
const NUMBER = /-?\d*\.?\d+(?:e[-+]?\d+)?/gi

/** The first three numbers in a colour function's arguments (alpha, if any, is dropped). */
function channels(inner: string): number[] {
  return (inner.match(NUMBER) ?? []).map(Number).slice(0, 3)
}

/** An 8-bit channel: round, then clamp (never NaN, so an unparseable colour cannot paint black-noise). */
function toByte(n: number): number {
  if (!Number.isFinite(n)) {return 0}
  return Math.max(0, Math.min(255, Math.round(n)))
}

/**
 * A CSS colour from the design tokens (or anywhere else) -> 8-bit RGB.
 *
 * `getComputedStyle` hands back whatever the token resolved to — `rgb(0, 0, 242)`,
 * `color(srgb 0 0 0.949)`, `#8585ff` — never a bare hex string. Upstream's
 * `parseInt(c.replace('#', ''), 16)` read every one of those as `NaN` (i.e. black); this reads them
 * all, and falls back to black (never NaN) for a form it does not know (a named colour,
 * `color-mix(...)` left unresolved).
 */
export function parseColorRGB(c: string): [number, number, number] {
  const value = c.trim()
  const hex = HEX6.exec(value)
  if (hex) {
    const n = parseInt(hex[1], 16)
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
  }
  const short = HEX3.exec(value)
  if (short) {
    const [r, g, b] = short[1]
    return [parseInt(r + r, 16), parseInt(g + g, 16), parseInt(b + b, 16)]
  }
  const rgb = RGB_FN.exec(value)
  if (rgb) {
    const [r = 0, g = 0, b = 0] = channels(rgb[1])
    return [toByte(r), toByte(g), toByte(b)]
  }
  const srgb = SRGB_FN.exec(value)
  if (srgb) {
    const [r = 0, g = 0, b = 0] = channels(srgb[1])
    return [toByte(r * 255), toByte(g * 255), toByte(b * 255)]
  }
  return [0, 0, 0]
}

const pack = (r: number, g: number, b: number, a = 255) => ((a << 24) | (b << 16) | (g << 8) | r) >>> 0

function bayer(n: number): Float32Array {
  let m = [[0]]
  while (m.length < n) {
    const s = m.length, o: number[][] = []
    for (let y = 0; y < s * 2; y++) {
      o.push([])
      for (let x = 0; x < s * 2; x++) {o[y].push(m[y % s][x % s] * 4 + [[0, 2], [3, 1]][(y / s) | 0][(x / s) | 0])}
    }
    m = o
  }
  const t = new Float32Array(n * n)
  for (let y = 0; y < n; y++) {for (let x = 0; x < n; x++) {t[y * n + x] = (m[y][x] + 0.5) / (n * n)}}
  return t
}

const B16 = bayer(16)

/** Exact area-average (box filter) resample of a single-channel float image. */
function resampleArea(src: Float32Array, sw: number, sh: number, dw: number, dh: number): Float32Array {
  const pass = (s: Float32Array, len: number, lines: number, dlen: number, stride: number, lineStride: number, dStride: number, dLineStride: number, out: Float32Array) => {
    const k = len / dlen
    for (let o = 0; o < dlen; o++) {
      const a = o * k, b = (o + 1) * k, i0 = Math.floor(a), i1 = Math.min(len, Math.ceil(b))
      for (let L = 0; L < lines; L++) {
        let acc = 0
        for (let i = i0; i < i1; i++) {acc += s[L * lineStride + i * stride] * (Math.min(b, i + 1) - Math.max(a, i))}
        out[L * dLineStride + o * dStride] = acc / k
      }
    }
  }
  const tmp = new Float32Array(dw * sh)
  pass(src, sw, sh, dw, 1, sw, 1, dw, tmp)                 // horizontal
  const out = new Float32Array(dw * dh)
  pass(tmp, sh, dw, dh, dw, 1, dw, 1, out)                 // vertical
  return out
}

/* ------------------------------------------------------------------ rig math */

type M3 = Float64Array

function rotInto(ax: number, ay: number, az: number, th: number, out: M3): M3 {
  const c = Math.cos(th), s = Math.sin(th), t = 1 - c
  out[0] = t * ax * ax + c; out[1] = t * ax * ay - s * az; out[2] = t * ax * az + s * ay
  out[3] = t * ax * ay + s * az; out[4] = t * ay * ay + c; out[5] = t * ay * az - s * ax
  out[6] = t * ax * az - s * ay; out[7] = t * ay * az + s * ax; out[8] = t * az * az + c
  return out
}

function mulInto(A: M3, B: M3, out: M3): M3 {
  out[0] = A[0] * B[0] + A[1] * B[3] + A[2] * B[6]
  out[1] = A[0] * B[1] + A[1] * B[4] + A[2] * B[7]
  out[2] = A[0] * B[2] + A[1] * B[5] + A[2] * B[8]
  out[3] = A[3] * B[0] + A[4] * B[3] + A[5] * B[6]
  out[4] = A[3] * B[1] + A[4] * B[4] + A[5] * B[7]
  out[5] = A[3] * B[2] + A[4] * B[5] + A[5] * B[8]
  out[6] = A[6] * B[0] + A[7] * B[3] + A[8] * B[6]
  out[7] = A[6] * B[1] + A[7] * B[4] + A[8] * B[7]
  out[8] = A[6] * B[2] + A[7] * B[5] + A[8] * B[8]
  return out
}

const LIGHT = (() => { const l = [-0.45, -0.55, -1], n = Math.hypot(l[0], l[1], l[2]); return l.map(v => v / n) })()
const LIGHT0 = LIGHT[0]
const LIGHT1 = LIGHT[1]
const LIGHT2 = LIGHT[2]
const LAM0_DENOM = 0.3 + 0.85 * -LIGHT2

interface Rig { R1: M3; R2: M3; R12: M3; P: Float64Array; J: Float64Array; tw: number; e: number }

function createRig(): Rig {
  return {
    R1: new Float64Array(9),
    R2: new Float64Array(9),
    R12: new Float64Array(9),
    P: new Float64Array(3),
    J: new Float64Array(3),
    tw: 0,
    e: 0,
  }
}

/* ------------------------------------------------------------------ engine state */

interface Prep {
  lum: Float32Array
  bw: number
  bh: number
  alpha: Uint8Array
  iw: number
  ih: number
}

/** Interleaved per-column affine deform coefficients `[X0, dX, Y0, dY, Z0, dZ, shade, _]` (8 f64 = 64B cache line). */
const COL_STRIDE = 8
/** Subpixel dilation halo around non-zero `effLev2` cells so edge `accWeight` stays bit-exact. */
const ACTIVE_HALO = 6

/** Cached scalar snapshot for `ensure` without per-frame `JSON.stringify` allocations. */
interface CachedSourceParams {
  valid: boolean
  source: 'redither' | 'bitmap'
  widthPct: number
  dotSize: number
  width: number
  gain: number
  floor: number
  gamma: number
}

interface CachedKeyParams {
  valid: boolean
  strengthPct: number
  raggedPct: number
  clumpsPct: number
  clumpSize: number
  fromAngleDeg: number
  regions: 'whole' | 'mask'
  amountPct: number
  windSpeed: number
  gust: number
  lift: number
  spread: number
  flutter: number
  lifeSec: number
  lifeVariationPct: number
  burstAtPct: number
  burstLengthPct: number
  burstLifeSec: number
  tricklePct: number
  downstrokeSnap: number
  durationSec: number
  seed: number
}

interface CachedBurstParams {
  valid: boolean
  flapsPerLoop: number
  burstEveryNFlaps: number
  shedPerBurstPct: number
  seed: number
}

/** Everything one engine instance owns. Held in a mutable record so the passes below stay small. */
interface WingState {
  S: WingBreezeSettings
  src: RGBAImage
  // source prep (per source image)
  pre: Prep | null
  // dots (per source + size)
  cw: number
  ch: number
  n: number
  gx: Int16Array
  gy: Int16Array
  tipIndex: number
  rootIndex: number
  lev2: Float32Array
  /** `lev2` masked by `gone` so `renderFlapWing` skips per-subcell `gone` lookups. */
  effLev2: Float32Array
  /** Compact `[x0, x1)` subpixel runs per row covering all non-zero `effLev2` plus `ACTIVE_HALO`. */
  rowRunStarts: Int32Array
  rowRuns: Int32Array
  /** True when the current frame's Jacobian guarantees subpixels outside `ACTIVE_HALO` cannot overlap non-zero splats. */
  haloSafe: boolean
  // keys / particles (per dissolve + particle settings)
  gone: Uint8Array
  states: Uint8Array
  particleIndices: Int32Array
  particleCount: number
  /** Per-dot bitmask of burst slots `k = bit * N` that shed (valid when `Math.ceil(F / N) <= 32`). */
  burstMask: Uint32Array
  burstMaskUsable: boolean
  cycles: Float32Array
  lives: Float32Array
  phases: Float32Array
  windX: Float32Array
  windAccel: Float32Array
  driftY: Float32Array
  waveFreq: Float32Array
  wavePhase: Float32Array
  flutter: Float32Array
  thresholds: Float32Array
  burstLives: Float32Array
  trickle: Uint8Array
  burstOffsets: Float32Array
  counts: { eligible: number; dissolved: number; particles: number }
  /** Interleaved `[accValue, accWeight]` pairs per cell so bilinear splats share cache lines. */
  acc: Float32Array
  colData: Float64Array
  rigMain: Rig
  rigTmp: Rig
  scratch: Float64Array
  frame: Uint32Array
  srcCache: CachedSourceParams
  keyCache: CachedKeyParams
  burstCache: CachedBurstParams
  cachedInkStr: string
  cachedBgStr: string | null | undefined
  cachedInk: number
  cachedBg: number
  cachedRamp: Uint32Array
  maskDirty: boolean
}

/* ------------------------------------------------------------------ passes */

function prepSource(ws: WingState): Prep {
  const { width: iw, height: ih, data } = ws.src
  if (ws.S.wing.source === 'bitmap') {
    const alpha = new Uint8Array(iw * ih)
    for (let p = 0; p < iw * ih; p++) {alpha[p] = data[p * 4 + 3] > 127 ? 1 : 0}
    return (ws.pre = { lum: new Float32Array(0), bw: iw, bh: ih, alpha, iw, ih })
  }
  let x0 = iw, y0 = ih, x1 = -1, y1 = -1
  for (let y = 0; y < ih; y++) {for (let x = 0; x < iw; x++) {if (data[(y * iw + x) * 4 + 3] > 8) { if (x < x0) {x0 = x;} if (x > x1) {x1 = x;} if (y < y0) {y0 = y;} if (y > y1) {y1 = y} }}}
  if (x1 < 0) { x0 = 0; y0 = 0; x1 = iw - 1; y1 = ih - 1 }
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1, lum = new Float32Array(bw * bh)
  for (let y = 0; y < bh; y++) {for (let x = 0; x < bw; x++) {
    const p = ((y + y0) * iw + x + x0) * 4
    lum[y * bw + x] = (data[p + 3] / 255) * (data[p] + data[p + 1] + data[p + 2]) / 765   // premultiplied luminance
  }}
  return (ws.pre = { lum, bw, bh, alpha: new Uint8Array(0), iw, ih })
}

function buildDots(ws: WingState): void {
  const pre = ws.pre ?? prepSource(ws)
  const level = (a: number) => Math.max(0, (Math.pow(Math.min(1.5, a * ws.S.wing.gain), ws.S.wing.gamma) - ws.S.wing.floor) / (1 - ws.S.wing.floor))
  let on: Uint8Array
  if (ws.S.wing.source === 'bitmap') {
    ws.cw = pre.iw; ws.ch = pre.ih; on = pre.alpha
    ws.lev2 = new Float32Array(ws.cw * ws.ch * 4)
    for (let y = 0; y < ws.ch * 2; y++) {for (let x = 0; x < ws.cw * 2; x++) {ws.lev2[y * ws.cw * 2 + x] = on[(y >> 1) * ws.cw + (x >> 1)] * 0.62}}
  } else {
    const dot = Math.max(1, Math.round(ws.S.wing.dotSize))
    ws.cw = Math.max(16, Math.round((ws.S.wing.widthPct / 100) * ws.S.width / dot))
    ws.ch = Math.max(8, Math.round(ws.cw * pre.bh / pre.bw))
    const l2 = resampleArea(pre.lum, pre.bw, pre.bh, ws.cw * 2, ws.ch * 2)
    ws.lev2 = new Float32Array(l2.length)
    for (let p = 0; p < l2.length; p++) {ws.lev2[p] = level(l2[p])}
    on = new Uint8Array(ws.cw * ws.ch)
    for (let y = 0; y < ws.ch; y++) {for (let x = 0; x < ws.cw; x++) {
      const q = y * 2 * ws.cw * 2 + x * 2, a = (l2[q] + l2[q + 1] + l2[q + ws.cw * 2] + l2[q + ws.cw * 2 + 1]) / 4   // exact w x h area average
      on[y * ws.cw + x] = level(a) > B16[(y & 15) * 16 + (x & 15)] ? 1 : 0
    }}
  }
  let n = 0
  for (let p = 0; p < on.length; p++) {n += on[p]}
  ws.n = n
  ws.gx = new Int16Array(n); ws.gy = new Int16Array(n)
  let j = 0
  for (let y = 0; y < ws.ch; y++) {for (let x = 0; x < ws.cw; x++) {if (on[y * ws.cw + x]) { ws.gx[j] = x; ws.gy[j] = y; j++ }}}
  ws.tipIndex = 0; ws.rootIndex = 0
  for (let i = 1; i < n; i++) { if (ws.gx[i] > ws.gx[ws.tipIndex]) {ws.tipIndex = i;} if (ws.gx[i] < ws.gx[ws.rootIndex]) {ws.rootIndex = i} }
  ws.states = new Uint8Array(n); ws.cycles = new Float32Array(n); ws.lives = new Float32Array(n); ws.phases = new Float32Array(n)
  ws.particleIndices = new Int32Array(n); ws.particleCount = 0
  ws.burstMask = new Uint32Array(n); ws.burstMaskUsable = false; ws.burstCache.valid = false
  ws.effLev2 = new Float32Array(ws.lev2.length)
  ws.rowRunStarts = new Int32Array(0); ws.rowRuns = new Int32Array(0); ws.haloSafe = false
  ws.windX = new Float32Array(n); ws.windAccel = new Float32Array(n); ws.driftY = new Float32Array(n)
  ws.waveFreq = new Float32Array(n); ws.wavePhase = new Float32Array(n); ws.flutter = new Float32Array(n); ws.thresholds = new Float32Array(n)
  ws.burstLives = new Float32Array(n); ws.trickle = new Uint8Array(n); ws.burstOffsets = new Float32Array(n)
}

function maskValue(ws: WingState, x: number, y: number): number {
  const m = ws.S.dissolve.mask
  // `withDefaults` decodes a preset's RLE up front, so a live `settings.dissolve.mask` is a
  // MaskImage; a raw MaskRLE assigned straight onto the live settings reads as "whole wing".
  if (ws.S.dissolve.regions !== 'mask' || !m || 'rle' in m) {return 1}
  const u = Math.min(m.width - 1, ((x + 0.5) / ws.cw * m.width) | 0), v = Math.min(m.height - 1, ((y + 0.5) / ws.ch * m.height) | 0)
  return m.data[v * m.width + u] / 255
}

function phiOfPs(ws: WingState, ps: number): number {          // invert ps = phi + snap*sin(phi) (monotonic for snap < 1)
  const k = 2 * Math.PI, base = Math.floor(ps / k) * k, x = ps - base, sn = ws.S.flap.downstrokeSnap
  let phi = x
  for (let it = 0; it < 12; it++) {phi -= (phi + sn * Math.sin(phi) - x) / (1 + sn * Math.cos(phi))}
  return phi + base
}

/** Mark the cells the dissolve has eaten through (particles fall in `classifyDots`). */
function markGone(ws: WingState, cellKey: (x: number, y: number) => number, kmin: number, ks: number): void {
  const strength = ws.S.dissolve.strengthPct / 100
  ws.gone = new Uint8Array(ws.cw * ws.ch)
  for (let y = 0; y < ws.ch; y++) {for (let x = 0; x < ws.cw; x++) {
    const mv = maskValue(ws, x, y)
    if (mv > 0 && (cellKey(x, y) - kmin) / ks < strength * mv) {ws.gone[y * ws.cw + x] = 1}
  }}
  const w2 = ws.cw * 2, h2 = ws.ch * 2
  if (ws.effLev2.length !== ws.lev2.length) {ws.effLev2 = new Float32Array(ws.lev2.length)}
  for (let yy = 0; yy < h2; yy++) {
    const gRow = (yy >> 1) * ws.cw, lRow = yy * w2
    for (let xx = 0; xx < w2; xx++) {
      ws.effLev2[lRow + xx] = ws.gone[gRow + (xx >> 1)] ? 0 : ws.lev2[lRow + xx]
    }
  }
  buildActiveRuns(ws, w2, h2)
}

function dilateRows(eff: Float32Array, w2: number, h2: number, radius: number): Uint8Array {
  const horiz = new Uint8Array(w2 * h2)
  for (let yy = 0; yy < h2; yy++) {
    const row = yy * w2
    let lastNz = -radius - 1
    for (let xx = 0; xx < w2; xx++) {
      if (eff[row + xx] !== 0) {lastNz = xx}
      if (xx - lastNz <= radius) {horiz[row + xx] = 1}
    }
    lastNz = w2 + radius + 1
    for (let xx = w2 - 1; xx >= 0; xx--) {
      if (eff[row + xx] !== 0) {lastNz = xx}
      if (lastNz - xx <= radius) {horiz[row + xx] = 1}
    }
  }
  return horiz
}

function dilateCols(horiz: Uint8Array, w2: number, h2: number, radius: number): Uint8Array {
  const active = new Uint8Array(w2 * h2)
  for (let xx = 0; xx < w2; xx++) {
    let lastNz = -radius - 1
    for (let yy = 0; yy < h2; yy++) {
      const idx = yy * w2 + xx
      if (horiz[idx]) {lastNz = yy}
      if (yy - lastNz <= radius) {active[idx] = 1}
    }
    lastNz = h2 + radius + 1
    for (let yy = h2 - 1; yy >= 0; yy--) {
      const idx = yy * w2 + xx
      if (horiz[idx]) {lastNz = yy}
      if (lastNz - yy <= radius) {active[idx] = 1}
    }
  }
  return active
}

/** Build O(w2*h2) separable `ACTIVE_HALO`-dilated `[x0, x1)` runs around non-zero `effLev2` subpixels. */
function buildActiveRuns(ws: WingState, w2: number, h2: number): void {
  const horiz = dilateRows(ws.effLev2, w2, h2, ACTIVE_HALO)
  const active = dilateCols(horiz, w2, h2, ACTIVE_HALO)
  const starts = new Int32Array(h2 + 1)
  const runs: number[] = []
  for (let yy = 0; yy < h2; yy++) {
    starts[yy] = runs.length
    const row = yy * w2
    let xx = 0
    while (xx < w2) {
      while (xx < w2 && active[row + xx] === 0) {xx++}
      if (xx >= w2) {break}
      const x0 = xx
      while (xx < w2 && active[row + xx] !== 0) {xx++}
      runs.push(x0, xx)
    }
  }
  starts[h2] = runs.length
  ws.rowRunStarts = starts
  ws.rowRuns = Int32Array.from(runs)
}

/** Seed the per-particle tables for every dissolved dot (state 1 = particle, 2 = vanished outright). */
function classifyDots(ws: WingState, mask: Float32Array, key: Float32Array, kmin: number, ks: number): void {
  const Pt = ws.S.particles, E = ws.S.emission
  const seed = ws.S.loop.seed | 0, T = ws.S.loop.durationSec, strength = ws.S.dissolve.strengthPct / 100, amount = Pt.amountPct / 100
  let dissolved = 0, particles = 0
  for (let i = 0; i < ws.n; i++) {
    const x = ws.gx[i], y = ws.gy[i]
    if (!(mask[i] > 0 && (key[i] - kmin) / ks < strength * mask[i])) {
      ws.states[i] = 0
      continue
    }
    dissolved++
    if (hash(x, y, seed, 2) >= amount) { ws.states[i] = 2; continue }     // dissolved, no particle
    ws.states[i] = 1
    ws.particleIndices[particles++] = i
    const vary = 1 + (Pt.lifeVariationPct / 100) * (hash(x, y, seed, 3) * 2 - 1)
    const cycles = Math.max(1, Math.round(T / Math.max(0.15, Pt.lifeSec * vary)))   // whole cycles per loop -> exact seam
    ws.cycles[i] = cycles; ws.lives[i] = T / cycles; ws.phases[i] = hash(x, y, seed, 4)
    ws.windX[i] = (Pt.windSpeed / 100) * (0.55 + 0.9 * hash(x, y, seed, 5))
    ws.windAccel[i] = (Pt.gust / 100) * (0.4 + 1.2 * hash(x, y, seed, 6))
    ws.driftY[i] = (-Pt.lift + Pt.spread * (hash(x, y, seed, 7) * 2 - 1)) / 100
    ws.waveFreq[i] = Math.max(1, Math.round((1.5 + 2.5 * hash(x, y, seed, 8)) * ws.lives[i])) / ws.lives[i]
    ws.wavePhase[i] = hash(x, y, seed, 9) * Math.PI * 2
    ws.flutter[i] = Pt.flutter * hash(x, y, seed, 10)
    ws.thresholds[i] = 0.04 + 0.92 * hash(x, y, seed, 11)
    ws.burstLives[i] = Math.max(0.12, E.burstLifeSec * vary)
    ws.trickle[i] = hash(x, y, seed, 12) < E.tricklePct / 100 ? 1 : 0
    const psi = Math.PI / 2 + Math.PI * (E.burstAtPct / 100 + (hash(x, y, seed, 13) - 0.5) * (E.burstLengthPct / 100))
    ws.burstOffsets[i] = phiOfPs(ws, psi) / (2 * Math.PI)
  }
  ws.particleCount = particles
  ws.burstCache.valid = false
  ws.counts = { eligible: ws.counts.eligible, dissolved, particles }
}

function computeKeys(ws: WingState): void {
  const D = ws.S.dissolve, seed = ws.S.loop.seed | 0
  const gx = ws.gx, gy = ws.gy, n = ws.n
  let ax = gx[ws.rootIndex] - gx[ws.tipIndex], ay = gy[ws.rootIndex] - gy[ws.tipIndex]
  const a = D.fromAngleDeg * Math.PI / 180, ca = Math.cos(a), sa = Math.sin(a)
  ;[ax, ay] = [ax * ca - ay * sa, ax * sa + ay * ca]
  const J = (D.raggedPct / 100) * 0.7, cl = D.clumpsPct / 100, cs = (Math.max(1, D.clumpSize) * ws.cw) / 500
  const mask = new Float32Array(n), key = new Float32Array(n)
  let pmin = Infinity, pmax = -Infinity, eligible = 0
  for (let i = 0; i < n; i++) {
    mask[i] = maskValue(ws, gx[i], gy[i])
    const p = gx[i] * ax + gy[i] * ay
    if (mask[i] > 0) { eligible++; if (p < pmin) {pmin = p;} if (p > pmax) {pmax = p} }
  }
  const span = pmax - pmin || 1
  const cellKey = (x: number, y: number) => {
    const t = (x * ax + y * ay - pmin) / span
    return t * (1 - J) + J * ((1 - cl) * hash(x, y, seed, 1) + cl * vnoise(x / cs, y / cs, seed))
  }
  let kmin = Infinity, kmax = -Infinity
  for (let i = 0; i < n; i++) {
    key[i] = cellKey(gx[i], gy[i])
    if (mask[i] > 0) { kmin = Math.min(kmin, key[i]); kmax = Math.max(kmax, key[i]) }
  }
  const ks = kmax - kmin || 1
  ws.counts = { eligible, dissolved: 0, particles: 0 }
  markGone(ws, cellKey, kmin, ks)
  classifyDots(ws, mask, key, kmin, ks)
}

function sourceParamsMatch(ws: WingState): boolean {
  const c = ws.srcCache, W = ws.S.wing
  if (!c.valid || c.source !== W.source) {return false}
  if (W.source === 'bitmap') {return true}
  return c.widthPct === W.widthPct && c.dotSize === W.dotSize && c.width === ws.S.width &&
    c.gain === W.gain && c.floor === W.floor && c.gamma === W.gamma
}

function recordSourceParams(ws: WingState): void {
  const c = ws.srcCache, W = ws.S.wing
  c.valid = true; c.source = W.source; c.widthPct = W.widthPct; c.dotSize = W.dotSize
  c.width = ws.S.width; c.gain = W.gain; c.floor = W.floor; c.gamma = W.gamma
}

function dissolveAndParticleKeyParamsMatch(
  c: WingState['keyCache'],
  D: WingBreezeSettings['dissolve'],
  Pt: WingBreezeSettings['particles']
): boolean {
  return (
    c.strengthPct === D.strengthPct && c.raggedPct === D.raggedPct && c.clumpsPct === D.clumpsPct &&
    c.clumpSize === D.clumpSize && c.fromAngleDeg === D.fromAngleDeg && c.regions === D.regions &&
    c.amountPct === Pt.amountPct && c.windSpeed === Pt.windSpeed && c.gust === Pt.gust &&
    c.lift === Pt.lift && c.spread === Pt.spread && c.flutter === Pt.flutter &&
    c.lifeSec === Pt.lifeSec && c.lifeVariationPct === Pt.lifeVariationPct
  )
}

function keyParamsMatch(ws: WingState): boolean {
  const c = ws.keyCache, E = ws.S.emission, L = ws.S.loop
  return c.valid &&
    dissolveAndParticleKeyParamsMatch(c, ws.S.dissolve, ws.S.particles) &&
    c.burstAtPct === E.burstAtPct && c.burstLengthPct === E.burstLengthPct &&
    c.burstLifeSec === E.burstLifeSec && c.tricklePct === E.tricklePct &&
    c.downstrokeSnap === ws.S.flap.downstrokeSnap && c.durationSec === L.durationSec && c.seed === L.seed
}

function recordKeyParams(ws: WingState): void {
  const c = ws.keyCache, D = ws.S.dissolve, Pt = ws.S.particles, E = ws.S.emission, L = ws.S.loop
  c.valid = true
  c.strengthPct = D.strengthPct; c.raggedPct = D.raggedPct; c.clumpsPct = D.clumpsPct
  c.clumpSize = D.clumpSize; c.fromAngleDeg = D.fromAngleDeg; c.regions = D.regions
  c.amountPct = Pt.amountPct; c.windSpeed = Pt.windSpeed; c.gust = Pt.gust
  c.lift = Pt.lift; c.spread = Pt.spread; c.flutter = Pt.flutter
  c.lifeSec = Pt.lifeSec; c.lifeVariationPct = Pt.lifeVariationPct
  c.burstAtPct = E.burstAtPct; c.burstLengthPct = E.burstLengthPct
  c.burstLifeSec = E.burstLifeSec; c.tricklePct = E.tricklePct
  c.downstrokeSnap = ws.S.flap.downstrokeSnap; c.durationSec = L.durationSec; c.seed = L.seed
}

function ensureBurstMasks(ws: WingState): void {
  const F = Math.max(1, ws.S.flap.flapsPerLoop | 0)
  const N = Math.max(1, ws.S.emission.burstEveryNFlaps | 0)
  const shedPct = ws.S.emission.shedPerBurstPct
  const seed = ws.S.loop.seed | 0
  const bc = ws.burstCache
  if (bc.valid && bc.flapsPerLoop === F && bc.burstEveryNFlaps === N && bc.shedPerBurstPct === shedPct && bc.seed === seed) {
    return
  }
  bc.valid = true; bc.flapsPerLoop = F; bc.burstEveryNFlaps = N; bc.shedPerBurstPct = shedPct; bc.seed = seed
  const slots = Math.ceil(F / N)
  ws.burstMaskUsable = slots <= 32
  if (!ws.burstMaskUsable) {return}
  const shed = shedPct / 100, salt = 77 + seed
  const gx = ws.gx, gy = ws.gy, pIdx = ws.particleIndices, pCount = ws.particleCount, masks = ws.burstMask
  for (let p = 0; p < pCount; p++) {
    const i = pIdx[p]
    let m = 0
    for (let k = 0, bit = 1; k < F; k += N, bit <<= 1) {
      if (hash(gx[i], gy[i], k, salt) < shed) {m |= bit}
    }
    masks[i] = m >>> 0
  }
}

function ensurePalette(ws: WingState): void {
  if (ws.S.ink === ws.cachedInkStr && ws.S.background === ws.cachedBgStr) {return}
  const ink = parseColorRGB(ws.S.ink)
  const bg = ws.S.background ? parseColorRGB(ws.S.background) : null
  ws.cachedInkStr = ws.S.ink
  ws.cachedBgStr = ws.S.background
  ws.cachedInk = pack(ink[0], ink[1], ink[2])
  ws.cachedBg = bg ? pack(bg[0], bg[1], bg[2]) : 0
  const ramp = ws.cachedRamp
  for (let q = 0; q <= 64; q++) {
    const a = q / 64
    ramp[q] = bg
      ? pack((bg[0] + (ink[0] - bg[0]) * a) | 0, (bg[1] + (ink[1] - bg[1]) * a) | 0, (bg[2] + (ink[2] - bg[2]) * a) | 0)
      : pack(ink[0], ink[1], ink[2], Math.round(a * 255))
  }
}

function ensure(ws: WingState): void {
  if (!sourceParamsMatch(ws)) { buildDots(ws); recordSourceParams(ws); ws.keyCache.valid = false }
  if (!keyParamsMatch(ws) || ws.maskDirty) { computeKeys(ws); recordKeyParams(ws); ws.maskDirty = false }
}

const dotSize = (ws: WingState) => Math.max(1, Math.round(ws.S.wing.dotSize))

function layout(ws: WingState): [number, number] {
  const s = dotSize(ws), W = ws.S.width, H = ws.S.height
  return [Math.round((W - ws.cw * s) / 2 + (ws.S.wing.offsetXPct / 100) * W), Math.round((H - ws.ch * s) / 2 + (ws.S.wing.offsetYPct / 100) * H)]
}

function rigAtInto(ws: WingState, t: number, out: Rig): Rig {
  const F = ws.S.flap, d2r = Math.PI / 180
  const phi = (2 * Math.PI * (F.flapsPerLoop | 0) * t) / ws.S.loop.durationSec
  const ps = phi + F.downstrokeSnap * Math.sin(phi)
  const th1 = (F.dihedralDeg + F.amplitudeDeg * Math.sin(ps)) * d2r                // + = tip up
  const th2 = F.outerBendDeg * Math.sin(ps - F.outerLagDeg * d2r) * d2r
  const tw = F.twistDeg * Math.cos(ps) * d2r
  const v = F.viewTiltDeg * d2r, ay = Math.sin(v), az = Math.cos(v)
  rotInto(0, ay, az, -th1, out.R1)
  rotInto(0, ay, az, -th2, out.R2)
  mulInto(out.R1, out.R2, out.R12)
  const px = (F.shoulderXPct / 100) * ws.cw, py = (F.shoulderYPct / 100) * ws.ch
  const ex = px + (F.wristAtPct / 100) * (ws.cw - px)
  out.P[0] = px; out.P[1] = py; out.P[2] = 0
  out.J[0] = ex; out.J[1] = py; out.J[2] = 0
  out.tw = tw
  out.e = (ex - px) / (ws.cw - px || 1)
  return out
}

/** rest point (x, y) in cells -> out = [X, Y] in cells (skips unused normal/lighting for particles). */
function deformXY(ws: WingState, r: Rig, x: number, y: number, out: Float64Array): void {
  const P = r.P, R1 = r.R1, R12 = r.R12, span = Math.max(0, Math.min(1, (x - P[0]) / (ws.cw - P[0] || 1)))
  const a = r.tw * span, ca = Math.cos(a), sa = Math.sin(a)
  const ry = y - P[1], y1 = ry * ca, z1 = ry * sa                               // feather twist about the span line
  const dx = x - P[0]
  const p1x = R1[0] * dx + R1[1] * y1 + R1[2] * z1, p1y = R1[3] * dx + R1[4] * y1 + R1[5] * z1, p1z = R1[6] * dx + R1[7] * y1 + R1[8] * z1
  const qx0 = x - r.J[0]
  const qx = R12[0] * qx0 + R12[1] * y1 + R12[2] * z1, qy = R12[3] * qx0 + R12[4] * y1 + R12[5] * z1, qz = R12[6] * qx0 + R12[7] * y1 + R12[8] * z1
  const jx0 = r.J[0] - P[0], jx = R1[0] * jx0, jy = R1[3] * jx0, jz = R1[6] * jx0
  const band = 0.12, b = sstep((span - (r.e - band)) / (2 * band))
  const X = P[0] + p1x + (jx + qx - p1x) * b, Y = P[1] + p1y + (jy + qy - p1y) * b, Z = p1z + (jz + qz - p1z) * b
  const f = ws.S.flap.cameraDistance * ws.cw, k = f / (f + Z), cx = ws.cw / 2, cy = ws.ch / 2
  out[0] = cx + (X - cx) * k; out[1] = cy + (Y - cy) * k
}

function fillRect(ws: WingState, b: Uint32Array, x: number, y: number, s: number, col: number): void {
  const W = ws.S.width, H = ws.S.height
  const rx = Math.round(x), ry = Math.round(y)
  if (s === 1) {
    if (rx >= 0 && ry >= 0 && rx < W && ry < H) {b[ry * W + rx] = col}
    return
  }
  const x0 = Math.max(0, rx), y0 = Math.max(0, ry), x1 = Math.min(W, rx + s), y1 = Math.min(H, ry + s)
  for (let yy = y0; yy < y1; yy++) { const row = yy * W; for (let xx = x0; xx < x1; xx++) {b[row + xx] = col} }
}

/** Precompute x-only affine deform coefficients `[X0, dX, Y0, dY, Z0, dZ, shade]` per column. */
function prepareColumns(ws: WingState, r: Rig, w2: number): Float64Array {
  if (ws.colData.length !== w2 * COL_STRIDE) {ws.colData = new Float64Array(w2 * COL_STRIDE)}
  const colData = ws.colData, R1 = r.R1, R12 = r.R12
  const P0 = r.P[0], P1 = r.P[1], J0 = r.J[0], spanDen = ws.cw - P0 || 1
  const jx0 = J0 - P0, jx = R1[0] * jx0, jy = R1[3] * jx0, jz = R1[6] * jx0
  const tw = r.tw, re = r.e, band = 0.12, lighting = ws.S.flap.lighting
  const r10 = R1[0], r11 = R1[1], r12 = R1[2], r13 = R1[3], r14 = R1[4], r15 = R1[5], r16 = R1[6], r17 = R1[7], r18 = R1[8]
  const q10 = R12[0], q11 = R12[1], q12 = R12[2], q13 = R12[3], q14 = R12[4], q15 = R12[5], q16 = R12[6], q17 = R12[7], q18 = R12[8]
  const f = ws.S.flap.cameraDistance * ws.cw, cxMid = ws.cw / 2, cyMid = ws.ch / 2
  const ryTop = 0.25 - P1, ryBot = ws.ch - 0.25 - P1
  const minSigma = 2.1 / ACTIVE_HALO
  let haloSafe = w2 >= 2 && f > 0
  let detSign = 0
  let prevTopX = 0, prevTopY = 0, prevBotX = 0, prevBotY = 0
  for (let xx = 0; xx < w2; xx++) {
    const x = (xx + 0.5) / 2
    const span = Math.max(0, Math.min(1, (x - P0) / spanDen))
    const a = tw * span, ca = Math.cos(a), sa = Math.sin(a)
    const dx = x - P0, qx0 = x - J0
    const b = sstep((span - (re - band)) / (2 * band))
    const nax = r11 * sa - r12 * ca, nay = r14 * sa - r15 * ca, naz = r17 * sa - r18 * ca
    const nbx = q11 * sa - q12 * ca, nby = q14 * sa - q15 * ca, nbz = q17 * sa - q18 * ca
    let nx = nax + (nbx - nax) * b, ny = nay + (nby - nay) * b, nz = naz + (nbz - naz) * b
    const nl = Math.hypot(nx, ny, nz) || 1
    nx /= nl; ny /= nl; nz /= nl
    let back = 1
    if (nz > 0) { nx = -nx; ny = -ny; nz = -nz; back = 0.8 }
    const lam = Math.max(0, nx * LIGHT0 + ny * LIGHT1 + nz * LIGHT2)
    const sh = (back * (0.3 + 0.85 * lam)) / LAM0_DENOM
    const p1x0 = r10 * dx, p1y0 = r13 * dx, p1z0 = r16 * dx
    const q1x0 = q10 * qx0, q1y0 = q13 * qx0, q1z0 = q16 * qx0
    const dp1x = r11 * ca + r12 * sa, dp1y = r14 * ca + r15 * sa, dp1z = r17 * ca + r18 * sa
    const dq1x = q11 * ca + q12 * sa, dq1y = q14 * ca + q15 * sa, dq1z = q17 * ca + q18 * sa
    const x0 = P0 + p1x0 + (jx + q1x0 - p1x0) * b
    const dxY = dp1x + (dq1x - dp1x) * b
    const y0 = P1 + p1y0 + (jy + q1y0 - p1y0) * b
    const dyY = dp1y + (dq1y - dp1y) * b
    const z0 = p1z0 + (jz + q1z0 - p1z0) * b
    const dzY = dp1z + (dq1z - dp1z) * b
    const off = xx * COL_STRIDE
    colData[off] = x0; colData[off + 1] = dxY
    colData[off + 2] = y0; colData[off + 3] = dyY
    colData[off + 4] = z0; colData[off + 5] = dzY
    colData[off + 6] = 1 + (sh - 1) * lighting
    if (haloSafe) {
      const zt = f + z0 + ryTop * dzY, zb = f + z0 + ryBot * dzY
      if (zt <= 0 || zb <= 0) {
        haloSafe = false
      } else {
        const kt = f / zt, kb = f / zb
        const xt = x0 + ryTop * dxY - cxMid, yt = y0 + ryTop * dyY - cyMid
        const xb = x0 + ryBot * dxY - cxMid, yb = y0 + ryBot * dyY - cyMid
        const topX = xt * kt, topY = yt * kt, botX = xb * kb, botY = yb * kb
        if (xx > 0) {
          const uxt = topX - prevTopX, uyt = topY - prevTopY
          const vxt = 0.5 * (dxY * kt - xt * kt * kt * dzY / f), vyt = 0.5 * (dyY * kt - yt * kt * kt * dzY / f)
          const detT = uxt * vyt - uyt * vxt
          const aT = uxt * uxt + uyt * uyt, bT = vxt * vxt + vyt * vyt, dotT = uxt * vxt + uyt * vyt
          const sigMaxT = Math.sqrt(0.5 * (aT + bT + Math.sqrt((aT - bT) * (aT - bT) + 4 * dotT * dotT))) || 1
          const sigT = Math.abs(detT) / sigMaxT
          const uxb = botX - prevBotX, uyb = botY - prevBotY
          const vxb = 0.5 * (dxY * kb - xb * kb * kb * dzY / f), vyb = 0.5 * (dyY * kb - yb * kb * kb * dzY / f)
          const detB = uxb * vyb - uyb * vxb
          const aB = uxb * uxb + uyb * uyb, bB = vxb * vxb + vyb * vyb, dotB = uxb * vxb + uyb * vyb
          const sigMaxB = Math.sqrt(0.5 * (aB + bB + Math.sqrt((aB - bB) * (aB - bB) + 4 * dotB * dotB))) || 1
          const sigB = Math.abs(detB) / sigMaxB
          const sgnT = detT > 0 ? 1 : -1, sgnB = detB > 0 ? 1 : -1
          if (detSign === 0) {detSign = sgnT}
          if (sgnT !== detSign || sgnB !== detSign || sigT < minSigma || sigB < minSigma) {haloSafe = false}
        }
        prevTopX = topX; prevTopY = topY; prevBotX = botX; prevBotY = botY
      }
    }
  }
  ws.haloSafe = haloSafe
  return colData
}

function flushFlapAccumulator(
  ws: WingState,
  acc: Float32Array,
  b: Uint32Array,
  ink: number,
  s: number,
  rowStride: number,
  cx0: number,
  cx1: number,
  cy0: number,
  cy1: number
): void {
  const W = ws.S.width, H = ws.S.height
  if (s === 1) {
    for (let cy = cy0; cy <= cy1; cy++) {
      const qRow = cy * rowStride, bRow = cy * W, bayerRow = (cy & 15) * 16, inY = cy < H
      for (let cx = cx0; cx <= cx1; cx++) {
        const q = qRow + cx * 2, wt = acc[q + 1]
        if (wt > 0.05 && acc[q] / wt > B16[bayerRow + (cx & 15)] && inY && cx < W) {b[bRow + cx] = ink}
        acc[q] = 0; acc[q + 1] = 0
      }
    }
    return
  }
  for (let cy = cy0; cy <= cy1; cy++) {
    const qRow = cy * rowStride, bayerRow = (cy & 15) * 16
    for (let cx = cx0; cx <= cx1; cx++) {
      const q = qRow + cx * 2, wt = acc[q + 1]
      if (wt > 0.05 && acc[q] / wt > B16[bayerRow + (cx & 15)]) {fillRect(ws, b, cx * s, cy * s, s, ink)}
      acc[q] = 0; acc[q + 1] = 0
    }
  }
}

function renderFlapWing(ws: WingState, t: number, b: Uint32Array, ink: number): void {
  const s = dotSize(ws), W = ws.S.width, H = ws.S.height, CW = Math.ceil(W / s), CH = Math.ceil(H / s)
  const accLen = CW * CH * 2
  if (ws.acc.length !== accLen) {ws.acc = new Float32Array(accLen)}
  const acc = ws.acc, effLev2 = ws.effLev2
  const [ox, oy] = layout(ws), ocx = ox / s, ocy = oy / s
  const r = rigAtInto(ws, t, ws.rigMain), w2 = ws.cw * 2, h2 = ws.ch * 2
  const colData = prepareColumns(ws, r, w2)
  const P1 = r.P[1]
  const f = ws.S.flap.cameraDistance * ws.cw, cxMid = ws.cw / 2, cyMid = ws.ch / 2
  const ocxMid = ocx + cxMid - 0.5, ocyMid = ocy + cyMid - 0.5
  const cwMax = CW - 1, chMax = CH - 1, rowStride = CW * 2
  const useRuns = ws.haloSafe && ws.rowRunStarts.length === h2 + 1
  const runStarts = ws.rowRunStarts, runs = ws.rowRuns
  let cx0 = CW, cx1 = 0, cy0 = CH, cy1 = 0
  for (let yy = 0; yy < h2; yy++) {
    const ry = (yy + 0.5) * 0.5 - P1
    const rowOff = yy * w2
    const rs = useRuns ? runStarts[yy] : 0
    const re = useRuns ? runStarts[yy + 1] : 2
    for (let ri = rs; ri < re; ri += 2) {
      const xStart = useRuns ? runs[ri] : 0
      const xEnd = useRuns ? runs[ri + 1] : w2
      for (let xx = xStart, off = xStart * COL_STRIDE; xx < xEnd; xx++, off += COL_STRIDE) {
        const X = colData[off] + ry * colData[off + 1]
        const Y = colData[off + 2] + ry * colData[off + 3]
        const Z = colData[off + 4] + ry * colData[off + 5]
        const k = f / (f + Z)
        const fx = ocxMid + (X - cxMid) * k
        const fy = ocyMid + (Y - cyMid) * k
        if (!(fx >= 0 && fy >= 0)) {continue}
        const ix = fx | 0, iy = fy | 0
        if (ix >= cwMax || iy >= chMax) {continue}
        const ux = fx - ix, uy = fy - iy
        const q00 = (iy * CW + ix) * 2, q10 = q00 + 2, q01 = q00 + rowStride, q11 = q01 + 2
        const oneMinusUx = 1 - ux, oneMinusUy = 1 - uy
        const w00 = oneMinusUx * oneMinusUy, w10 = ux * oneMinusUy, w01 = oneMinusUx * uy, w11 = ux * uy
        acc[q00 + 1] += w00; acc[q10 + 1] += w10; acc[q01 + 1] += w01; acc[q11 + 1] += w11
        const v = effLev2[rowOff + xx]
        if (v !== 0) {
          const val = v * colData[off + 6]
          acc[q00] += val * w00; acc[q10] += val * w10; acc[q01] += val * w01; acc[q11] += val * w11
        }
        if (ix < cx0) {cx0 = ix;} if (ix + 1 > cx1) {cx1 = ix + 1;} if (iy < cy0) {cy0 = iy;} if (iy + 1 > cy1) {cy1 = iy + 1}
      }
    }
  }
  flushFlapAccumulator(ws, acc, b, ink, s, rowStride, cx0, cx1, cy0, cy1)
}

function burstAge(ws: WingState, i: number, t: number, T: number): number {
  const F = Math.max(1, ws.S.flap.flapsPerLoop | 0), P = T / F, N = Math.max(1, ws.S.emission.burstEveryNFlaps | 0)
  const offset = ws.burstOffsets[i]
  let best = -1
  if (ws.burstMaskUsable) {
    const mask = ws.burstMask[i]
    if (mask === 0) {return -1}
    for (let k = 0, bit = 1; k < F; k += N, bit <<= 1) {
      if ((mask & bit) === 0) {continue}
      let age = t - (k + offset) * P
      age -= Math.floor(age / T) * T
      if (best < 0 || age < best) {best = age}
    }
    return best
  }
  const shed = ws.S.emission.shedPerBurstPct / 100
  for (let k = 0; k < F; k += N) {
    if (hash(ws.gx[i], ws.gy[i], k, 77 + (ws.S.loop.seed | 0)) >= shed) {continue}        // a different subset sheds each burst
    let age = t - (k + offset) * P
    age -= Math.floor(age / T) * T
    if (best < 0 || age < best) {best = age}
  }
  return best
}

/** Per-frame constants shared by every particle (kept in one record so the per-particle pass stays small). */
interface FrameContext {
  t: number
  T: number
  dot: number
  ox: number
  oy: number
  flap: boolean
  bursts: boolean
  fling: number
  drag: number
  dither: boolean
  reach: number
  fadeIn: number
  waveAmp: number
  waveLen: number
  waveCycles: number
  ramp: Uint32Array
  ink: number
  out: Uint32Array
  scratch: Float64Array
}

function renderParticle(ws: WingState, c: FrameContext, i: number): void {
  const s = c.dot
  let hx = c.ox + ws.gx[i] * s, hy = c.oy + ws.gy[i] * s
  let ph: number, age: number
  if (c.bursts && !ws.trickle[i]) {
    age = burstAge(ws, i, c.t, c.T)
    if (age < 0 || age >= ws.burstLives[i]) {return}
    ph = age / ws.burstLives[i]
  } else {
    ph = (c.t * ws.cycles[i]) / c.T + ws.phases[i]
    ph -= Math.floor(ph)
    age = ph * ws.lives[i]
  }
  let fx = 0, fy = 0
  if (c.flap) {
    const te = c.t - age, rx = ws.gx[i] + 0.5, ry = ws.gy[i] + 0.5
    deformXY(ws, rigAtInto(ws, te, ws.rigTmp), rx, ry, c.scratch)
    hx = c.ox + (c.scratch[0] - 0.5) * s; hy = c.oy + (c.scratch[1] - 0.5) * s      // shed from where the wing was
    if (c.fling > 0) {
      const ex = c.scratch[0], ey = c.scratch[1]
      deformXY(ws, rigAtInto(ws, te + 0.02, ws.rigTmp), rx, ry, c.scratch)
      const k = (c.fling * c.drag * (1 - Math.exp(-age / c.drag)) * s) / 0.02
      fx = (c.scratch[0] - ex) * k; fy = (c.scratch[1] - ey) * k
    }
  }
  const W = ws.S.width, H = ws.S.height
  const dx = (ws.windX[i] * age + 0.5 * ws.windAccel[i] * age * age) * W + Math.max(0, fx)
  const px = hx + dx
  let py = hy + ws.driftY[i] * age * H + fy
  const r1 = Math.min(1, age * 2.5)
  py += c.waveAmp * Math.sin(2 * Math.PI * (px / c.waveLen - (c.waveCycles * c.t) / c.T)) * r1
  py += ws.flutter[i] * s * Math.sin(2 * Math.PI * ws.waveFreq[i] * age + ws.wavePhase[i]) * r1
  const toRight = Math.max(1, (W - hx) * c.reach)
  const dy = py - hy, toVertical = Math.max(1, (dy < 0 ? hy : H - hy) * c.reach)
  const f = Math.max(ph, dx / toRight, Math.abs(dy) / toVertical)
  if (f >= 1) {return}
  let a = 1 - sstep(f)
  if (c.fadeIn > 0) {a *= Math.min(1, ph / c.fadeIn)}
  if (c.dither) {
    if (a > ws.thresholds[i]) {fillRect(ws, c.out, px, py, s, c.ink)}
  } else if (a > 0.008) {fillRect(ws, c.out, px, py, s, c.ramp[Math.round(a * 64)])}
}

function renderFrame(ws: WingState, tIn: number, out?: Uint32Array, opts?: { restPose?: boolean }): Uint32Array {
  ensure(ws)
  ensurePalette(ws)
  const W = ws.S.width, H = ws.S.height, T = ws.S.loop.durationSec
  let buffer = out
  if (!buffer) { if (ws.frame.length !== W * H) {ws.frame = new Uint32Array(W * H);} buffer = ws.frame }
  const t = ((tIn % T) + T) % T
  const INK = ws.cachedInk
  buffer.fill(ws.cachedBg)
  const s = dotSize(ws), [ox, oy] = layout(ws), Pt = ws.S.particles
  const dither = Pt.fade === 'dither', reach = Pt.goneByPctToEdge / 100, fadeIn = Pt.fadeInPct / 100
  const waveAmp = (Pt.waveHeight / 100) * H, waveLen = Math.max(1, (Pt.waveLength / 100) * W), waveCycles = Pt.wavesPerLoop | 0
  const flap = ws.S.flap.enabled && !(opts && opts.restPose), bursts = ws.S.emission.mode !== 'continuous'
  if (bursts) {ensureBurstMasks(ws)}
  const ctx: FrameContext = {
    t, T, dot: s, ox, oy, flap, bursts,
    fling: ws.S.emission.fling, drag: Math.max(0.01, ws.S.emission.flingDragSec),
    dither, reach, fadeIn, waveAmp, waveLen, waveCycles, ramp: ws.cachedRamp, ink: INK, out: buffer, scratch: ws.scratch,
  }
  if (flap) {
    renderFlapWing(ws, t, buffer, INK)
    const pIdx = ws.particleIndices, pCount = ws.particleCount
    for (let k = 0; k < pCount; k++) {renderParticle(ws, ctx, pIdx[k])}
  } else {
    // Preserve exact dot-index painter order between solid dots (st=0) and particles (st=1) when not flapping.
    const states = ws.states, gx = ws.gx, gy = ws.gy, n = ws.n
    for (let i = 0; i < n; i++) {
      const st = states[i]
      if (st === 0) {fillRect(ws, buffer, ox + gx[i] * s, oy + gy[i] * s, s, INK)}
      else if (st === 1) {renderParticle(ws, ctx, i)}
    }
  }
  return buffer
}

/* ------------------------------------------------------------------ engine */

export function createWingBreeze(source: RGBAImage, initial: DeepPartial<WingBreezeSettings> = {}): WingBreeze {
  const ws: WingState = {
    S: withDefaults(initial),
    src: source,
    pre: null,
    cw: 0, ch: 0, n: 0,
    gx: new Int16Array(0), gy: new Int16Array(0), tipIndex: 0, rootIndex: 0,
    lev2: new Float32Array(0), effLev2: new Float32Array(0),
    rowRunStarts: new Int32Array(0), rowRuns: new Int32Array(0), haloSafe: false,
    gone: new Uint8Array(0), states: new Uint8Array(0),
    particleIndices: new Int32Array(0), particleCount: 0,
    burstMask: new Uint32Array(0), burstMaskUsable: false,
    cycles: new Float32Array(0), lives: new Float32Array(0), phases: new Float32Array(0),
    windX: new Float32Array(0), windAccel: new Float32Array(0), driftY: new Float32Array(0),
    waveFreq: new Float32Array(0), wavePhase: new Float32Array(0), flutter: new Float32Array(0),
    thresholds: new Float32Array(0), burstLives: new Float32Array(0), trickle: new Uint8Array(0), burstOffsets: new Float32Array(0),
    counts: { eligible: 0, dissolved: 0, particles: 0 },
    acc: new Float32Array(0),
    colData: new Float64Array(0),
    rigMain: createRig(), rigTmp: createRig(), scratch: new Float64Array(3),
    frame: new Uint32Array(0),
    srcCache: { valid: false, source: 'redither', widthPct: 0, dotSize: 0, width: 0, gain: 0, floor: 0, gamma: 0 },
    keyCache: {
      valid: false, strengthPct: 0, raggedPct: 0, clumpsPct: 0, clumpSize: 0, fromAngleDeg: 0, regions: 'whole',
      amountPct: 0, windSpeed: 0, gust: 0, lift: 0, spread: 0, flutter: 0, lifeSec: 0, lifeVariationPct: 0,
      burstAtPct: 0, burstLengthPct: 0, burstLifeSec: 0, tricklePct: 0, downstrokeSnap: 0, durationSec: 0, seed: 0,
    },
    burstCache: { valid: false, flapsPerLoop: 0, burstEveryNFlaps: 0, shedPerBurstPct: 0, seed: 0 },
    cachedInkStr: '', cachedBgStr: undefined, cachedInk: 0, cachedBg: 0, cachedRamp: new Uint32Array(65),
    maskDirty: true,
  }
  ensure(ws)

  return {
    get settings() { return ws.S },
    get duration() { return ws.S.loop.durationSec },
    update(partial) {
      const prevSource = ws.S.wing.source
      ws.S = withDefaults(partial, ws.S)
      if (partial.dissolve && 'mask' in partial.dissolve) {ws.maskDirty = true}
      if (ws.S.wing.source !== prevSource) {ws.pre = null}
    },
    setSource(image) { ws.src = image; ws.pre = null; ws.srcCache.valid = false },
    invalidateMask() { ws.maskDirty = true },
    render(t, out, opts) { return renderFrame(ws, t, out, opts) },
    info() {
      ensure(ws)
      const [x, y] = layout(ws), s = dotSize(ws)
      return { cellsW: ws.cw, cellsH: ws.ch, dots: ws.n, ...ws.counts, box: { x, y, w: ws.cw * s, h: ws.ch * s } }
    },
    dots() { ensure(ws); return { n: ws.n, gx: ws.gx, gy: ws.gy, cellsW: ws.cw, cellsH: ws.ch } },
  }
}
