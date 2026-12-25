'use client';

import { memo, useEffect, useRef } from 'react';

type Quality = 0 | 1 | 2;

type Palette = {
  /** Deep body colour of the fabric. */
  deep: [number, number, number];
  /** Highlight colour (crests and rim light). */
  bright: [number, number, number];
  /** Global alpha multiplier for the theme. */
  intensity: number;
};

/**
 * Two tuned palettes, both inside Kavora's blue identity (no new colour
 * system). Light mode keeps a more saturated ink-blue so the fabric stays
 * readable on white; dark mode lifts the crests towards cyan for depth.
 */
const DARK_PALETTE: Palette = {
  deep: [0.012, 0.15, 0.46],
  bright: [0.36, 0.86, 1.0],
  intensity: 1,
};
const LIGHT_PALETTE: Palette = {
  deep: [0.008, 0.17, 0.78],
  bright: [0.06, 0.52, 1.0],
  intensity: 1.32,
};

type Renderer = {
  draw: (time: number) => boolean;
  resize: () => void;
  reduceQuality: () => void;
  setPalette: (palette: Palette) => void;
  dispose: (contextLost?: boolean) => void;
};

/** Camera distance for the perspective divide (world units). */
const CAMERA = 6.0;
/**
 * Largest normalised-device displacement per unit of projection scale, taken
 * from an offline sweep of the fabric over every frame of its motion and both
 * diagonal orientations (scripts/verify-welcome-sculpture.mjs re-derives it).
 * `VIEW_X` is divided by the canvas aspect, so the fabric is fitted to the box
 * at any size without ever touching an edge.
 */
const VIEW_X = 0.30;
const VIEW_Y = 0.252;
/** Keep 6% of margin so no particle is clipped at the box edge. */
const NDC_FIT = 0.94;

