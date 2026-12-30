/**
 * TimeGrain P20 v6 — Tianshu / True-3D Dual 5-Line Musical Staff,
 * Breathing Nebula Mist & Emotion-Character ECG Heartbeat Tethers.
 *
 * Design synthesis:
 *   1. Center mist: translucent 3D camera-rotated breathing nebula gauze (zero opaque black disc).
 *   2. Nucleus weave: two counter-braided true-3D musical staff ribbons, each carrying 5 crisp,
 *      generously spaced luminous lines that sculpt organically with active emotion directions,
 *      arousal, warm/cool coexistence, heartbeat breath, and tether arrival resonance.
 *   3. Heartbeat tethers: traveling P-QRS-T cardiac / lyrical waveforms (`ecgWaveform`) whose
 *      shape reflects each emotion's arousal (crisp cardiac spike for lively/tense moods,
 *      rounded acoustic swell for serene/calm moods).
 *
 * All motion is driven by the engine clock; no independent animation loop.
 */

export const JADE_RADIUS = 0.28;
export const JADE_EXTENT = 1.38;
export const TETHER_PHASE_LEAD = 0.56;
export const TETHER_END_RADIUS = JADE_RADIUS * 0.78;
export const STAFF_LINES_PER_BAND = 5;
const ARRIVAL_PHASE = 1.15 / 1.65 - TETHER_PHASE_LEAD;
const CONTACT_LIMIT = 6;
const TAU = Math.PI * 2;

export type CoreVec3 = [number, number, number];

export interface JadeSignal {
  warm: number;
  cool: number;
  power: number;
  arousal?: number;
  coexistence?: number;
}

export interface JadeStar {
  x: number;
  y: number;
  val: number;
}

export interface CoreAttractor3D {
  dir: CoreVec3;
  val: number;
  rgb: CoreVec3;
  valence: number;
}

export interface StaffBandSpec {
  id: string;
  baseRadius: number;
  /** Half-width of the 5-line musical staff ribbon (total width = 2 * bandHalfWidth). */
  bandHalfWidth: number;
  /** Adjacent line spacing = (2 * bandHalfWidth) / (STAFF_LINES_PER_BAND - 1). */
  rx: number;
  ry: number;
  rz: number;
  opacity: number;
  veilOpacity: number;
  phaseLag: number;
  driftSpeed: number;
  seed: number;
  polarityBias: number;
  braidSign: number;
}

/**
 * Two counter-braided true-3D musical staff ribbons (treble / warm-leaning and
 * bass / cool-leaning). Each band carries 5 distinct staff lines spaced cleanly
 * (~0.031-0.034 world units ≈ 6-7px apart at home view) so every line reads
 * clearly like glowing crystal sheet music floating around the nebula mist.
 */
export const STAFF_BAND_SPECS: readonly StaffBandSpec[] = [
  {
    id: "treble",
    baseRadius: 0.242,
    bandHalfWidth: 0.068,
    rx: 0.42,
    ry: 0.24,
    rz: 0.08,
    opacity: 0.74,
    veilOpacity: 0.095,
    phaseLag: 0.0,
    driftSpeed: 0.19,
    seed: 0.45,
    polarityBias: 0.34,
    braidSign: 1,
  },
  {
    id: "bass",
    baseRadius: 0.242,
    bandHalfWidth: 0.062,
    rx: -0.58,
    ry: -0.42,
    rz: -0.16,
    opacity: 0.68,
    veilOpacity: 0.082,
    phaseLag: 0.08,
    driftSpeed: -0.16,
    seed: 3.18,
    polarityBias: -0.34,
    braidSign: -1,
  },
];

/** Backward-compatible alias for callers inspecting band specs. */
export const CORE_STRAND_SPECS = STAFF_BAND_SPECS;

export interface JadeFrame {
  width: number;
  height: number;
  radius: number;
  dpr: number;
  time: number;
  beat: number;
  warm: number;
  cool: number;
  power: number;
  arousal: number;
  coexistence: number;
  wakeAngle: number;
  wakeOpacity: number;
  contacts: Float32Array;
  strandCount: number;
  camBasis: Float32Array;
  attractors3D: Float32Array;
  attractorColors: Float32Array;
}

const unit = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);

function computeCoexistence(warm: number, cool: number, explicit?: number): number {
  if (Number.isFinite(explicit)) return unit(explicit as number);
  const mass = warm + cool;
  if (mass <= 1e-6) return 0;
  const share = warm / mass;
  return unit(4 * share * (1 - share) * Math.min(1, mass / 0.28));
}

