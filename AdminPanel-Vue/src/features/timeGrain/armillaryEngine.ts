/**
 * P20 3D Holographic Oriental Armillary Engine
 * Zero external dependencies: native WebGL (WebGL1/2) with custom Fresnel & additive shaders,
 * smooth gyroscope inertia, spring return, pluckable 3D tension gravity strings,
 * and automatic 2D Canvas 3D-projected fallback sharing the exact same 3D projection math.
 */
import type { MoodTensionPair } from "@/api/timeGrain";
import { astrolabeHoursTo, astrolabeValAt, type AstrolabeStarItem } from "./timeGrainShared";
import {
  JADE_RADIUS, STAFF_BAND_SPECS, STAFF_LINES_PER_BAND, TETHER_END_RADIUS, TETHER_PHASE_LEAD,
  JADE_VERTEX_SHADER, JADE_FRAGMENT_SHADER,
  createJadePass, ecgPhosphor, ecgWaveform, jadeRadiusPx, makeJadeFrame,
  renderJadeCanvas, sampleStaffCrossSection3D,
  type CoreAttractor3D, type JadeFrame, type JadePass,
} from "./jadeCore";
export interface ProjectedStar {
  id: string;
  label: string;
  reason: string;
  color: string;
  val: number;
  pct: number;
  halfLifeH: number;
  zAxis: number;
  axisTag: string;
  x: number;
  y: number;
  depth: number;
  radiusPx: number;
  onRight: boolean;
  isFocus: boolean;
  stage: "active" | "echo" | "faded";
}

export interface ProjectedAxisPole {
  id: string;
  label: string;
  color: string;
  x: number;
  y: number;
  opacity: number;
  depth: number;
}

export interface ProjectedTensionMid {
  key: string;
  fromId: string;
  toId: string;
  fromLabel: string;
  toLabel: string;
  x: number;
  y: number;
  strength: number;
  isShySweet: boolean;
  vibration: number;
}

export interface ArmillaryFramePayload {
  stars: ProjectedStar[];
  tensions: ProjectedTensionMid[];
  axes: ProjectedAxisPole[];
  hoveredTensionKey: string | null;
  engine: "webgl" | "canvas2d";
  coreLabelOffset: number;
}

export interface ArmillaryStateInput {
  stars: AstrolabeStarItem[];
  tensionPairs: MoodTensionPair[];
  hours: number;
  focusId: string | null;
  hoveredId: string | null;
  leadColor: string;
  warmthHint: string;
  active: boolean;
  lockView: boolean;
}

type Vec3 = [number, number, number];
type Rgba = [number, number, number, number];

// Home view: reveal the upper orbital surface and the depth of the meridian.
const BASE_YAW = 0.36;
const BASE_PITCH = 0.43;

const AXIS_POLES_DEF: Array<{ id: string; label: string; pos: Vec3; color: string }> = [
  { id: "px", label: "暖意", pos: [1.34, 0, 0], color: "#fbbf24" },
  { id: "nx", label: "冷涩", pos: [-1.34, 0, 0], color: "#38bdf8" },
  { id: "py", label: "跃动", pos: [0, 1.24, 0], color: "#fda4af" },
  { id: "ny", label: "沉静", pos: [0, -1.24, 0], color: "#5eead4" },
  { id: "pz", label: "牵系", pos: [0, 0, 1.28], color: "#fde68a" },
  { id: "nz", label: "独思", pos: [0, 0, -1.28], color: "#818cf8" },
];

function hexToRgb01(hex: string): [number, number, number] {
  const clean = String(hex || "#f59e0b").replace("#", "");
  const n = parseInt(clean.length === 3 ? clean.replace(/(.)/g, "$1$1") : clean, 16);
  if (!Number.isFinite(n)) return [0.96, 0.62, 0.04];
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function rgbCss(rgb: [number, number, number], a: number): string {
  return `rgba(${Math.round(rgb[0] * 255)},${Math.round(rgb[1] * 255)},${Math.round(rgb[2] * 255)},${a})`;
}

function mulMat4(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function perspectiveMat4(fovRad: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovRad / 2);
  const nf = 1 / (near - far);
  const m = new Float32Array(16);
  m[0] = f / Math.max(0.2, aspect);
  m[5] = f;
  m[10] = (far + near) * nf;
  m[11] = -1;
  m[14] = 2 * far * near * nf;
  return m;
}

function rotXMat4(a: number): Float32Array {
  const c = Math.cos(a);
  const s = Math.sin(a);
  const m = new Float32Array(16);
  m[0] = 1; m[5] = c; m[6] = s; m[9] = -s; m[10] = c; m[15] = 1;
  return m;
}

function rotYMat4(a: number): Float32Array {
  const c = Math.cos(a);
  const s = Math.sin(a);
  const m = new Float32Array(16);
  m[0] = c; m[2] = -s; m[5] = 1; m[8] = s; m[10] = c; m[15] = 1;
  return m;
}

function transMat4(x: number, y: number, z: number): Float32Array {
  const m = new Float32Array(16);
  m[0] = 1; m[5] = 1; m[10] = 1; m[15] = 1;
  m[12] = x; m[13] = y; m[14] = z;
  return m;
}

function projectPoint(p: Vec3, mvp: Float32Array, w: number, h: number): { x: number; y: number; z: number; scale: number; visible: boolean } {
  const x = mvp[0] * p[0] + mvp[4] * p[1] + mvp[8] * p[2] + mvp[12];
  const y = mvp[1] * p[0] + mvp[5] * p[1] + mvp[9] * p[2] + mvp[13];
  const z = mvp[2] * p[0] + mvp[6] * p[1] + mvp[10] * p[2] + mvp[14];
  const cw = mvp[3] * p[0] + mvp[7] * p[1] + mvp[11] * p[2] + mvp[15];
  if (cw <= 0.05) return { x: -999, y: -999, z: 99, scale: 0, visible: false };
  const ndcX = x / cw;
  const ndcY = y / cw;
  return {
    x: (ndcX * 0.5 + 0.5) * w,
    y: (-ndcY * 0.5 + 0.5) * h,
    z: z / cw,
    scale: Math.max(0.4, Math.min(2.4, 3.6 / cw)),
    visible: ndcX >= -1.25 && ndcX <= 1.25 && ndcY >= -1.25 && ndcY <= 1.25,
  };
}

function rotateVec(p: Vec3, rx: number, ry: number, rz: number): Vec3 {
  let [x, y, z] = p;
  if (rz) {
    const cz = Math.cos(rz), sz = Math.sin(rz);
    const nx = x * cz - y * sz;
    const ny = x * sz + y * cz;
    x = nx; y = ny;
  }
  if (rx) {
    const cx = Math.cos(rx), sx = Math.sin(rx);
    const ny = y * cx - z * sx;
    const nz = y * sx + z * cx;
    y = ny; z = nz;
  }
  if (ry) {
    const cy = Math.cos(ry), sy = Math.sin(ry);
    const nx = x * cy + z * sy;
    const nz = -x * sy + z * cy;
    x = nx; z = nz;
  }
  return [x, y, z];
}

// Position is data, not decoration. A neutral coordinate must stay neutral.
export function computeResolvedDirs(stars: AstrolabeStarItem[]): Map<string, Vec3> {
  const dirs = new Map<string, Vec3>();
  for (const star of stars) {
    const x = Number.isFinite(star.valence) ? star.valence : 0;
    const y = Number.isFinite(star.arousal) ? (star.arousal - 0.5) * 1.72 : 0;
    const z = Number.isFinite(star.zAxis) ? star.zAxis : 0;
    const len = Math.hypot(x, y, z);
    dirs.set(star.id, len > 1e-6 ? [x / len, y / len, z / len] : [0, 0, 0]);
  }
  return dirs;
}

export function starPos3DFromDir(dir: Vec3, star: AstrolabeStarItem, hours: number): { pos: Vec3; val: number; r: number } {
  const val = astrolabeValAt(star, hours);
  const r = 0.36 + (1 - val) * 0.66;
  return { pos: [dir[0] * r, dir[1] * r, dir[2] * r], val, r };
}

// Visual heartbeat only. It does not change the persisted mood or the scheduler.
export function readCoreSignal(stars: AstrolabeStarItem[], hours: number) {
  let total = 0, arousal = 0, warm = 0, cool = 0, quiet = 1, peak = 0;
  for (const star of stars) {
    const v = astrolabeValAt(star, hours);
    if (!Number.isFinite(v) || v <= 0) continue;
    const a = Number.isFinite(star.arousal) ? Math.max(0, Math.min(1, star.arousal)) : 0;
    const polarity = Number.isFinite(star.valence) ? Math.max(-1, Math.min(1, star.valence)) : 0;
    total += v;
    arousal += v * a;
    warm += v * Math.max(0, polarity);
    cool += v * Math.max(0, -polarity);
    quiet *= 1 - v;
    peak = Math.max(peak, v);
  }
  const weight = Math.max(total, 1e-6);
  const wNorm = warm / weight;
  const cNorm = cool / weight;
  const mass = wNorm + cNorm;
  const share = mass > 1e-6 ? wNorm / mass : 0.5;
  return {
    power: 1 - quiet,
    rate: 0.52 + Math.sqrt(peak) * (0.22 + 0.98 * arousal / weight),
    warm: wNorm,
    cool: cNorm,
    arousal: total > 1e-6 ? arousal / weight : 0,
    coexistence: mass > 1e-6 ? Math.max(0, Math.min(1, 4 * share * (1 - share) * Math.min(1, mass / 0.28))) : 0,
  };
}

function softPeak(d: number, width: number): number {
  return Math.exp(-(d * d) / (width * width));
}

export function systole(phase: number): number {
  return softPeak(phase - 0.15, 0.052) + 0.52 * softPeak(phase - 0.335, 0.066)
    - 0.13 * softPeak(phase - 0.064, 0.032) - 0.08 * softPeak(phase - 0.246, 0.038);
}

// A narrow wavefront followed by a softer luminous wake, with a quiet interval.
export function travelingPulse(u: number, phase: number): number {
  const d = phase * 1.65 - 0.15 - u;
  return softPeak(d, 0.085) * 0.78 + softPeak(d - 0.115, 0.17) * 0.42;
}

function compileShader(gl: WebGLRenderingContext, type: number, src: string): WebGLShader | null {
  const sh = gl.createShader(type);
  if (!sh) return null;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    gl.deleteShader(sh);
    return null;
  }
  return sh;
}