const VERTEX = `
precision highp float;
attribute vec3 aPoint;
uniform float uTime;
uniform float uAspect;
uniform float uDpr;
uniform float uScale;
uniform float uCam;
uniform float uMaxPoint;
uniform vec3 uDeep;
uniform vec3 uBright;
uniform float uIntensity;
varying vec3 vColor;
varying float vAlpha;

/*
 * The fabric: a silk sheet wrapped more than half a turn around a gently
 * S-curved spine. Every frame the fold field is evaluated on the GPU from the
 * per-point (u, v) coordinates, so the CPU never touches geometry after the
 * initial upload.
 *
 * The motion uses incommensurate frequencies (0.83 / 1.37 / 0.61 / 0.37 Hz)
 * instead of one sine, so the drape slowly evolves rather than mechanically
 * oscillating back and forth.
 */
vec3 fabric(float u, float v, float t) {
  float breathe = 1.0 + 0.045 * sin(t * 0.83) + 0.025 * sin(t * 1.37 + 2.1);
  // A fold that travels along the sheet, plus a slow twist: two independent
  // rates, so the drape evolves instead of oscillating.
  // The twist grows towards one end of the sheet, so the drape is asymmetric:
  // one end opens towards the viewer while the other rolls away.
  float twist = 1.28 * u + 0.22 * u * u
              + 0.18 * sin(t * 0.61 + 0.4) + 0.22 * sin(1.7 * u + t * 0.37);
  float wave = 0.34 * sin(1.35 * u + 0.55) + 0.15 * cos(2.6 * u + t * 0.22)
             + 0.10 * u * u;
  float curl = 2.05 * v;
  float fold = 0.075 * sin(3.6 * v + 2.2 * u - t * 0.75)
             + 0.040 * sin(5.4 * u - 1.6 * v + t * 0.45)
             + 0.022 * sin(8.1 * v + 2.7 * u + t * 0.31);
  // Petal taper: the sheet narrows towards its free edges, which is what makes
  // the silhouette read as fabric rather than as a surface of revolution.
  float petal = 1.0 - 0.20 * v * v;
  // Radius breathes along the sheet as well as across it, so the top ridge
  // undulates instead of running straight like a folded card.
  float swell = 1.0 + 0.16 * sin(2.4 * v + 0.9 + t * 0.18);
  float r = (0.50 + 0.27 * cos(1.55 * u)) * petal * swell * breathe + fold;
  vec3 p;
  p.x = 1.42 * u + 0.12 * sin(1.6 * v + 0.4 * t);
  p.y = r * cos(curl + twist) + wave;
  p.z = r * sin(curl + twist) + 0.34 * cos(1.05 * u + 0.25) + 0.10 * sin(2.1 * v - 0.4 * t);
  return p;
}

void main() {
  float seed = aPoint.z;
  float grain = fract(seed * 7.13);
  float t = uTime;
  // Sub-cell jitter: a perfectly regular lattice reads as a wireframe and
  // produces moire at high density. A fraction of one grid cell turns the same
  // point count into an organic grain with no extra cost.
  float u = aPoint.x + (seed - 0.5) * 0.017;
  float v = aPoint.y + (grain - 0.5) * 0.019;

  vec3 p = fabric(u, v, t);

  // Surface normal from two finite differences: this is what gives the sheet
  // real folds (a normal-less point cloud reads as flat noise).
  float e = 0.03;
  vec3 pu = fabric(u + e, v, t) - p;
  vec3 pv = fabric(u, v + e, t) - p;
  vec3 n = normalize(cross(pu, pv));

  // Slow, incommensurate camera drift: two rotations, never a loop.
  float yaw = 0.24 * sin(t * 0.13) + 0.09 * sin(t * 0.29 + 1.7);
  float pitch = -0.10 + 0.05 * sin(t * 0.21 + 0.6);
  vec3 q;
  q.x = p.x * cos(yaw) + p.z * sin(yaw);
  q.z = -p.x * sin(yaw) + p.z * cos(yaw);
  q.y = p.y * cos(pitch) - q.z * sin(pitch);
  q.z = p.y * sin(pitch) + q.z * cos(pitch);

  // A fixed ~4 degree roll keeps the silhouette off the horizontal axis, so the
  // composition reads as a camera framing rather than a centred diagram.
  const float ROLL = -0.075;
  vec2 rolled = vec2(
    q.x * cos(ROLL) - q.y * sin(ROLL),
    q.x * sin(ROLL) + q.y * cos(ROLL));
  float distance = uCam - q.z;
  gl_Position = vec4(rolled.x * uScale / uAspect, rolled.y * uScale, 0.0, distance);

  // Two-sided silk lighting: a cool key from the upper left plus a broader
  // fill, so folds read in both themes instead of one side going black.
  vec3 keyDir = normalize(vec3(-0.42, 0.68, 0.60));
  vec3 fillDir = normalize(vec3(0.55, -0.32, 0.77));
  float key = abs(dot(n, keyDir));
  float fill = abs(dot(n, fillDir));
  float veil = 1.0 - abs(n.z);
  float lum = 0.20 + 0.62 * key + 0.30 * fill + 0.24 * veil * veil;

  // Depth: near points are brighter, larger and slightly more opaque.
  float depth = clamp((q.z + 1.25) / 2.5, 0.0, 1.0);
  float near = smoothstep(0.1, 1.0, depth);

  // Per-particle character: brightness varies a little, and each particle
  // breathes on its own phase so the cloud shimmers instead of pulsing.
  float twinkle = 0.86 + 0.14 * sin(t * (0.45 + 0.8 * seed) + seed * 6.2831);
  float shade = clamp(lum * (0.6 + 0.5 * near) + 0.12 * seed, 0.0, 1.0);
  vColor = mix(uDeep, uBright, shade);

  // Fade the free edges and the surfaces seen exactly edge-on: a sheet seen
  // edge-on stacks every particle on one line, which reads as a scribble.
  // The fade boundary is wobbled along the weave: a linear fade cut the sheet
  // along a screen-straight line, which read as a crop rather than an edge.
  float wobbleV = 0.035 * sin(u * 6.7 + 1.1) + 0.018 * sin(u * 17.0 - 0.4);
  float wobbleU = 0.030 * sin(v * 8.3 - 0.6) + 0.015 * sin(v * 21.0 + 2.2);
  float edge = (1.0 - smoothstep(0.84 + wobbleV, 0.99 + wobbleV, abs(v)))
             * (1.0 - smoothstep(0.90 + wobbleU, 0.99 + wobbleU, abs(u)));
  float grazing = mix(1.0, 0.34, veil * veil);
  vAlpha = uIntensity * (0.24 + 0.62 * lum) * (0.45 + 0.55 * near) * edge * grazing * twinkle;

  // GLSL ES 1.00 rejects a trailing comma in an argument list.
  // Edge-on surfaces lose both opacity and size: a stack of full-size particles
  // seen along the sheet reads as a comb, which is the moire in the fold.
  gl_PointSize = clamp(
    uDpr * (1.2 + 1.6 * lum) * (0.72 + 0.56 * seed) * (uCam / distance) * mix(1.0, 0.8, veil),
    1.0,
    uMaxPoint);
}`;