/** Extract camera-to-world 3x3 basis (transpose of upper-left 3x3 of model). */
export function extractCamBasis(model?: Float32Array): Float32Array {
  if (!model || model.length < 16) {
    return new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  }
  const m = model;
  const valid =
    Number.isFinite(m[0]) && Number.isFinite(m[5]) && Number.isFinite(m[10]);
  if (!valid) return new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  return new Float32Array([
    m[0], m[4], m[8],
    m[1], m[5], m[9],
    m[2], m[6], m[10],
  ]);
}

/** Use the magnitude of the projection's Y row, independent of camera rotation. */
export function jadeRadiusPx(height: number, mvp: Float32Array): number {
  const w = Math.abs(mvp[15]);
  const projection = Math.hypot(mvp[1], mvp[5], mvp[9]);
  if (!Number.isFinite(w) || !Number.isFinite(projection) || w < 1e-6 || height <= 0) return 0;
  return (JADE_RADIUS * height * projection) / (2 * w);
}

export function makeJadeFrame(
  width: number,
  height: number,
  dpr: number,
  mvp: Float32Array,
  stars: readonly JadeStar[],
  signal: JadeSignal,
  beat: number,
  phase: number,
  time: number,
  reducedMotion: boolean,
  model?: Float32Array,
  attractors?: readonly CoreAttractor3D[],
): JadeFrame {
  const radius = jadeRadiusPx(height, mvp);
  const contacts = new Float32Array(CONTACT_LIMIT * 3);
  let n = 0;
  for (const star of stars) {
    if (n >= CONTACT_LIMIT) break;
    if (!Number.isFinite(star.val) || star.val < 0.30) continue;
    const x = star.x - width * 0.5;
    const y = star.y - height * 0.5;
    const r = Math.hypot(x, y);
    if (!Number.isFinite(r) || r < Math.max(1, radius * 0.82)) continue;
    contacts[n * 3] = x / r;
    contacts[n * 3 + 1] = y / r;
    contacts[n * 3 + 2] = unit(star.val);
    n++;
  }

  const attractors3D = new Float32Array(CONTACT_LIMIT * 4);
  const attractorColors = new Float32Array(CONTACT_LIMIT * 3);
  if (attractors) {
    let ai = 0;
    for (const a of attractors) {
      if (ai >= CONTACT_LIMIT) break;
      if (!Number.isFinite(a.val) || a.val < 0.10) continue;
      const len = Math.hypot(a.dir[0], a.dir[1], a.dir[2]);
      if (!Number.isFinite(len) || len < 1e-5) continue;
      attractors3D[ai * 4] = a.dir[0] / len;
      attractors3D[ai * 4 + 1] = a.dir[1] / len;
      attractors3D[ai * 4 + 2] = a.dir[2] / len;
      attractors3D[ai * 4 + 3] = unit(a.val);
      attractorColors[ai * 3] = unit(a.rgb[0]);
      attractorColors[ai * 3 + 1] = unit(a.rgb[1]);
      attractorColors[ai * 3 + 2] = unit(a.rgb[2]);
      ai++;
    }
  }

  const age = ((phase - ARRIVAL_PHASE) % 1 + 1) % 1;
  const progress = unit(age / 0.52);
  const envelope = Math.sin(Math.PI * Math.sqrt(progress)) * (1 - progress);
  const power = unit(signal.power);
  const warm = unit(signal.warm);
  const cool = unit(signal.cool);
  const arousal = Number.isFinite(signal.arousal) ? unit(signal.arousal as number) : 0.45;
  const coexistence = computeCoexistence(warm, cool, signal.coexistence);

  return {
    width,
    height,
    radius,
    dpr: Math.max(1, Math.min(2, dpr || 1)),
    time: reducedMotion ? 0 : time,
    beat: reducedMotion ? 0 : Math.max(-0.2, Math.min(1, beat)),
    power,
    warm,
    cool,
    arousal,
    coexistence,
    wakeAngle: progress * 2.18,
    wakeOpacity: reducedMotion || n === 0 ? 0 : envelope * Math.sqrt(power),
    contacts,
    strandCount: STAFF_LINES_PER_BAND,
    camBasis: extractCamBasis(model),
    attractors3D,
    attractorColors,
  };
}

function rotate3(p: CoreVec3, rx: number, ry: number, rz: number): CoreVec3 {
  let [x, y, z] = p;
  if (rz) {
    const cz = Math.cos(rz);
    const sz = Math.sin(rz);
    const nx = x * cz - y * sz;
    const ny = x * sz + y * cz;
    x = nx;
    y = ny;
  }
  if (rx) {
    const cx = Math.cos(rx);
    const sx = Math.sin(rx);
    const ny = y * cx - z * sx;
    const nz = y * sx + z * cx;
    y = ny;
    z = nz;
  }
  if (ry) {
    const cy = Math.cos(ry);
    const sy = Math.sin(ry);
    const nx = x * cy + z * sy;
    const nz = -x * sy + z * cy;
    x = nx;
    z = nz;
  }
  return [x, y, z];
}