function makeProgram(gl: WebGLRenderingContext, vsSrc: string, fsSrc: string): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) return null;
  const p = gl.createProgram();
  if (!p) return null;
  gl.attachShader(p, vs);
  gl.attachShader(p, fs);
  gl.linkProgram(p);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    gl.deleteProgram(p);
    return null;
  }
  return p;
}

// 96 deterministic ambient starfield points in a hollow spherical shell
const FIELD_STARS: Array<{ pos: Vec3; size: number; phase: number; color: [number, number, number] }> = Array.from(
  { length: 96 },
  (_, i) => {
    const u = ((i * 73.137 + 19.3) % 100) / 100;
    const v = ((i * 41.779 + 31.7) % 100) / 100;
    const theta = u * Math.PI * 2;
    const phi = Math.acos(2 * v - 1);
    const radius = 1.65 + (i % 7) * 0.24;
    const color: [number, number, number] = i % 5 === 0
      ? [0.99, 0.90, 0.54]
      : i % 3 === 0
        ? [0.65, 0.95, 0.99]
        : [0.85, 0.89, 0.96];
    return {
      pos: [
        radius * Math.sin(phi) * Math.cos(theta),
        radius * Math.cos(phi) * 0.72,
        radius * Math.sin(phi) * Math.sin(theta) - 0.6,
      ],
      size: 1.6 + (i % 4) * 0.9,
      phase: i * 1.37,
      color,
    };
  },
);

/**
 * Invert perspective along a radial segment. A world-space fraction is not
 * a screen-space fraction when the star sits in front of or behind the origin.
 * Returning a scale on the original ray preserves the true emotional axes.
 */
export function tetherRayScale(fraction: number, originW: number, starW: number): number {
  const q = Math.min(1, Math.max(0, fraction));
  const denominator = (1 - q) * starW + q * originW;
  if (!Number.isFinite(denominator) || denominator <= 1e-6) return 0;
  return q * originW / denominator;
}

export class ArmillaryEngine {
  private canvas: HTMLCanvasElement;
  private onProject: (payload: ArmillaryFramePayload) => void;
  private gl: WebGLRenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private engineMode: "webgl" | "canvas2d" = "canvas2d";

  // WebGL resources
  private lineProg: WebGLProgram | null = null;
  private meshProg: WebGLProgram | null = null;
  private pointProg: WebGLProgram | null = null;
  private coreProg: WebGLProgram | null = null;
  private dynPosBuf: WebGLBuffer | null = null;
  private dynColBuf: WebGLBuffer | null = null;
  private dynSizeBuf: WebGLBuffer | null = null;
  private jadePass: JadePass | null = null;
  private fallbackLayer: HTMLCanvasElement | null = null;

  // Dynamic state
  private state: ArmillaryStateInput = {
    stars: [],
    tensionPairs: [],
    hours: 0,
    focusId: null,
    hoveredId: null,
    leadColor: "#f59e0b",
    warmthHint: "warm",
    active: true,
    lockView: false,
  };

  // Camera & physics
  private yaw = BASE_YAW;
  private pitch = BASE_PITCH;
  private velYaw = 0;
  private velPitch = 0;
  private parallaxX = 0;
  private parallaxY = 0;
  private targetParallaxX = 0;
  private targetParallaxY = 0;
  private zoom = 1.0;
  private targetZoom = 1.0;
  private dragging = false;
  private lastDragX = 0;
  private lastDragY = 0;
  private lastInteractMs = 0;

  // Playability impulses & arc hit testing
  private pluckedStrings = new Map<string, number>();
  private tensionArcSamples = new Map<string, { fromId: string; toId: string; pts: Array<{ x: number; y: number }> }>();
  private hoveredTensionKey: string | null = null;
  private shockwaveTime = -10;
  private handoverFlash = 0;

  // Viewport & loop control
  private width = 760;
  private height = 410;
  private dpr = 1;
  private animTime = 0;
  private heartPhase = 0;
  private coreBeat = 0;
  private coreSignal = readCoreSignal([], 0);
  private lastTs = 0;
  private raf = 0;
  private visible = true;
  private pageVisible = true;
  private disposed = false;
  private reduceMotion = false;
  private resizeObs: ResizeObserver | null = null;
  private intersectObs: IntersectionObserver | null = null;

  constructor(canvas: HTMLCanvasElement, onProject: (payload: ArmillaryFramePayload) => void) {
    this.canvas = canvas;
    this.onProject = onProject;
    this.reduceMotion = typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false;
    this.initRenderer();
    this.bindObservers();
    this.resize();
    this.startLoop();
  }

  private initRenderer() {
    let gl: WebGLRenderingContext | null = null;
    try {
      const options: WebGLContextAttributes = { antialias: true, alpha: true, powerPreference: 'low-power' };
      gl = this.canvas.getContext('webgl2', options) || this.canvas.getContext('webgl', options);
      if (gl && this.setupWebGL(gl)) {
        this.gl = gl;
        this.engineMode = 'webgl';
        return;
      }
    } catch {
      // A driver may reject program creation even when it exposes a context.
    }
    if (gl) {
      this.releaseWebGL(gl);
      // A canvas is permanently bound to its first successful context type.
      // Keep the Vue-owned canvas for events and overlay an inert 2D surface.
      const layer = this.canvas.cloneNode(false) as HTMLCanvasElement;
      layer.removeAttribute('id');
      layer.removeAttribute('aria-label');
      layer.setAttribute('aria-hidden', 'true');
      layer.tabIndex = -1;
      Object.assign(layer.style, {
        position: 'absolute', inset: '0', width: '100%', height: '100%', pointerEvents: 'none',
      });
      this.canvas.insertAdjacentElement('afterend', layer);
      this.fallbackLayer = layer;
      this.ctx2d = layer.getContext('2d');
    } else {
      this.ctx2d = this.canvas.getContext('2d');
    }
    this.engineMode = 'canvas2d';
  }

  private releaseWebGL(gl: WebGLRenderingContext) {
    this.jadePass?.dispose();
    this.jadePass = null;
    [this.dynPosBuf, this.dynColBuf, this.dynSizeBuf].forEach((b) => {
      if (b) gl.deleteBuffer(b);
    });
    [this.lineProg, this.meshProg, this.pointProg, this.coreProg].forEach((p) => {
      if (p) gl.deleteProgram(p);
    });
    this.dynPosBuf = this.dynColBuf = this.dynSizeBuf = null;
    this.lineProg = this.meshProg = this.pointProg = this.coreProg = null;
  }