const FRAGMENT = `
precision mediump float;
varying vec3 vColor;
varying float vAlpha;
void main() {
  float r = length(gl_PointCoord - vec2(0.5)) * 2.0;
  if (r > 1.0) discard;
  // Soft round sprite with a solid core: fine grain instead of square pixels.
  float a = smoothstep(1.0, 0.12, r) * vAlpha;
  // Premultiplied output: the drawing buffer composites over the page without
  // additive blow-out, which is what turned the light-mode centre grey-white.
  gl_FragColor = vec4(vColor * a, a);
}`;

function initialQuality(): Quality {
  const device = navigator as Navigator & {
    deviceMemory?: number;
    connection?: { saveData?: boolean };
  };
  if (device.connection?.saveData || (device.deviceMemory ?? 8) <= 2) return 0;
  if ((device.hardwareConcurrency || 4) <= 4 || (device.deviceMemory ?? 8) <= 4) return 1;
  return 2;
}

/**
 * Allocate geometry once per quality tier. `aPoint.xy` is the fabric's (u, v)
 * parameter, `aPoint.z` is a stable per-particle hash (never animated on CPU).
 */
function pointsFor(quality: Quality): Float32Array {
  const [columns, rows] = ([[76, 52], [124, 84], [168, 108]] as const)[quality];
  const points = new Float32Array(columns * rows * 3);
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const offset = (row * columns + column) * 3;
      points[offset] = (column / (columns - 1)) * 2 - 1;
      points[offset + 1] = (row / (rows - 1)) * 2 - 1;
      points[offset + 2] = ((column * 17 + row * 31) % 101) / 100;
    }
  }
  return points;
}

function isDarkTheme(): boolean {
  const root = document.documentElement;
  return root.classList.contains('dark') || root.dataset.theme === 'dark';
}