function gauss(x: number, center: number, sigma: number): number {
  const d = (x - center) / sigma;
  return Math.exp(-d * d);
}

/**
 * Emotion-character traveling ECG / musical-pulse waveform.
 *
 * `offset = u - frontU` where `u ∈ [0, 1]` goes from emotion star (0) to Tianshu (1),
 * so positive `offset` is ahead of the R-peak (arrives first at Tianshu: P -> Q -> R -> S -> T).
 *
 * - High arousal (lively, excited, bittersweet, aching): crisp P-QRS-T cardiac signature.
 * - Low arousal (calm, peaceful, tender): rounded lyrical acoustic swell without harsh needles.
 */
export function ecgWaveform(offset: number, arousal: number): number {
  if (!Number.isFinite(offset)) return 0;
  const sharp = unit(arousal);
  // Crisp P-QRS-T cardiac packet with bold up-and-down R (+1.08) to S (-0.68) excursion
  const cardiac =
    0.22 * gauss(offset, 0.068, 0.023) -
    0.42 * gauss(offset, 0.021, 0.011) +
    1.08 * gauss(offset, 0.0, 0.013) -
    0.68 * gauss(offset, -0.023, 0.013) +
    0.36 * gauss(offset, -0.082, 0.032);
  // Serene lyrical up-and-down pulse packet for calm emotions
  const lyrical =
    0.72 * gauss(offset, 0.0, 0.048) -
    0.44 * gauss(offset, -0.056, 0.032) +
    0.26 * gauss(offset, -0.112, 0.040);
  return lyrical + (cardiac - lyrical) * sharp;
}

/** Phosphor luminance envelope riding along the traveling ECG wave packet. */
export function ecgPhosphor(offset: number, arousal: number): number {
  if (!Number.isFinite(offset)) return 0;
  const sharp = unit(arousal);
  const coreWidth = 0.055 - 0.022 * sharp;
  const lead = gauss(offset, 0.0, coreWidth);
  // Soft phosphor wake trailing behind the R-peak toward the star (offset < 0)
  const trail = offset < 0 ? Math.exp(offset * 7.5) * 0.45 : 0;
  return Math.min(1, lead * 0.92 + trail);
}

export interface StaffCrossSection3D {
  /** Centerline point of the 5-line staff ribbon in world 3D space. */
  center: CoreVec3;
  /** Normalized transverse direction across the 5 staff lines (from line 1 to line 5). */
  across: CoreVec3;
  /** Actual half-width of the ribbon at this sample (breathes slightly with twist & pulse). */
  halfWidth: number;
  /** Five world-space 3D points for staff lines 0..4 (bottom to top). */
  lines: [CoreVec3, CoreVec3, CoreVec3, CoreVec3, CoreVec3];
  /** Local RGB tint harmonized between warm/cool mood polarity and nearby emotion stars. */
  color: CoreVec3;
  /** Shimmer crest when an incoming ECG wavefront strikes this angular passage. */
  wakeCrest: number;
}

/**
 * Sample a full 5-line musical staff cross-section on one of the 2 counter-braided
 * 3D ribbons at angle `theta ∈ [0, 2π]`.
 *
 * Strictly 2π-periodic in `theta` so every staff ribbon closes seamlessly in 3D.
 */