  private setupWebGL(gl: WebGLRenderingContext): boolean {
    const lineVS = `
      attribute vec3 aPos;
      attribute vec4 aCol;
      uniform mat4 uMvp;
      varying vec4 vCol;
      void main() {
        vCol = aCol;
        gl_Position = uMvp * vec4(aPos, 1.0);
      }`;
    const lineFS = `
      precision mediump float;
      varying vec4 vCol;
      void main() { gl_FragColor = vCol; }`;

    const pointVS = `
      attribute vec3 aPos;
      attribute vec4 aCol;
      attribute float aSize;
      uniform mat4 uMvp;
      uniform float uDpr;
      varying vec4 vCol;
      void main() {
        vCol = aCol;
        vec4 mv = uMvp * vec4(aPos, 1.0);
        gl_Position = mv;
        gl_PointSize = clamp(aSize * uDpr * (3.6 / max(1.2, mv.w)), 2.0, 96.0);
      }`;
    const pointFS = `
      precision mediump float;
      varying vec4 vCol;
      void main() {
        vec2 uv = gl_PointCoord - 0.5;
        float d = length(uv) * 2.0;
        if (d > 1.0) discard;
        float core = exp(-d * d * 7.5);
        float halo = pow(max(0.0, 1.0 - d), 2.4);
        vec3 col = mix(vCol.rgb, vec3(1.0), core * 0.65);
        gl_FragColor = vec4(col, vCol.a * (core * 0.92 + halo * 0.58));
      }`;

    // A single camera-facing analytic pass replaces the solid sphere and
    // the two additive origin sprites. All temporal inputs come from this engine.
    this.lineProg = makeProgram(gl, lineVS, lineFS);
    this.meshProg = makeProgram(gl, lineVS, lineFS);
    this.pointProg = makeProgram(gl, pointVS, pointFS);
    this.coreProg = makeProgram(gl, JADE_VERTEX_SHADER, JADE_FRAGMENT_SHADER);
    if (!this.lineProg || !this.meshProg || !this.pointProg || !this.coreProg) return false;

    this.dynPosBuf = gl.createBuffer();
    this.dynColBuf = gl.createBuffer();
    this.dynSizeBuf = gl.createBuffer();

    if (!this.dynPosBuf || !this.dynColBuf || !this.dynSizeBuf) return false;
    this.jadePass = createJadePass(gl, this.coreProg);
    if (!this.jadePass) return false;

    gl.enable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    return true;
  }

  private onVisibilityChange = () => {
    this.pageVisible = !document.hidden;
    if (this.pageVisible && this.visible && this.state.active && !this.disposed) {
      this.lastTs = 0;
      this.startLoop();
    }
  };

  private bindObservers() {
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    if (typeof ResizeObserver !== "undefined") {
      this.resizeObs = new ResizeObserver(() => this.resize());
      this.resizeObs.observe(this.canvas);
    }
    if (typeof IntersectionObserver !== "undefined") {
      this.intersectObs = new IntersectionObserver((entries) => {
        this.visible = entries.some((e) => e.isIntersecting);
        if (this.visible && this.state.active && !this.disposed) {
          this.lastTs = 0;
          this.startLoop();
        }
      }, { threshold: 0.05 });
      this.intersectObs.observe(this.canvas);
    }
  }

  resize() {
    if (this.disposed) return;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    this.width = Math.max(1, Math.round(rect.width));
    this.height = Math.max(1, Math.round(rect.height));
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    const tw = Math.round(this.width * this.dpr);
    const th = Math.round(this.height * this.dpr);
    if (this.canvas.width !== tw || this.canvas.height !== th) {
      this.canvas.width = tw;
      this.canvas.height = th;
    }
    if (this.gl) this.gl.viewport(0, 0, tw, th);
    if (this.fallbackLayer) {
      if (this.fallbackLayer.width !== tw) this.fallbackLayer.width = tw;
      if (this.fallbackLayer.height !== th) this.fallbackLayer.height = th;
    }
    if (this.ctx2d) this.ctx2d.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  }

  updateState(next: ArmillaryStateInput) {
    const prevFocus = this.state.focusId;
    this.state = next;
    this.coreSignal = readCoreSignal(next.stars, next.hours);
    if (next.focusId && next.focusId !== prevFocus) {
      this.triggerShockwave();
    }
    if (next.active && !this.raf && !this.disposed) {
      this.lastTs = 0;
      this.startLoop();
    }
  }

  setParallax(nx: number, ny: number) {
    if (this.reduceMotion || this.state.lockView) return;
    this.targetParallaxX = Math.max(-1, Math.min(1, nx)) * 0.065;
    this.targetParallaxY = Math.max(-1, Math.min(1, ny)) * 0.045;
  }

  startDrag(clientX: number, clientY: number) {
    this.dragging = true;
    this.lastDragX = clientX;
    this.lastDragY = clientY;
    this.velYaw = 0;
    this.velPitch = 0;
    this.lastInteractMs = performance.now();
  }

  dragMove(clientX: number, clientY: number) {
    if (!this.dragging) return;
    const dx = clientX - this.lastDragX;
    const dy = clientY - this.lastDragY;
    this.lastDragX = clientX;
    this.lastDragY = clientY;
    this.yaw += dx * 0.0075;
    this.pitch = Math.max(-0.95, Math.min(0.95, this.pitch + dy * 0.0065));
    this.velYaw = this.reduceMotion || this.state.lockView ? 0 : dx * 0.0045;
    this.velPitch = this.reduceMotion || this.state.lockView ? 0 : dy * 0.0035;
    this.lastInteractMs = performance.now();
  }

  endDrag() {
    this.dragging = false;
    this.lastInteractMs = performance.now();
  }

  nudgeZoom(delta: number) {
    this.targetZoom = Math.max(0.82, Math.min(1.36, this.targetZoom + delta));
    this.lastInteractMs = performance.now();
  }

  resetView() {
    this.velYaw = 0;
    this.velPitch = 0;
    this.yaw = BASE_YAW;
    this.pitch = BASE_PITCH;
    this.parallaxX = this.targetParallaxX = 0;
    this.parallaxY = this.targetParallaxY = 0;
    this.zoom = this.targetZoom = 1.0;
    this.lastInteractMs = 0;
    this.triggerShockwave();
  }

  pluckString(key: string) {
    this.pluckedStrings.set(key, 1.0);
  }

  hitTestTensionArc(localX: number, localY: number, maxDist = 14): { key: string; fromId: string; toId: string } | null {
    let best: { key: string; fromId: string; toId: string; d: number } | null = null;
    for (const [key, info] of this.tensionArcSamples.entries()) {
      for (const p of info.pts) {
        const d = Math.hypot(localX - p.x, localY - p.y);
        if (d <= maxDist && (!best || d < best.d)) {
          best = { key, fromId: info.fromId, toId: info.toId, d };
        }
      }
    }
    return best ? { key: best.key, fromId: best.fromId, toId: best.toId } : null;
  }

  setHoveredTension(key: string | null) {
    this.hoveredTensionKey = key;
  }

  triggerShockwave() {
    if (!this.reduceMotion) this.shockwaveTime = this.animTime;
  }

  triggerHandoverFlash() {
    if (!this.reduceMotion) this.handoverFlash = 1.0;
  }

  private startLoop() {
    if (this.raf || this.disposed) return;
    this.raf = requestAnimationFrame(this.step);
  }