function createRenderer(canvas: HTMLCanvasElement): Renderer | null {
  const gl = canvas.getContext('webgl', {
    alpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: true,
    failIfMajorPerformanceCaveat: true,
    preserveDrawingBuffer: false,
    powerPreference: 'low-power',
  });
  if (!gl) return null;
  const shaders: WebGLShader[] = [];
  let program: WebGLProgram | null = null;
  let buffer: WebGLBuffer | null = null;
  const release = (contextLost = false) => {
    if (contextLost) return;
    gl.useProgram(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    if (buffer) gl.deleteBuffer(buffer);
    if (program) gl.deleteProgram(program);
    for (const shader of shaders) gl.deleteShader(shader);
  };
  try {
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
      const shader = gl.createShader(type);
      if (!shader) throw new Error('Shader allocation failed');
      shaders.push(shader);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error('Shader unavailable');
    }
    program = gl.createProgram();
    if (!program) throw new Error('Program allocation failed');
    for (const shader of shaders) gl.attachShader(program, shader);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Program unavailable');
    gl.useProgram(program);
    buffer = gl.createBuffer();
    if (!buffer) throw new Error('Geometry allocation failed');
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    const point = gl.getAttribLocation(program, 'aPoint');
    if (point < 0) throw new Error('Point attribute unavailable');
    gl.enableVertexAttribArray(point);
    gl.vertexAttribPointer(point, 3, gl.FLOAT, false, 0, 0);
    const timeUniform = gl.getUniformLocation(program, 'uTime');
    const aspectUniform = gl.getUniformLocation(program, 'uAspect');
    const dprUniform = gl.getUniformLocation(program, 'uDpr');
    const scaleUniform = gl.getUniformLocation(program, 'uScale');
    const camUniform = gl.getUniformLocation(program, 'uCam');
    const maxPointUniform = gl.getUniformLocation(program, 'uMaxPoint');
    const deepUniform = gl.getUniformLocation(program, 'uDeep');
    const brightUniform = gl.getUniformLocation(program, 'uBright');
    const intensityUniform = gl.getUniformLocation(program, 'uIntensity');
    const pointRange = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE) as Float32Array;
    gl.uniform1f(maxPointUniform, pointRange?.[1] ?? 16);
    gl.uniform1f(camUniform, CAMERA);
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    // Premultiplied "over": the shader writes colour * alpha, so dense areas
    // converge on the fabric's own colour instead of saturating to white.
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0, 0, 0, 0);
    let quality = initialQuality();
    let count = 0;
    const upload = () => {
      const points = pointsFor(quality);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, points, gl.STATIC_DRAW);
      count = points.length / 3;
    };
    const resize = () => {
      const { width, height } = canvas.getBoundingClientRect();
      if (width <= 0 || height <= 0) return;
      const maxPixels = quality === 0 ? 520_000 : quality === 1 ? 900_000 : 1_500_000;
      const dpr = Math.min(
        window.devicePixelRatio || 1,
        quality === 0 ? 1 : 1.75,
        Math.max(0.75, Math.sqrt(maxPixels / (width * height))),
      );
      const pixelWidth = Math.max(1, Math.round(width * dpr));
      const pixelHeight = Math.max(1, Math.round(height * dpr));
      if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
      if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
      gl.viewport(0, 0, canvas.width, canvas.height);
      const aspect = width / height;
      // Fit the whole fabric inside the canvas at every aspect ratio: the
      // silhouette is never cropped on a narrow phone or stretched on desktop.
      const scale = NDC_FIT / Math.max(VIEW_Y, VIEW_X / aspect);
      gl.uniform1f(aspectUniform, aspect);
      gl.uniform1f(dprUniform, dpr);
      gl.uniform1f(scaleUniform, scale);
    };
    const setPalette = (palette: Palette) => {
      gl.uniform3f(deepUniform, palette.deep[0], palette.deep[1], palette.deep[2]);
      gl.uniform3f(brightUniform, palette.bright[0], palette.bright[1], palette.bright[2]);
      gl.uniform1f(intensityUniform, palette.intensity);
    };
    upload();
    setPalette(isDarkTheme() ? DARK_PALETTE : LIGHT_PALETTE);
    resize();
    return {
      draw(time) {
        if (gl.isContextLost()) return false;
        gl.uniform1f(timeUniform, time);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.POINTS, 0, count);
        return true;
      },
      resize,
      reduceQuality() {
        if (quality === 0) return;
        quality = (quality - 1) as Quality;
        upload();
        resize();
      },
      setPalette,
      dispose: release,
    };
  } catch {
    release(gl.isContextLost());
    return null;
  }
}