export function sampleStaffCrossSection3D(
  bandIndex: number,
  theta: number,
  time: number,
  signal: JadeSignal,
  attractors: readonly CoreAttractor3D[],
  beat: number,
  wakeAngle: number,
  wakeOpacity: number,
  reducedMotion: boolean,
): StaffCrossSection3D {
  const spec = STAFF_BAND_SPECS[bandIndex % STAFF_BAND_SPECS.length];
  const t = reducedMotion ? 0 : time;
  const power = unit(signal.power);
  const warm = unit(signal.warm);
  const cool = unit(signal.cool);
  const arousal = Number.isFinite(signal.arousal) ? unit(signal.arousal as number) : 0.45;
  const coex = computeCoexistence(warm, cool, signal.coexistence);

  // Living musical flow along the staff plane + subtle organic sway of the orbital plane.
  const flowSpeed = 0.55 + 0.85 * arousal + 0.25 * power;
  const angle = theta + t * spec.driftSpeed * flowSpeed;
  const rx = spec.rx + (reducedMotion ? 0 : Math.sin(t * 0.22 + spec.seed) * 0.08 * (0.45 + arousal));
  const ry = spec.ry + (reducedMotion ? 0 : Math.cos(t * 0.18 + spec.seed * 1.3) * 0.09 * (0.45 + arousal));
  const rz = spec.rz;

  const baseDir = rotate3([Math.cos(angle), Math.sin(angle), 0], rx, ry, rz);
  const planeNormal = rotate3([0, 0, 1], rx, ry, rz);

  // Organic, non-symmetric musical-ribbon undulation driven by arousal & emotional coexistence.
  // Integer harmonics of `theta` guarantee exact 2π closure with zero rotation seam.
  const speed = 0.65 + 0.90 * arousal;
  const s = spec.seed;
  const braidWave = Math.sin(2 * theta - t * 0.46 * speed + s) * 0.072 * spec.braidSign;
  const w1 = Math.sin(theta + t * 0.39 * speed + s) * (0.036 + 0.028 * power);
  const w2 = Math.cos(2 * theta - t * 0.63 * speed + s * 1.7) * (0.044 + 0.052 * arousal);
  const w3 = Math.sin(3 * theta + t * 1.04 * speed + s * 2.3) * (0.016 + 0.068 * arousal + 0.036 * coex);
  const w5 = Math.cos(5 * theta - t * 1.37 * speed + s * 0.9) * (0.005 + 0.036 * arousal * arousal + 0.020 * coex);
  const liftWave =
    Math.cos(2 * theta - t * 0.46 * speed + s) * 0.092 * spec.braidSign +
    Math.sin(3 * theta + t * 0.84 * speed + s * 1.9) * (0.022 + 0.044 * arousal + 0.030 * coex);

  // Real 3D directional gravitational sculpting & hue resonance from active emotion stars.
  let starPull = 0;
  let normalPull = 0;
  let tintR = 0;
  let tintG = 0;
  let tintB = 0;
  let tintWeight = 0;
  let wakeCrest = 0;
  const wakeWave = Math.cos(wakeAngle);
  const wakeSpread = 0.19 + 0.15 * Math.sin(wakeAngle);

  for (let i = 0; i < attractors.length && i < CONTACT_LIMIT; i++) {
    const a = attractors[i];
    if (!Number.isFinite(a.val) || a.val < 0.10) continue;
    const align = baseDir[0] * a.dir[0] + baseDir[1] * a.dir[1] + baseDir[2] * a.dir[2];
    if (align > 0) {
      const lobe = Math.pow(align, 2.0) * a.val;
      starPull += lobe * 0.165;
      const nAlign = planeNormal[0] * a.dir[0] + planeNormal[1] * a.dir[1] + planeNormal[2] * a.dir[2];
      normalPull += nAlign * lobe * 0.085;
      const colorInfluence = Math.pow(align, 1.6) * a.val;
      tintR += a.rgb[0] * colorInfluence;
      tintG += a.rgb[1] * colorInfluence;
      tintB += a.rgb[2] * colorInfluence;
      tintWeight += colorInfluence;
    } else {
      starPull -= Math.pow(-align, 2.0) * a.val * 0.040;
    }

    if (wakeOpacity > 0.001 && a.val >= 0.30) {
      const delta = Math.abs(align - wakeWave);
      if (delta < wakeSpread) {
        const band = 1 - delta / wakeSpread;
        wakeCrest = Math.max(wakeCrest, band * band * a.val * wakeOpacity);
      }
    }
  }

  starPull = Math.max(-0.075, Math.min(0.20, starPull));
  normalPull = Math.max(-0.11, Math.min(0.11, normalPull));

  // Heartbeat breath: subtle phase counterpoint between treble and bass staves.
  const breathScale = reducedMotion
    ? 1
    : 1 +
      beat * (0.056 + bandIndex * 0.012) +
      0.015 * Math.sin(t * 1.18 - spec.phaseLag * TAU);

  const radialFactor = Math.max(0.76, Math.min(1.28, 1 + braidWave + w1 + w2 + w3 + w5 + starPull));
  const r = spec.baseRadius * breathScale * radialFactor;
  const liftAmt = spec.baseRadius * (liftWave + normalPull);

  const center: CoreVec3 = [
    baseDir[0] * r + planeNormal[0] * liftAmt,
    baseDir[1] * r + planeNormal[1] * liftAmt,
    baseDir[2] * r + planeNormal[2] * liftAmt,
  ];

  // Calligraphic ribbon cross-section direction: gently twists between radial outward
  // and orbital normal so the 5 parallel staves turn gracefully like silk sheet music in 3D.
  const twistAngle = 0.52 * Math.sin(2 * theta - t * 0.34 * speed + s * 1.1) + 0.28 * spec.braidSign;
  const ct = Math.cos(twistAngle);
  const st = Math.sin(twistAngle);
  let ax = baseDir[0] * ct + planeNormal[0] * st;
  let ay = baseDir[1] * ct + planeNormal[1] * st;
  let az = baseDir[2] * ct + planeNormal[2] * st;
  const aLen = Math.hypot(ax, ay, az) || 1;
  ax /= aLen;
  ay /= aLen;
  az /= aLen;
  const across: CoreVec3 = [ax, ay, az];

  // Ribbon width breathes gently with heartbeat & shimmers slightly wider on ECG impact.
  const halfWidth =
    spec.bandHalfWidth *
    (0.92 + 0.14 * Math.abs(Math.cos(2 * theta - t * 0.42 + s))) *
    (1 + (reducedMotion ? 0 : beat * 0.08 + wakeCrest * 0.10));

  // Build the exact 5 evenly spaced staff lines (-1, -0.5, 0, +0.5, +1).
  // Subtle micro-pluck tremor on ECG wave impact gives tactile chord resonance.
  const pluck = reducedMotion ? 0 : wakeCrest * 0.008 * Math.sin(theta * 9 + t * 14);
  const makeLine = (normOff: number): CoreVec3 => {
    const d = normOff * halfWidth + pluck * (1 - Math.abs(normOff) * 0.4);
    return [center[0] + ax * d, center[1] + ay * d, center[2] + az * d];
  };
  const lines: [CoreVec3, CoreVec3, CoreVec3, CoreVec3, CoreVec3] = [
    makeLine(-1.0),
    makeLine(-0.5),
    makeLine(0.0),
    makeLine(0.5),
    makeLine(1.0),
  ];

  // Harmonize warm gold & moonlit cyan with local emotion star tint.
  const mass = warm + cool;
  const share = mass > 1e-5 ? warm / mass : 0.5;
  const chroma = Math.min(1, Math.max(0, (mass - 0.015) / 0.24));
  const posShift = 0.24 * baseDir[0] + 0.14 * Math.sin(2 * theta - t * 0.36) + 0.24 * spec.polarityBias;
  const ratio = unit(share + coex * posShift);

  const cyan: CoreVec3 = [
    0.20 + 0.18 * (0.5 + 0.5 * Math.sin(theta * 2 + t * 0.4 + s)),
    0.68 + 0.24 * (0.5 + 0.5 * Math.cos(theta - t * 0.3 + s)),
    0.96,
  ];
  const gold: CoreVec3 = [
    0.99,
    0.60 + 0.24 * (0.5 + 0.5 * Math.cos(theta * 2 - t * 0.35 - s)),
    0.24 + 0.22 * (0.5 + 0.5 * Math.sin(theta + t * 0.28)),
  ];
  const neutral: CoreVec3 = [0.42, 0.78, 0.85];

  const baseR = neutral[0] + (cyan[0] + (gold[0] - cyan[0]) * ratio - neutral[0]) * chroma;
  const baseG = neutral[1] + (cyan[1] + (gold[1] - cyan[1]) * ratio - neutral[1]) * chroma;
  const baseB = neutral[2] + (cyan[2] + (gold[2] - cyan[2]) * ratio - neutral[2]) * chroma;

  let finalR = baseR;
  let finalG = baseG;
  let finalB = baseB;
  if (tintWeight > 0.02) {
    const mixK = Math.min(0.60, tintWeight * 0.65);
    finalR = baseR + (tintR / tintWeight - baseR) * mixK;
    finalG = baseG + (tintG / tintWeight - baseG) * mixK;
    finalB = baseB + (tintB / tintWeight - baseB) * mixK;
  }

  return {
    center,
    across,
    halfWidth,
    lines,
    color: [unit(finalR), unit(finalG), unit(finalB)],
    wakeCrest,
  };
}