  private step = (ts: number) => {
    this.raf = 0;
    if (this.disposed || !this.state.active || !this.visible || !this.pageVisible) return;
    if (!this.lastTs) this.lastTs = ts;
    const dt = Math.min(0.05, (ts - this.lastTs) / 1000);
    this.lastTs = ts;
    if (!this.reduceMotion) {
      this.animTime += dt;
      // Integrate phase instead of multiplying wall time by a changing frequency.
      this.heartPhase = (this.heartPhase + dt * this.coreSignal.rate) % 1;
      this.coreBeat = systole(this.heartPhase) * this.coreSignal.power;
    } else {
      this.coreBeat = 0;
    }

    // Gyro inertia & gentle spring return
    if (!this.dragging) {
      this.yaw += this.velYaw;
      this.pitch = Math.max(-0.95, Math.min(0.95, this.pitch + this.velPitch));
      this.velYaw *= 0.92;
      this.velPitch *= 0.92;
      const idleMs = this.lastInteractMs ? performance.now() - this.lastInteractMs : 99999;
      if (!this.reduceMotion && !this.state.lockView && idleMs > 4500) {
        this.yaw += (BASE_YAW - this.yaw) * Math.min(1, dt * 2.1);
        this.pitch += (BASE_PITCH - this.pitch) * Math.min(1, dt * 2.1);
      }
    }
    this.parallaxX += (this.targetParallaxX - this.parallaxX) * Math.min(1, dt * 5.0);
    this.parallaxY += (this.targetParallaxY - this.parallaxY) * Math.min(1, dt * 5.0);
    this.zoom += (this.targetZoom - this.zoom) * Math.min(1, dt * 6.0);
    this.handoverFlash = Math.max(0, this.handoverFlash - dt * 1.4);

    // Decay plucked tension strings
    for (const [k, amp] of this.pluckedStrings.entries()) {
      const nextAmp = amp * Math.pow(0.24, dt);
      if (nextAmp < 0.02) this.pluckedStrings.delete(k);
      else this.pluckedStrings.set(k, nextAmp);
    }

    this.renderFrame();
    this.raf = requestAnimationFrame(this.step);
  };

  private buildMvp(): { mvp: Float32Array; model: Float32Array } {
    const aspect = this.width / Math.max(1, this.height);
    const fov = (34 * Math.PI) / 180;
    // Fit the actual 1.30-radius compass, including perspective foreshortening.
    // At home zoom its bounding sphere stays within both viewport dimensions.
    const shortAspect = Math.max(0.001, Math.min(1, aspect));
    const halfAngle = Math.atan(Math.tan(fov * 0.5) * shortAspect);
    const dist = 1.34 / (Math.sin(halfAngle) * this.zoom);
    const proj = perspectiveMat4(fov, aspect, 0.2, Math.max(20, dist + 6));
    const view = transMat4(0, 0, -dist);
    const model = mulMat4(rotXMat4(this.pitch + this.parallaxY), rotYMat4(this.yaw + this.parallaxX));
    return { mvp: mulMat4(proj, mulMat4(view, model)), model };
  }