/** Decorative, welcome-only visual. No React updates occur in the render loop. */
export const WelcomeSculpture = memo(function WelcomeSculpture() {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas) return;
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let renderer: Renderer | null = null;
    let frame: number | null = null;
    let disposed = false;
    let lost = false;
    let failed = false;
    let reduced = motion?.matches ?? false;
    // Do not initialize a GPU context until visibility is established.
    // Without visibility tracking, prefer the still fallback to an unpausable loop.
    let inView = false;
    let elapsed = 0;
    let previous: number | null = null;
    let samples = 0;
    let intervalTotal = 0;
    const stop = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      previous = null;
      samples = 0;
      intervalTotal = 0;
      if (host.dataset.mode === 'running') host.dataset.mode = 'paused';
    };
    const renderFrame = (timestamp: number) => {
      frame = null;
      if (disposed || lost || reduced || !inView || document.hidden || !renderer) return;
      if (previous !== null) {
        const interval = Math.max(0, timestamp - previous);
        elapsed += Math.min(interval, 64) / 1000;
        intervalTotal += interval;
        samples += 1;
        // A sustained slow frame cadence lowers density and DPR, never per-frame geometry.
        if (samples >= 120) {
          if (intervalTotal / samples > 24) renderer.reduceQuality();
          intervalTotal = 0;
          samples = 0;
        }
      }
      previous = timestamp;
      if (!renderer.draw(elapsed)) {
        stop();
        return;
      }
      host.dataset.ready = 'true';
      host.dataset.mode = 'running';
      frame = requestAnimationFrame(renderFrame);
    };
    const sync = () => {
      stop();
      if (disposed || lost || reduced || !inView || document.hidden || failed) return;
      if (!renderer) {
        try {
          renderer = createRenderer(canvas);
        } catch {
          renderer = null;
        }
        if (!renderer) {
          failed = true;
          host.dataset.mode = 'fallback';
          return;
        }
      }
      frame = requestAnimationFrame(renderFrame);
    };
    const resize = () => {
      renderer?.resize();
    };
    // Theme changes only re-tune uniforms; the GL context and geometry survive.
    const onThemeChange = () => {
      renderer?.setPalette(isDarkTheme() ? DARK_PALETTE : LIGHT_PALETTE);
    };
    const themeObserver =
      typeof MutationObserver === 'undefined'
        ? null
        : new MutationObserver(onThemeChange);
    themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme'],
    });
    let dprQuery: MediaQueryList | null = null;
    const onDprChange = () => {
      resize();
      watchDpr();
    };
    const watchDpr = () => {
      dprQuery?.removeEventListener('change', onDprChange);
      dprQuery =
        window.matchMedia?.('(resolution: ' + (window.devicePixelRatio || 1) + 'dppx)') ?? null;
      dprQuery?.addEventListener('change', onDprChange, { once: true });
    };
    const onMotion = () => {
      reduced = motion?.matches ?? false;
      if (reduced) {
        stop();
        renderer?.dispose();
        renderer = null;
        canvas.width = 1;
        canvas.height = 1;
        host.dataset.ready = 'false';
        host.dataset.mode = 'fallback';
      }
      sync();
    };
    const onContextLost = (event: Event) => {
      event.preventDefault();
      lost = true;
      stop();
      renderer?.dispose(true);
      renderer = null;
      host.dataset.ready = 'false';
      host.dataset.mode = 'fallback';
    };
    const onContextRestored = () => {
      lost = false;
      failed = false;
      sync();
    };
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver(
            (entries) => {
              const entry = entries.find((item) => item.target === host);
              if (!entry) return;
              inView = entry.isIntersecting;
              sync();
            },
            { threshold: 0.01 },
          );
    const resizeObserver =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resize);
    observer?.observe(host);
    resizeObserver?.observe(canvas);
    window.addEventListener('resize', resize);
    watchDpr();
    document.addEventListener('visibilitychange', sync);
    motion?.addEventListener('change', onMotion);
    canvas.addEventListener('webglcontextlost', onContextLost);
    canvas.addEventListener('webglcontextrestored', onContextRestored);
    sync();
    return () => {
      disposed = true;
      stop();
      observer?.disconnect();
      resizeObserver?.disconnect();
      themeObserver?.disconnect();
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', sync);
      motion?.removeEventListener('change', onMotion);
      dprQuery?.removeEventListener('change', onDprChange);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
      renderer?.dispose(lost);
      renderer = null;
      // Release the drawing buffer too; no context-loss restoration is needed after unmount.
      canvas.width = 1;
      canvas.height = 1;
    };
  }, []);

  return (
    <div
      className="kv-welcome-sculpture"
      ref={hostRef}
      aria-hidden="true"
      data-testid="welcome-sculpture"
      data-mode="fallback"
      data-ready="false"
    >
      <canvas ref={canvasRef} className="kv-welcome-sculpture-canvas" tabIndex={-1} />
    </div>
  );
});