export interface CoreStrandSample3D {
  pos: CoreVec3;
  color: CoreVec3;
  wakeCrest: number;
}

/** Sample the centerline of a staff ribbon (compatible helper for tests). */
export function sampleCoreStrandPoint3D(
  bandIndex: number,
  theta: number,
  time: number,
  signal: JadeSignal,
  attractors: readonly CoreAttractor3D[],
  beat: number,
  wakeAngle: number,
  wakeOpacity: number,
  reducedMotion: boolean,
): CoreStrandSample3D {
  const sec = sampleStaffCrossSection3D(
    bandIndex,
    theta,
    time,
    signal,
    attractors,
    beat,
    wakeAngle,
    wakeOpacity,
    reducedMotion,
  );
  return { pos: sec.center, color: sec.color, wakeCrest: sec.wakeCrest };
}

/**
 * Breathing Nebula Mist shader — ZERO opaque black disc.
 *
 * Uses soft additive blending (`gl.blendFunc(gl.SRC_ALPHA, gl.ONE)`) with restrained
 * opacity (<= 0.34) and true 3D camera-rotated spherical wisps (`uCamBasis`), so
 * dragging the armillary smoothly rotates the nebula cloud parallax in 3D space.
 */
export const JADE_VERTEX_SHADER = `
  attribute vec2 aCorner;
  uniform vec2 uScale;
  varying mediump vec2 vPlane;
  void main() {
    vPlane = aCorner * 1.38;
    gl_Position = vec4(aCorner * uScale, 0.0, 1.0);
  }
`;