  private collectScenePrimitives(): {
    trisPos: number[];
    trisCol: number[];
    linesPos: number[];
    linesCol: number[];
    coreFrontTrisPos: number[];
    coreFrontTrisCol: number[];
    coreFrontLinesPos: number[];
    coreFrontLinesCol: number[];
    ptsPos: number[];
    ptsCol: number[];
    ptsSize: number[];
    projectedStars: ProjectedStar[];
    projectedTensions: ProjectedTensionMid[];
    projectedAxes: ProjectedAxisPole[];
    mvp: Float32Array;
    jade: JadeFrame;
  } {
    const { mvp, model } = this.buildMvp();
    const t = this.animTime;
    const leadRgb = hexToRgb01(this.state.leadColor);
    const trisPos: number[] = [];
    const trisCol: number[] = [];
    const linesPos: number[] = [];
    const linesCol: number[] = [];
    const coreFrontTrisPos: number[] = [];
    const coreFrontTrisCol: number[] = [];
    const coreFrontLinesPos: number[] = [];
    const coreFrontLinesCol: number[] = [];
    const ptsPos: number[] = [];
    const ptsCol: number[] = [];
    const ptsSize: number[] = [];

    const pushSegTo = (lp: number[], lc: number[], a: Vec3, b: Vec3, ca: Rgba, cb?: Rgba) => {
      lp.push(a[0], a[1], a[2], b[0], b[1], b[2]);
      lc.push(ca[0], ca[1], ca[2], ca[3], ...(cb || ca));
    };

    const pushQuadTo = (tp: number[], tc: number[], a: Vec3, b: Vec3, c: Vec3, d: Vec3, ca: Rgba, cb: Rgba, cc: Rgba, cd: Rgba) => {
      tp.push(
        a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2],
        a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2],
      );
      tc.push(...ca, ...cb, ...cc, ...ca, ...cc, ...cd);
    };

    const pushSeg = (a: Vec3, b: Vec3, ca: Rgba, cb?: Rgba) => pushSegTo(linesPos, linesCol, a, b, ca, cb);
    const pushQuad = (a: Vec3, b: Vec3, c: Vec3, d: Vec3, ca: Rgba, cb: Rgba, cc: Rgba, cd: Rgba) =>
      pushQuadTo(trisPos, trisCol, a, b, c, d, ca, cb, cc, cd);

    // Camera-facing luminous ribbon. Both renderers consume the same geometry.
    const pushFlowTo = (
      tp: number[],
      tc: number[],
      lp: number[],
      lc: number[],
      a: Vec3,
      b: Vec3,
      color: Vec3,
      opacity: number,
      width: number,
      crest: number,
    ) => {
      const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
      const nx = dy * model[10] - dz * model[6];
      const ny = dz * model[2] - dx * model[10];
      const nz = dx * model[6] - dy * model[2];
      const length = Math.hypot(nx, ny, nz);
      const light = Math.min(1, Math.max(0, crest));
      const blend = light * 0.66;
      const shade: Rgba = [
        color[0] + (1 - color[0]) * blend,
        color[1] + (1 - color[1]) * blend,
        color[2] + (1 - color[2]) * blend,
        Math.min(1, opacity + light * 0.72),
      ];
      pushSegTo(lp, lc, a, b, shade);
      if (length < 1e-7) return;
      const spread = width * (0.48 + light * 1.85) / length;
      const ox = nx * spread, oy = ny * spread, oz = nz * spread;
      const edge: Rgba = [color[0], color[1], color[2], 0.012 + light * 0.042];
      const inner: Rgba = [shade[0], shade[1], shade[2], opacity * 0.32 + light * 0.50];
      const ap: Vec3 = [a[0]+ox,a[1]+oy,a[2]+oz];
      const am: Vec3 = [a[0]-ox,a[1]-oy,a[2]-oz];
      const bp: Vec3 = [b[0]+ox,b[1]+oy,b[2]+oz];
      const bm: Vec3 = [b[0]-ox,b[1]-oy,b[2]-oz];
      pushQuadTo(tp, tc, am, a, b, bm, edge, inner, inner, edge);
      pushQuadTo(tp, tc, a, ap, bp, b, inner, edge, edge, inner);
    };

    const pushFlow = (a: Vec3, b: Vec3, color: Vec3, opacity: number, width: number, crest: number) =>
      pushFlowTo(trisPos, trisCol, linesPos, linesCol, a, b, color, opacity, width, crest);

    // A near arc should read as a ridge; its far half should recede into haze.
    // Use real camera-space depth rather than fixed upper/lower screen halves.
    const ringInk = (p: Vec3, color: Rgba, radius: number): Rgba => {
      const z = (model[2] * p[0] + model[6] * p[1] + model[10] * p[2]) / Math.max(radius, 0.001);
      const depth = Math.max(-1, Math.min(1, z));
      const intensity = 0.77 + 0.32 * depth;
      return [color[0], color[1], color[2], Math.min(1, color[3] * intensity)];
    };
    const ridgeInk = (color: Rgba): Rgba => [
      Math.min(1, color[0] + 0.16), Math.min(1, color[1] + 0.16),
      Math.min(1, color[2] + 0.16), Math.min(1, color[3] * 1.12),
    ];

    // Volumetric 3D ribbon ring
    const pushRibbonRing = (
      radius: number,
      halfWidth: number,
      segs: number,
      rx: number,
      ry: number,
      rz: number,
      colFn: (u: number) => Rgba,
      gapMask?: (u: number) => boolean,
      turn = 0,
    ) => {
      const rIn = Math.max(0.05, radius - halfWidth);
      const rOut = radius + halfWidth;
      for (let i = 0; i < segs; i++) {
        const u0 = i / segs;
        const u1 = (i + 1) / segs;
        if (gapMask && gapMask(u0)) continue;
        const a0 = u0 * Math.PI * 2 + turn;
        const a1 = u1 * Math.PI * 2 + turn;
        const pIn0 = rotateVec([Math.cos(a0) * rIn, Math.sin(a0) * rIn, 0], rx, ry, rz);
        const pOut0 = rotateVec([Math.cos(a0) * rOut, Math.sin(a0) * rOut, 0], rx, ry, rz);
        const pOut1 = rotateVec([Math.cos(a1) * rOut, Math.sin(a1) * rOut, 0], rx, ry, rz);
        const pIn1 = rotateVec([Math.cos(a1) * rIn, Math.sin(a1) * rIn, 0], rx, ry, rz);
        const c0 = ringInk(pIn0, colFn(u0), rIn);
        const c1 = ringInk(pIn1, colFn(u1), rIn);
        const c0Core: Rgba = [c0[0], c0[1], c0[2], c0[3] * 0.92];
        const c0Edge: Rgba = [c0[0], c0[1], c0[2], c0[3] * 0.22];
        const c1Core: Rgba = [c1[0], c1[1], c1[2], c1[3] * 0.92];
        const c1Edge: Rgba = [c1[0], c1[1], c1[2], c1[3] * 0.22];
        pushQuad(pIn0, pOut0, pOut1, pIn1, c0Edge, c0Core, c1Core, c1Edge);
        // Inner bright ridge line for crisp specular glint
        const rMid = radius;
        const m0 = rotateVec([Math.cos(a0) * rMid, Math.sin(a0) * rMid, 0], rx, ry, rz);
        const m1 = rotateVec([Math.cos(a1) * rMid, Math.sin(a1) * rMid, 0], rx, ry, rz);
        pushSeg(m0, m1, ridgeInk(c0), ridgeInk(c1));
      }
    };

    const pushRing = (
      radius: number,
      segs: number,
      rx: number,
      ry: number,
      rz: number,
      colFn: (u: number) => Rgba,
      gapMask?: (u: number) => boolean,
      turn = 0,
    ) => {
      for (let i = 0; i < segs; i++) {
        const u0 = i / segs;
        const u1 = (i + 1) / segs;
        if (gapMask && gapMask(u0)) continue;
        const a0 = u0 * Math.PI * 2 + turn;
        const a1 = u1 * Math.PI * 2 + turn;
        const p0 = rotateVec([Math.cos(a0) * radius, Math.sin(a0) * radius, 0], rx, ry, rz);
        const p1 = rotateVec([Math.cos(a1) * radius, Math.sin(a1) * radius, 0], rx, ry, rz);
        pushSeg(p0, p1, ringInk(p0, colFn(u0), radius), ringInk(p1, colFn(u1), radius));
      }
    };

    const waveAge = t - this.shockwaveTime;
    const waveBoost = waveAge >= 0 && waveAge < 1.2 ? Math.sin((waveAge / 1.2) * Math.PI) * 0.36 : 0;
    const flash = this.handoverFlash;

    // 1. Equatorial ribbon. Vernier ticks below use the identical local plane.
    const eqRx = Math.PI * 0.5 + 0.085;
    pushRibbonRing(1.04, 0.021, 112, eqRx, 0, 0, (u) => {
      const xSign = Math.cos(u * Math.PI * 2) * 0.5 + 0.5;
      return [
        0.22 + 0.74 * xSign,
        0.72 + 0.04 * xSign,
        0.96 - 0.80 * xSign,
        Math.min(0.95, 0.42 + flash * 0.35 + waveBoost * 0.2),
      ];
    });
    // 72 precision vernier ticks around the equatorial ring
    for (let i = 0; i < 72; i++) {
      const a = (i * Math.PI * 2) / 72;
      const isMajor = i % 6 === 0;
      const innerR = isMajor ? 0.94 : 0.99;
      const outerR = isMajor ? 1.11 : 1.08;
      const p0 = rotateVec([Math.cos(a) * innerR, Math.sin(a) * innerR, 0], eqRx, 0, 0);
      const p1 = rotateVec([Math.cos(a) * outerR, Math.sin(a) * outerR, 0], eqRx, 0, 0);
      const xSign = Math.cos(a) * 0.5 + 0.5;
      const tickInk: Rgba = isMajor
        ? [0.28 + 0.68 * xSign, 0.78, 0.96 - 0.62 * xSign, Math.min(0.95, 0.78 + flash * 0.2)]
        : [0.68, 0.78, 0.90, 0.28];
      pushSeg(p0, p1, ringInk(p0, tickInk, innerR), ringInk(p1, tickInk, outerR));
    }

    // 2. Meridian Arousal Ribbon Ring (Y axis: titanium-cyan luminous band)
    const merRx = -0.105;
    const merRy = Math.PI * 0.5 + 0.13 + Math.sin(t * 0.13) * 0.028;
    pushRibbonRing(1.12, 0.017, 88, merRx, merRy, 0, (u) => {
      const ySign = Math.sin(u * Math.PI * 2) * 0.5 + 0.5;
      return [
        0.38 + 0.58 * ySign,
        0.84 - 0.26 * ySign,
        0.82 - 0.12 * ySign,
        Math.min(0.9, 0.34 + waveBoost * 0.32),
      ];
    });

    // 3. Ecliptic Bond/Z-Axis Ribbon Ring (Z axis: partner-facing +Z ↔ solitary -Z)
    const ecRx = 0.52;
    const ecRy = -0.89 + Math.cos(t * 0.11) * 0.035;
    pushRibbonRing(0.97, 0.020, 84, ecRx, ecRy, 0, (u) => {
      const zSign = Math.sin(u * Math.PI * 2) * 0.5 + 0.5;
      return [
        0.48 + 0.48 * zSign,
        0.54 + 0.32 * zSign,
        0.96 - 0.44 * zSign,
        Math.min(0.92, 0.36 + flash * 0.25),
      ];
    });

    // 4. Counter-rotating compass engraving. Rotate markings in their own
    // plane instead of swinging the whole compass through the camera.
    const dialRx = Math.PI * 0.5 + 0.245;
    const dialRy = -0.19;
    pushRibbonRing(1.24, 0.012, 120, dialRx, dialRy, 0,
      () => [0.96, 0.78, 0.38, 0.34 + flash * 0.25],
      (u) => Math.floor(u * 12) % 3 === 1, -t * 0.038);
    pushRing(1.30, 96, dialRx, dialRy, 0,
      () => [0.56, 0.80, 0.96, 0.24],
      (u) => Math.floor(u * 24) % 2 === 1, t * 0.026);

    // Delicate 3D true octant axes with a feathered open sanctuary at the center
    // so the translucent breathing nebula mist never needs an opaque black mask.
    const pushHollowAxis = (axis: Vec3, extent: number, negCol: Rgba, posCol: Rgba) => {
      const fadeIn = 0.27;
      const fullIn = 0.42;
      const pt = (s: number): Vec3 => [axis[0] * s, axis[1] * s, axis[2] * s];
      const negZero: Rgba = [negCol[0], negCol[1], negCol[2], 0];
      const posZero: Rgba = [posCol[0], posCol[1], posCol[2], 0];
      pushSeg(pt(-extent), pt(-fullIn), negCol, negCol);
      pushSeg(pt(-fullIn), pt(-fadeIn), negCol, negZero);
      pushSeg(pt(fadeIn), pt(fullIn), posZero, posCol);
      pushSeg(pt(fullIn), pt(extent), posCol, posCol);
    };
    pushHollowAxis([1, 0, 0], 1.22, [0.22, 0.74, 0.97, 0.38], [0.98, 0.75, 0.14, 0.44]);
    pushHollowAxis([0, 1, 0], 1.14, [0.18, 0.83, 0.75, 0.32], [0.98, 0.52, 0.62, 0.38]);
    pushHollowAxis([0, 0, 1], 1.18, [0.51, 0.55, 0.97, 0.34], [0.99, 0.90, 0.54, 0.42]);

    // 5. Shockwave ripple ring expanding on star focus / reset
    if (!this.reduceMotion && waveAge >= 0 && waveAge < 1.1) {
      const wr = 0.26 + (waveAge / 1.1) * 1.1;
      const wa = (1 - waveAge / 1.1) * 0.56;
      pushRibbonRing(wr, 0.014, 56, 0, 0, 0, () => [leadRgb[0], leadRgb[1], leadRgb[2], wa]);
    }

    // 6. Gently soften decorative background dust inside the breathing nebula mist.
    // Real emotion stars are never moved or discarded.
    const jadePx = jadeRadiusPx(this.height, mvp);
    const rimPx = jadePx * (TETHER_END_RADIUS / JADE_RADIUS);
    for (const fs of FIELD_STARS) {
      const p = projectPoint([fs.pos[0], fs.pos[1], fs.pos[2]], mvp, this.width, this.height);
      const distance = Math.hypot(p.x - this.width * 0.5, p.y - this.height * 0.5);
      const clearance = Math.min(1, Math.max(0, (distance - jadePx * 0.78) / Math.max(1, jadePx * 0.52)));
      if (clearance <= 0 || !p.visible) continue;
      const tw = Math.max(0, 0.22 + 0.36 * Math.sin(t * 1.15 + fs.phase));
      ptsPos.push(fs.pos[0], fs.pos[1], fs.pos[2]);
      ptsCol.push(fs.color[0], fs.color[1], fs.color[2], tw * clearance);
      ptsSize.push(fs.size);
    }

    // 7. Emotion stars in true 3D octant spherical space
    const hrs = this.state.hours;
    const focusId = this.state.hoveredId || this.state.focusId || this.state.stars[0]?.id || null;
    const dirMap = computeResolvedDirs(this.state.stars);
    const starMap = new Map<string, { star: AstrolabeStarItem; pos: Vec3; val: number; rgb: [number, number, number] }>();
    const projectedStars: ProjectedStar[] = [];

    for (let i = 0; i < this.state.stars.length; i++) {
      const star = this.state.stars[i];
      const dir: Vec3 = dirMap.get(star.id) || [0, 0, 0];
      const { pos, val } = starPos3DFromDir(dir, star, hrs);
      const rgb = hexToRgb01(star.color);
      const isFocus = star.id === focusId;
      starMap.set(star.id, { star, pos, val, rgb });

      // Dashed line = remaining radial decay. The direction itself never precesses.
      const endT = Math.min(24, Math.max(hrs, astrolabeHoursTo(star, 0.10)));
      const futSteps = 16;
      for (let s = 0; endT > hrs && s < futSteps; s += 2) {
        const p0 = starPos3DFromDir(dir, star, hrs + ((endT - hrs) * s) / futSteps).pos;
        const p1 = starPos3DFromDir(dir, star, hrs + ((endT - hrs) * (s + 1)) / futSteps).pos;
        pushSeg(p0, p1, [rgb[0], rgb[1], rgb[2], isFocus ? 0.42 : 0.16]);
      }

      // Past swept luminous trail when scrubbed past T=0
      if (hrs > 0.05 && val >= 0.10) {
        const pastSteps = 14;
        for (let s = 0; s < pastSteps; s++) {
          const p0 = starPos3DFromDir(dir, star, (hrs * s) / pastSteps).pos;
          const p1 = starPos3DFromDir(dir, star, (hrs * (s + 1)) / pastSteps).pos;
          const a = isFocus ? 0.78 : 0.46;
          pushSeg(p0, p1, [rgb[0], rgb[1], rgb[2], a * (0.4 + 0.6 * (s / pastSteps))]);
        }
      }

      // Emotion-character ECG heartbeat tether: perspective-exact 3D ray displaced
      // along camera-facing upward normal by a traveling P-QRS-T / lyrical pulse wave.
      // Every R-peak leaps upward in screen space regardless of 3D camera rotation.
      const proj = projectPoint(pos, mvp, this.width, this.height);
      const projectedDistance = Math.hypot(proj.x - this.width * 0.5, proj.y - this.height * 0.5);
      if (val >= 0.30 && projectedDistance >= Math.max(1, jadePx * 0.82) && jadePx > 0) {
        const parts = 64;
        const endFraction = rimPx / projectedDistance;
        const originW = mvp[15];
        const starW = mvp[3] * pos[0] + mvp[7] * pos[1] + mvp[11] * pos[2] + originW;
        const endScale = tetherRayScale(endFraction, originW, starW);
        const rayDx = pos[0] * (endScale - 1);
        const rayDy = pos[1] * (endScale - 1);
        const rayDz = pos[2] * (endScale - 1);
        const chordLen = Math.hypot(rayDx, rayDy, rayDz);

        // Camera-facing perpendicular vector so ECG spikes always read clearly in 3D,
        // oriented upward against camera-up so R-peaks leap up like a living cardiogram.
        let perpX = rayDy * model[10] - rayDz * model[6];
        let perpY = rayDz * model[2] - rayDx * model[10];
        let perpZ = rayDx * model[6] - rayDy * model[2];
        const perpLen = Math.hypot(perpX, perpY, perpZ);
        if (perpLen > 1e-6) {
          perpX /= perpLen;
          perpY /= perpLen;
          perpZ /= perpLen;
          const upDot = perpX * model[1] + perpY * model[5] + perpZ * model[9];
          if (upDot < 0) {
            perpX = -perpX;
            perpY = -perpY;
            perpZ = -perpZ;
          }
        } else {
          perpX = model[1];
          perpY = model[5];
          perpZ = model[9];
        }

        const starArousal = Number.isFinite(star.arousal) ? Math.max(0, Math.min(1, star.arousal)) : 0.5;
        // Lead star stays locked to core heartbeat; secondary stars enter in gentle musical canon.
        const phaseOffset = i === 0 ? 0 : (i * 0.085) % 0.255;
        const phase = (this.heartPhase + TETHER_PHASE_LEAD - phaseOffset + 1) % 1;
        // Brisk wave traversal with a softer trailing echo beat so the tether always reads as a living ECG.
        const frontU = phase * 1.24 - 0.12;
        const echoPhase = (phase + 0.52) % 1;
        const echoFrontU = echoPhase * 1.24 - 0.12;
        const ecgAmp = Math.min(0.19, (0.095 + val * 0.085) * Math.min(1, chordLen / 0.28));

        let prev: Vec3 = pos;
        for (let j = 1; j <= parts; j++) {
          const u = j / parts;
          const scale = tetherRayScale(1 - u * (1 - endFraction), originW, starW);
          let px = pos[0] * scale;
          let py = pos[1] * scale;
          let pz = pos[2] * scale;
          let crest = 0;

          if (!this.reduceMotion) {
            // Wide flat plateau across middle 76% of the wire so Q-R-S spikes keep full up-and-down swing.
            const env = Math.min(1, Math.sin(Math.PI * u) * 2.25);
            const offset = u - frontU;
            const echoOff = u - echoFrontU;
            const wave = ecgWaveform(offset, starArousal) + 0.42 * ecgWaveform(echoOff, starArousal);
            const murmur = Math.sin(u * 22 - t * 3.6 + i * 1.9) * 0.065 * (0.4 + 0.6 * starArousal);
            const disp = (wave + murmur) * ecgAmp * env;
            px += perpX * disp;
            py += perpY * disp;
            pz += perpZ * disp;
            const midOffset = (j - 0.5) / parts - frontU;
            const midEcho = (j - 0.5) / parts - echoFrontU;
            const phosphor = Math.max(ecgPhosphor(midOffset, starArousal), ecgPhosphor(midEcho, starArousal) * 0.48);
            crest = Math.max(travelingPulse((j - 0.5) / parts, phase) * 0.52, phosphor) * (0.44 + 0.56 * val);
          }

          const point: Vec3 = [px, py, pz];
          pushFlow(prev, point, rgb, (isFocus ? 0.40 : 0.22) + val * 0.14, 0.0078 + val * 0.0046, crest);
          prev = point;
        }
      }

      // Size and brightness follow the decaying intensity, never a decorative satellite.
      const visibility = Math.min(1, val / 0.10);
      const baseSize = (18 + val * 33 + (isFocus ? 10 : 0)) * (0.45 + 0.55 * visibility);
      if (val >= 0.10 && Math.hypot(...pos) > 0.001) {
        ptsPos.push(pos[0], pos[1], pos[2]);
        ptsCol.push(rgb[0], rgb[1], rgb[2], Math.min(1, val + 0.34) * visibility);
        ptsSize.push(baseSize);
      }

      projectedStars.push({
        id: star.id,
        label: star.label,
        reason: star.reason,
        color: star.color,
        val,
        pct: Math.round(val * 100),
        halfLifeH: star.halfLifeH,
        zAxis: star.zAxis,
        axisTag: star.axisTag,
        x: proj.x,
        y: proj.y,
        depth: proj.z,
        radiusPx: Math.max(9, (11 + val * 13) * proj.scale),
        onRight: proj.x >= this.width * 0.5,
        isFocus,
        stage: val >= 0.30 ? "active" : val >= 0.10 ? "echo" : "faded",
      });
    }

    // 8. Two wavefronts converge on each tension arc; the pluck bends the same ribbon.
    this.tensionArcSamples.clear();
    const projectedTensions: ProjectedTensionMid[] = [];
    for (const pair of this.state.tensionPairs.slice(0, 3)) {
      const a = starMap.get(pair.fromId);
      const b = starMap.get(pair.toId);
      if (!a || !b || a.val < 0.12 || b.val < 0.12) continue;
      const vibAmp = this.reduceMotion ? 0 : (this.pluckedStrings.get(pair.key) || 0);
      const isHover = this.hoveredTensionKey === pair.key;
      const segs = 56;
      const arcPhase = (this.heartPhase + 0.18) % 1;
      // Arch outward along normalized sphere midpoint so arcs embrace the core instead of cutting across it
      const mx = a.pos[0] + b.pos[0];
      const my = a.pos[1] + b.pos[1] + (pair.isShySweet ? 0.34 : 0.42);
      const mz = a.pos[2] + b.pos[2] + 0.45;
      const mLen = Math.hypot(mx, my, mz) || 1;
      const archR = Math.max(1.06, Math.max(Math.hypot(...a.pos), Math.hypot(...b.pos)) * 1.24);
      const ctrl: Vec3 = [(mx / mLen) * archR, (my / mLen) * archR, (mz / mLen) * archR];

      const halfW = 0.009 + pair.strength * 0.008 + (isHover ? 0.005 : 0) + vibAmp * 0.010;
      const arcScreenPts: Array<{ x: number; y: number }> = [];
      let prevPt: Vec3 = a.pos;
      let midWorld: Vec3 = ctrl;

      for (let s = 1; s <= segs; s++) {
        const u = s / segs;
        const inv = 1 - u;
        const wave = vibAmp * Math.sin(u * Math.PI) * Math.sin(t * 28 + u * Math.PI * 3) * 0.08;
        const cur: Vec3 = [
          inv * inv * a.pos[0] + 2 * inv * u * ctrl[0] + u * u * b.pos[0],
          inv * inv * a.pos[1] + 2 * inv * u * ctrl[1] + u * u * b.pos[1] + wave,
          inv * inv * a.pos[2] + 2 * inv * u * ctrl[2] + u * u * b.pos[2],
        ];
        const midU = (s - 0.5) / segs;
        const progress = 1 - Math.abs(midU * 2 - 1);
        const crest = this.reduceMotion ? 0 : travelingPulse(progress, arcPhase) * (0.55 + pair.strength * 0.45);
        const blend = Math.min(1, Math.max(0, (midU - 0.30) / 0.40));
        const rgb: Vec3 = [
          a.rgb[0] * (1 - blend) + b.rgb[0] * blend,
          a.rgb[1] * (1 - blend) + b.rgb[1] * blend,
          a.rgb[2] * (1 - blend) + b.rgb[2] * blend,
        ];
        const opacity = Math.min(0.88, 0.24 + pair.strength * 0.30 + (isHover ? 0.19 : 0) + vibAmp * 0.27);
        pushFlow(prevPt, cur, rgb, opacity, halfW, crest + vibAmp * 0.18);
        if (s % 2 === 0) {
          const sp = projectPoint(cur, mvp, this.width, this.height);
          if (sp.visible) arcScreenPts.push({ x: sp.x, y: sp.y });
        }
        if (s === Math.floor(segs / 2)) midWorld = cur;
        prevPt = cur;
      }
      this.tensionArcSamples.set(pair.key, { fromId: pair.fromId, toId: pair.toId, pts: arcScreenPts });

      // No detached particles: hit testing and luminous fronts share the plucked path.

      const mp = projectPoint(midWorld, mvp, this.width, this.height);
      if (mp.visible) {
        projectedTensions.push({
          key: pair.key,
          fromId: pair.fromId,
          toId: pair.toId,
          fromLabel: pair.fromLabel,
          toLabel: pair.toLabel,
          x: mp.x,
          y: mp.y,
          strength: pair.strength,
          isShySweet: pair.isShySweet,
          vibration: vibAmp,
        });
      }
    }

    // 9. One shared frame + true-3D mood-sculpted silk ribbons for both renderers.
    // Back-hemisphere segments render behind the breathing nebula mist; front-hemisphere
    // segments emerge in front of the mist for genuine 3D volumetric depth when dragged.
    const coreAttractors: CoreAttractor3D[] = [];
    for (const entry of starMap.values()) {
      const d = dirMap.get(entry.star.id) || [0, 0, 0];
      if (entry.val >= 0.10 && Math.hypot(d[0], d[1], d[2]) > 1e-5) {
        coreAttractors.push({
          dir: [d[0], d[1], d[2]],
          val: entry.val,
          rgb: entry.rgb,
          valence: entry.star.valence,
        });
      }
    }
    coreAttractors.sort((a, b) => b.val - a.val);

    const jade = makeJadeFrame(
      this.width, this.height, this.dpr, mvp, projectedStars,
      this.coreSignal, this.coreBeat, this.heartPhase, t, this.reduceMotion,
      model, coreAttractors,
    );

    const staffSegs = 80;
    const corePowerGain = 0.72 + 0.28 * jade.power;
    const staffLineWeights = [1.0, 0.76, 0.92, 0.76, 1.0];

    for (let bi = 0; bi < STAFF_BAND_SPECS.length; bi++) {
      const spec = STAFF_BAND_SPECS[bi];
      let prev = sampleStaffCrossSection3D(
        bi, 0, t, this.coreSignal, coreAttractors,
        jade.beat, jade.wakeAngle, jade.wakeOpacity, this.reduceMotion,
      );
      for (let j = 1; j <= staffSegs; j++) {
        const theta = j === staffSegs ? 0 : (j / staffSegs) * Math.PI * 2;
        const cur = sampleStaffCrossSection3D(
          bi, theta, t, this.coreSignal, coreAttractors,
          jade.beat, jade.wakeAngle, jade.wakeOpacity, this.reduceMotion,
        );
        const mx = (prev.center[0] + cur.center[0]) * 0.5;
        const my = (prev.center[1] + cur.center[1]) * 0.5;
        const mz = (prev.center[2] + cur.center[2]) * 0.5;
        const camZ = model[2] * mx + model[6] * my + model[10] * mz;
        const depthNorm = Math.max(-1, Math.min(1, camZ / Math.max(0.08, spec.baseRadius)));
        const depthFade = 0.52 + 0.48 * (depthNorm * 0.5 + 0.5);
        const midColor: Vec3 = [
          (prev.color[0] + cur.color[0]) * 0.5,
          (prev.color[1] + cur.color[1]) * 0.5,
          (prev.color[2] + cur.color[2]) * 0.5,
        ];
        const impact = Math.max(prev.wakeCrest, cur.wakeCrest);
        const isFront = camZ >= 0;
        const tp = isFront ? coreFrontTrisPos : trisPos;
        const tc = isFront ? coreFrontTrisCol : trisCol;
        const lp = isFront ? coreFrontLinesPos : linesPos;
        const lc = isFront ? coreFrontLinesCol : linesCol;

        // 1. Translucent frosted-silk ribbon veil binding the 5 staff lines into one musical band.
        const veilA = spec.veilOpacity * corePowerGain * depthFade * (1 + impact * 0.9);
        const edgeCol: Rgba = [midColor[0], midColor[1], midColor[2], veilA * 0.25];
        const midCol: Rgba = [
          midColor[0] + (1 - midColor[0]) * impact * 0.25,
          midColor[1] + (1 - midColor[1]) * impact * 0.25,
          midColor[2] + (1 - midColor[2]) * impact * 0.25,
          veilA,
        ];
        pushQuadTo(tp, tc, prev.lines[0], prev.lines[2], cur.lines[2], cur.lines[0], edgeCol, midCol, midCol, edgeCol);
        pushQuadTo(tp, tc, prev.lines[2], prev.lines[4], cur.lines[4], cur.lines[2], midCol, edgeCol, edgeCol, midCol);

        // 2. Five crisp, generously spaced luminous musical staff lines.
        const baseOpacity = spec.opacity * corePowerGain * depthFade * (isFront ? 1.0 : 0.84);
        const baseCrest = impact * 0.90 + Math.max(0, depthNorm) * 0.14;
        for (let li = 0; li < STAFF_LINES_PER_BAND; li++) {
          const w = staffLineWeights[li];
          const isOuter = li === 0 || li === STAFF_LINES_PER_BAND - 1;
          const lineWidth = (isOuter ? 0.0044 : 0.0033) * (0.88 + 0.20 * (depthNorm * 0.5 + 0.5));
          pushFlowTo(
            tp, tc, lp, lc,
            prev.lines[li], cur.lines[li],
            midColor,
            baseOpacity * w,
            lineWidth,
            baseCrest * (isOuter ? 1.0 : 0.82),
          );
        }

        prev = cur;
      }
    }

    // 10. Projected 3D Axis Poles (rotate authentically in space)
    const projectedAxes: ProjectedAxisPole[] = AXIS_POLES_DEF.map((def) => {
      const p = projectPoint(def.pos, mvp, this.width, this.height);
      // Perspective NDC depth is highly compressed near the far end of the
      // frustum. Derive label contrast from signed camera-space depth instead,
      // preserving readable far poles while still distinguishing near poles.
      const cameraZ = model[2] * def.pos[0] + model[6] * def.pos[1] + model[10] * def.pos[2];
      const depth = cameraZ / Math.max(1e-6, Math.hypot(...def.pos));
      const opacity = p.visible ? 0.91 + 0.075 * Math.max(-1, Math.min(1, depth)) : 0;
      const x = Math.max(22, Math.min(this.width - 22, p.x));
      const y = Math.max(36, Math.min(this.height - 36, p.y));
      return { id: def.id, label: def.label, color: def.color, x, y, opacity, depth: p.z };
    });

    return {
      trisPos, trisCol, linesPos, linesCol,
      coreFrontTrisPos, coreFrontTrisCol, coreFrontLinesPos, coreFrontLinesCol,
      ptsPos, ptsCol, ptsSize, projectedStars, projectedTensions, projectedAxes, mvp, jade,
    };
  }

  private renderFrame() {
    const scene = this.collectScenePrimitives();
    if (this.gl && this.engineMode === "webgl") {
      this.renderWebGL(scene);
    } else if (this.ctx2d) {
      this.renderCanvas2D(scene);
    }
    this.onProject({
      stars: scene.projectedStars,
      tensions: scene.projectedTensions,
      axes: scene.projectedAxes,
      hoveredTensionKey: this.hoveredTensionKey,
      engine: this.engineMode,
      coreLabelOffset: Math.round(scene.jade.radius * 1.28) + 14,
    });
  }

  private renderWebGL(scene: ReturnType<ArmillaryEngine["collectScenePrimitives"]>) {
    const gl = this.gl!;
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE);

    const drawTriangles = (pos: number[], col: number[]) => {
      if (pos.length === 0 || !this.meshProg) return;
      gl.useProgram(this.meshProg);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.meshProg, "uMvp"), false, scene.mvp);
      const mpLoc = gl.getAttribLocation(this.meshProg, "aPos");
      const mcLoc = gl.getAttribLocation(this.meshProg, "aCol");
      gl.bindBuffer(gl.ARRAY_BUFFER, this.dynPosBuf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(pos), gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(mpLoc);
      gl.vertexAttribPointer(mpLoc, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.dynColBuf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(col), gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(mcLoc);
      gl.vertexAttribPointer(mcLoc, 4, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, pos.length / 3);
    };

    const drawLines = (pos: number[], col: number[]) => {
      if (pos.length === 0 || !this.lineProg) return;
      gl.useProgram(this.lineProg);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.lineProg, "uMvp"), false, scene.mvp);
      const lpLoc = gl.getAttribLocation(this.lineProg, "aPos");
      const lcLoc = gl.getAttribLocation(this.lineProg, "aCol");
      gl.bindBuffer(gl.ARRAY_BUFFER, this.dynPosBuf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(pos), gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(lpLoc);
      gl.vertexAttribPointer(lpLoc, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.dynColBuf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(col), gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(lcLoc);
      gl.vertexAttribPointer(lcLoc, 4, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.LINES, 0, pos.length / 3);
    };

    // 1. Armillary rings, tethers, arcs, and far-hemisphere 3D core silk ribbons.
    drawTriangles(scene.trisPos, scene.trisCol);
    drawLines(scene.linesPos, scene.linesCol);

    // 2. Translucent 3D-parallax breathing nebula mist (zero opaque black disc).
    this.jadePass!.draw(scene.jade);

    // 3. Near-hemisphere 3D core silk ribbons emerging crisply in front of the nebula mist.
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
    drawTriangles(scene.coreFrontTrisPos, scene.coreFrontTrisCol);
    drawLines(scene.coreFrontLinesPos, scene.coreFrontLinesCol);

    // 4. Foreground stars remain at their true projected coordinates.
    gl.useProgram(this.pointProg!);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.pointProg!, "uMvp"), false, scene.mvp);
    gl.uniform1f(gl.getUniformLocation(this.pointProg!, "uDpr"), this.dpr);
    const ppLoc = gl.getAttribLocation(this.pointProg!, "aPos");
    const pcLoc = gl.getAttribLocation(this.pointProg!, "aCol");
    const psLoc = gl.getAttribLocation(this.pointProg!, "aSize");
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynPosBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(scene.ptsPos), gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(ppLoc);
    gl.vertexAttribPointer(ppLoc, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynColBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(scene.ptsCol), gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(pcLoc);
    gl.vertexAttribPointer(pcLoc, 4, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynSizeBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(scene.ptsSize), gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(psLoc);
    gl.vertexAttribPointer(psLoc, 1, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.POINTS, 0, scene.ptsPos.length / 3);
  }

  private renderCanvas2D(scene: ReturnType<ArmillaryEngine["collectScenePrimitives"]>) {
    const ctx = this.ctx2d!;
    ctx.clearRect(0, 0, this.width, this.height);
    const { mvp, trisPos, trisCol, linesPos, linesCol, coreFrontTrisPos, coreFrontTrisCol, coreFrontLinesPos, coreFrontLinesCol, ptsPos, ptsCol, ptsSize } = scene;

    const drawProjectedMesh = (tp: number[], tc: number[], lp: number[], lc: number[]) => {
      for (let i = 0; i < tp.length; i += 9) {
        const p0 = projectPoint([tp[i], tp[i + 1], tp[i + 2]], mvp, this.width, this.height);
        const p1 = projectPoint([tp[i + 3], tp[i + 4], tp[i + 5]], mvp, this.width, this.height);
        const p2 = projectPoint([tp[i + 6], tp[i + 7], tp[i + 8]], mvp, this.width, this.height);
        if (!p0.visible && !p1.visible && !p2.visible) continue;
        const ci = (i / 3) * 4;
        ctx.fillStyle = rgbCss([tc[ci], tc[ci + 1], tc[ci + 2]], tc[ci + 3] * 0.65);
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.closePath();
        ctx.fill();
      }
      ctx.lineWidth = 1.25;
      for (let i = 0; i < lp.length; i += 6) {
        const p0 = projectPoint([lp[i], lp[i + 1], lp[i + 2]], mvp, this.width, this.height);
        const p1 = projectPoint([lp[i + 3], lp[i + 4], lp[i + 5]], mvp, this.width, this.height);
        if (!p0.visible && !p1.visible) continue;
        const ci = (i / 3) * 4;
        ctx.strokeStyle = rgbCss([lc[ci], lc[ci + 1], lc[ci + 2]], lc[ci + 3]);
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.stroke();
      }
    };

    // Identical volumetric compositing order to WebGL: back ribbons -> nebula mist -> front ribbons -> stars.
    drawProjectedMesh(trisPos, trisCol, linesPos, linesCol);
    renderJadeCanvas(ctx, scene.jade);
    drawProjectedMesh(coreFrontTrisPos, coreFrontTrisCol, coreFrontLinesPos, coreFrontLinesCol);

    for (let i = 0; i < ptsPos.length; i += 3) {
      const p = projectPoint([ptsPos[i], ptsPos[i + 1], ptsPos[i + 2]], mvp, this.width, this.height);
      if (!p.visible) continue;
      const ci = (i / 3) * 4;
      const r = Math.max(1.2, ptsSize[i / 3] * 0.44 * p.scale);
      const g = ctx.createRadialGradient(p.x, p.y, 0.5, p.x, p.y, r);
      g.addColorStop(0, `rgba(255,255,255,${Math.max(0, Math.min(0.95, ptsCol[ci + 3]))})`);
      g.addColorStop(0.35, rgbCss([ptsCol[ci], ptsCol[ci + 1], ptsCol[ci + 2]], ptsCol[ci + 3] * 0.85));
      g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  dispose() {
    this.disposed = true;
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    if (this.resizeObs) {
      this.resizeObs.disconnect();
      this.resizeObs = null;
    }
    if (this.intersectObs) {
      this.intersectObs.disconnect();
      this.intersectObs = null;
    }
    const gl = this.gl;
    if (gl) {
      this.releaseWebGL(gl);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
    this.fallbackLayer?.remove();
    this.fallbackLayer = null;
    this.gl = null;
    this.ctx2d = null;
  }
}