export const JADE_FRAGMENT_SHADER = `
  #ifdef GL_FRAGMENT_PRECISION_HIGH
  precision highp float;
  #else
  precision mediump float;
  #endif
  varying mediump vec2 vPlane;
  uniform vec4 uLife;
  uniform vec4 uField;
  uniform vec2 uWake;
  uniform mat3 uCamBasis;
  uniform vec4 uAttractors[6];
  uniform vec3 uAttrColors[6];

  float wispNoise(vec3 p, float t) {
    float n1 = sin(p.x * 2.7 + t * 0.31) * cos(p.y * 2.4 - t * 0.27) * sin(p.z * 2.9 + t * 0.23);
    float n2 = cos((p.x + p.y) * 3.8 - t * 0.42) * sin((p.y - p.z) * 3.5 + t * 0.36);
    float n3 = sin((p.z - p.x) * 5.2 + t * 0.51) * 0.5;
    return 0.5 + 0.28 * n1 + 0.16 * n2 + 0.08 * n3;
  }

  void main() {
    float r = length(vPlane);
    if (r > 1.34) discard;

    float beat = uLife.x;
    float warm = uLife.y;
    float cool = uLife.z;
    float power = uLife.w;
    float time = uField.x;
    float arousal = uField.y;
    float coex = uField.z;
    float drift = uField.w;

    // Lift plane point onto a soft 3D spherical dome and rotate into world space.
    float breath = 1.0 + 0.065 * beat + drift;
    vec2 q = vPlane / breath;
    float qr = length(q);
    float zLift = sqrt(max(0.04, 1.0 - min(0.96, qr * qr * 0.62)));
    vec3 worldDir = normalize(uCamBasis * vec3(q.x, q.y, zLift));

    // Two domain-warped 3D mist layers for silky cosmic gauze (never flat circle).
    float flowT = time * (0.65 + 0.75 * arousal);
    vec3 warp = vec3(
      sin(worldDir.y * 3.1 + flowT * 0.34),
      cos(worldDir.z * 3.3 - flowT * 0.29),
      sin(worldDir.x * 2.9 + flowT * 0.38)
    ) * (0.24 + 0.14 * coex);
    float wispA = wispNoise(worldDir * 1.65 + warp, flowT);
    float wispB = wispNoise(worldDir * 2.85 - warp * 0.85, -flowT * 0.8);
    float cloud = smoothstep(0.24, 0.86, wispA * 0.62 + wispB * 0.38);

    // Directional mist bloom & local hue resonance from active 3D emotion stars.
    float starBloom = 0.0;
    float wakeGlow = 0.0;
    vec3 starTint = vec3(0.0);
    float starTintW = 0.0;
    float wakeCos = cos(uWake.x);
    float wakeBand = 0.18 + 0.16 * sin(uWake.x);

    for (int i = 0; i < 6; i++) {
      vec4 att = uAttractors[i];
      if (att.w > 0.05) {
        float align = dot(worldDir, att.xyz);
        if (align > 0.0) {
          float lobe = pow(align, 2.2) * att.w;
          starBloom += lobe * 0.34;
          starTint += uAttrColors[i] * lobe;
          starTintW += lobe;
        }
        if (uWake.y > 0.001 && att.w >= 0.30) {
          float d = abs(align - wakeCos);
          wakeGlow = max(wakeGlow, (1.0 - smoothstep(0.0, wakeBand, d)) * att.w);
        }
      }
    }
    wakeGlow *= uWake.y;

    // Restrained warm/cool/celadon nebula palette — translucent and serene.
    float mass = warm + cool;
    float share = warm / max(mass, 0.00001);
    float chroma = smoothstep(0.015, 0.24, mass);
    float hueMix = clamp(share + coex * (0.28 * worldDir.x + 0.16 * (wispA - 0.5)), 0.0, 1.0);

    vec3 coolMist = mix(vec3(0.14, 0.42, 0.84), vec3(0.32, 0.82, 0.92), wispB);
    vec3 warmMist = mix(vec3(0.88, 0.44, 0.22), vec3(0.98, 0.78, 0.44), wispA);
    vec3 celadonMist = mix(vec3(0.24, 0.58, 0.72), vec3(0.46, 0.82, 0.80), wispA);
    vec3 mistColor = mix(celadonMist, mix(coolMist, warmMist, smoothstep(0.08, 0.92, hueMix)), chroma);

    if (starTintW > 0.02) {
      mistColor = mix(mistColor, starTint / starTintW, min(0.55, starTintW * 0.65));
    }

    // Soft velvety radial falloff: gentle inner breath, airy wispy veil, zero white burnout.
    float outerFade = 1.0 - smoothstep(0.68, 1.24, qr);
    float bodyEnvelope = exp(-qr * qr * 2.15) * outerFade;
    float silkRing = exp(-pow((qr - 0.44) * 2.6, 2.0)) * outerFade;
    float innerHeart = exp(-qr * qr * 7.8) * (0.10 + 0.06 * beat + 0.05 * power);

    float mistAlpha =
      bodyEnvelope * (0.070 + 0.135 * cloud + min(0.09, starBloom * 0.34)) +
      silkRing * (0.042 + 0.060 * cloud) +
      innerHeart;
    mistAlpha *= (0.76 + 0.24 * power + 0.12 * beat);

    // Subtle pearlescent ripple when a tether wavefront arrives.
    float wakeShell = exp(-pow((qr - 0.56) * 3.1, 2.0)) * wakeGlow * 0.24;
    vec3 finalColor = mix(mistColor, vec3(0.88, 0.96, 1.0), clamp(wakeShell * 1.4, 0.0, 0.42));
    float finalAlpha = clamp(mistAlpha + wakeShell, 0.0, 0.34);

    gl_FragColor = vec4(finalColor, finalAlpha);
  }
`;

/** The caller owns the linked program; this pass owns only its static quad. */
export function createJadePass(gl: WebGLRenderingContext, program: WebGLProgram) {
  const quad = gl.createBuffer();
  if (!quad) return null;
  const corner = gl.getAttribLocation(program, "aCorner");
  const scale = gl.getUniformLocation(program, "uScale");
  const life = gl.getUniformLocation(program, "uLife");
  const field = gl.getUniformLocation(program, "uField");
  const wake = gl.getUniformLocation(program, "uWake");
  const camBasis = gl.getUniformLocation(program, "uCamBasis");
  const attractors = gl.getUniformLocation(program, "uAttractors[0]");
  const attrColors = gl.getUniformLocation(program, "uAttrColors[0]");
  if (
    corner < 0 ||
    scale === null ||
    life === null ||
    field === null ||
    wake === null ||
    camBasis === null ||
    attractors === null ||
    attrColors === null
  ) {
    gl.deleteBuffer(quad);
    return null;
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

  return {
    draw(frame: JadeFrame) {
      if (frame.radius <= 0 || frame.width <= 0 || frame.height <= 0) return;
      gl.useProgram(program);
      // Pure translucent additive mist: zero opaque black occlusion, zero white burnout.
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      gl.enableVertexAttribArray(corner);
      gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
      const extent = frame.radius * JADE_EXTENT * 2;
      gl.uniform2f(scale, extent / frame.width, extent / frame.height);
      gl.uniform4f(life, frame.beat, frame.warm, frame.cool, frame.power);
      gl.uniform4f(
        field,
        frame.time,
        frame.arousal,
        frame.coexistence,
        0.014 * Math.sin(frame.time * 1.12),
      );
      gl.uniform2f(wake, frame.wakeAngle, frame.wakeOpacity);
      gl.uniformMatrix3fv(camBasis, false, frame.camBasis);
      gl.uniform4fv(attractors, frame.attractors3D);
      gl.uniform3fv(attrColors, frame.attractorColors);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.disableVertexAttribArray(corner);
    },
    dispose() {
      gl.deleteBuffer(quad);
    },
  };
}

export type JadePass = NonNullable<ReturnType<typeof createJadePass>>;

/**
 * Legacy-compatible 2D sample helper projecting one of the 5 staff lines on either
 * the treble (side > 0) or bass (side < 0) ribbon.
 */
export function jadeStrandPoint(
  angle: number,
  time: number,
  side: number,
  offset: number,
): [number, number] {
  const bandIdx = side > 0 ? 0 : 1;
  const sec = sampleStaffCrossSection3D(
    bandIdx,
    angle,
    time,
    { warm: 0.4, cool: 0.4, power: 0.65, arousal: 0.5 },
    [],
    0,
    0,
    0,
    false,
  );
  const clampedOff = Math.max(-1, Math.min(1, offset));
  const d = clampedOff * sec.halfWidth;
  return [
    (sec.center[0] + sec.across[0] * d) / JADE_RADIUS,
    (sec.center[1] + sec.across[1] * d) / JADE_RADIUS,
  ];
}

/**
 * Canvas2D translucent breathing nebula mist fallback (zero opaque black disc).
 * The 3D dual 5-line musical staves are drawn around it by ArmillaryEngine.renderCanvas2D
 * using the exact same back-half -> mist -> front-half volumetric layering as WebGL.
 */
export function renderJadeCanvas(ctx: CanvasRenderingContext2D, frame: JadeFrame) {
  const { radius, time, beat, warm, cool, power, arousal } = frame;
  if (radius <= 0) return;
  const breath = 1 + 0.065 * beat + 0.014 * Math.sin(time * 1.12);
  const size = radius * breath;
  const mass = warm + cool;
  const share = mass > 1e-6 ? warm / mass : 0.5;
  const chroma = unit((mass - 0.015) / 0.24);
  const lerp = (a: number, b: number, f: number) => a + (b - a) * f;

  function mistRgba(bias: number, alpha: number): string {
    const t = unit(share + bias * frame.coexistence);
    const r = Math.round(lerp(96, lerp(62, 246, t), chroma));
    const g = Math.round(lerp(186, lerp(176, 166, t), chroma));
    const b = Math.round(lerp(202, lerp(236, 98, t), chroma));
    return `rgba(${r},${g},${b},${Math.max(0, Math.min(0.34, alpha)).toFixed(3)})`;
  }

  ctx.save();
  ctx.translate(frame.width * 0.5, frame.height * 0.5);
  ctx.globalCompositeOperation = "lighter";

  const coreAlpha = 0.13 + 0.07 * power + 0.05 * beat;
  const coreGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, size * 1.18);
  coreGrad.addColorStop(0, mistRgba(0, coreAlpha));
  coreGrad.addColorStop(0.45, mistRgba(0.18, coreAlpha * 0.58));
  coreGrad.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = coreGrad;
  ctx.beginPath();
  ctx.arc(0, 0, size * 1.18, 0, TAU);
  ctx.fill();

  const driftRate = 0.28 + 0.32 * arousal;
  const camYawX = frame.camBasis[0] * 0.26;
  const camPitchY = frame.camBasis[5] * 0.22;
  const lobes: Array<{ dx: number; dy: number; r: number; bias: number; a: number }> = [
    {
      dx: (Math.cos(time * driftRate + 0.4) * 0.24 + camYawX) * size,
      dy: (Math.sin(time * driftRate * 0.8 + 0.9) * 0.20 + camPitchY) * size,
      r: size * 0.88,
      bias: 0.36,
      a: 0.10 + 0.05 * power,
    },
    {
      dx: (-Math.cos(time * driftRate * 0.72 + 2.1) * 0.26 - camYawX * 0.8) * size,
      dy: (-Math.sin(time * driftRate * 0.91 + 1.4) * 0.22 - camPitchY * 0.7) * size,
      r: size * 0.82,
      bias: -0.36,
      a: 0.095 + 0.05 * power,
    },
  ];
  for (const lobe of lobes) {
    const g = ctx.createRadialGradient(lobe.dx, lobe.dy, 0, lobe.dx, lobe.dy, lobe.r);
    g.addColorStop(0, mistRgba(lobe.bias, lobe.a));
    g.addColorStop(0.55, mistRgba(lobe.bias * 0.5, lobe.a * 0.4));
    g.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(lobe.dx, lobe.dy, lobe.r, 0, TAU);
    ctx.fill();
  }

  if (frame.wakeOpacity > 0.001) {
    for (let i = 0; i < frame.contacts.length; i += 3) {
      const strength = frame.contacts[i + 2];
      if (strength <= 0) continue;
      const cx = frame.contacts[i] * size * 0.46;
      const cy = frame.contacts[i + 1] * size * 0.46;
      const wg = ctx.createRadialGradient(cx, cy, 0, cx, cy, size * 0.72);
      wg.addColorStop(0, `rgba(216,245,250,${(frame.wakeOpacity * strength * 0.22).toFixed(3)})`);
      wg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = wg;
      ctx.beginPath();
      ctx.arc(cx, cy, size * 0.72, 0, TAU);
      ctx.fill();
    }
  }
  ctx.restore();
}
