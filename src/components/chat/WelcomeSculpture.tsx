'use client';

import { memo, useEffect, useRef } from 'react';
import '@/styles/welcome-sculpture.css';

type Quality = 0 | 1 | 2;
type Renderer = {
  draw: (time: number) => boolean;
  resize: () => void;
  reduceQuality: () => void;
  dispose: (contextLost?: boolean) => void;
};

const VERTEX = `
precision highp float;
attribute vec3 aPoint;
uniform float uTime;
uniform float uAspect;
uniform float uDpr;
uniform float uMaxPoint;
varying vec3 vColor;
varying float vAlpha;
void main() {
  float u = aPoint.x;
  float v = aPoint.y;
  float t = uTime * 0.22;
  // A broad, folded textile with an asymmetric spine, never a spherical cloud.
  float twist = u * 1.72 + 0.38 * sin(u * 2.8 + t);
  float wave = 0.32 * sin(u * 4.1 - v * 2.4 + t)
             + 0.14 * cos(v * 5.2 + u * 2.0 - t * 0.7);
  float edge = 0.78 + 0.22 * cos(u * 2.1 + 0.5);
  float across = v * edge;
  vec3 p = vec3(u * 2.65,
    across * cos(twist) + 0.54 * sin(u * 2.3) - u * 0.15,
    across * sin(twist) + wave);
  p.x += 0.18 * sin(v * 2.8 + u * 1.4 + t * 0.4);
  p.y += 0.06 * sin(u * 5.0 + v * 3.0 - t);
  // Fixed camera tilt plus restrained breathing gives real perspective depth.
  float angle = 0.32 + 0.06 * sin(t * 0.3);
  p.xz = mat2(cos(angle), -sin(angle), sin(angle), cos(angle)) * p.xz;
  p.yz = mat2(0.98, -0.199, 0.199, 0.98) * p.yz;
  float distance = 4.8 - p.z;
  float fit = min(1.0, uAspect / 1.85);
  gl_Position = vec4(p.x * 2.25 * fit / uAspect, p.y * 2.25 * fit, 0.0, distance);
  float nearLight = clamp((p.z + 1.4) / 2.8, 0.0, 1.0);
  float crest = pow(0.5 + 0.5 * sin(u * 4.0 + v * 2.0 + t), 5.0);
  vColor = mix(vec3(0.025, 0.19, 0.65), vec3(0.13, 0.63, 1.0), nearLight);
  vColor = mix(vColor, vec3(0.55, 0.85, 1.0), crest * 0.38);
  float taper = 1.0 - smoothstep(0.76, 1.0, abs(u));
  vAlpha = (0.20 + nearLight * 0.45) * taper * (0.75 + 0.25 * aPoint.z);
  gl_PointSize = min(uMaxPoint, (1.25 + nearLight * 1.1) * uDpr * 4.8 / distance);
}`;

const FRAGMENT = `
precision mediump float;
varying vec3 vColor;
varying float vAlpha;
void main() {
  float r = length(gl_PointCoord - vec2(0.5)) * 2.0;
  if (r > 1.0) discard;
  float halo = exp(-4.0 * r * r);
  float core = 1.0 - smoothstep(0.0, 0.45, r);
  gl_FragColor = vec4(vColor, (halo * 0.48 + core * 0.52) * vAlpha);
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

/** Allocate geometry once per quality tier; all ongoing deformation lives on the GPU. */
function pointsFor(quality: Quality): Float32Array {
  const [columns, rows] = ([[80, 56], [128, 88], [176, 112]] as const)[quality];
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
    const maxPointUniform = gl.getUniformLocation(program, 'uMaxPoint');
    const pointRange = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE) as Float32Array;
    gl.uniform1f(maxPointUniform, pointRange?.[1] ?? 16);
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    // The final drawing buffer is premultiplied for the browser compositor.
    // Accumulate light in RGB, but keep alpha as coverage rather than alpha squared.
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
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
      const maxPixels = quality === 0 ? 650_000 : quality === 1 ? 1_000_000 : 1_600_000;
      const dpr = Math.min(window.devicePixelRatio || 1, quality === 0 ? 1 : 1.75,
        Math.sqrt(maxPixels / (width * height)));
      const pixelWidth = Math.max(1, Math.round(width * dpr));
      const pixelHeight = Math.max(1, Math.round(height * dpr));
      if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
      if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform1f(aspectUniform, width / height);
      gl.uniform1f(dprUniform, dpr);
    };
    upload();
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
      if (!renderer.draw(elapsed)) { stop(); return; }
      host.dataset.ready = 'true';
      host.dataset.mode = 'running';
      frame = requestAnimationFrame(renderFrame);
    };
    const sync = () => {
      stop();
      if (disposed || lost || reduced || !inView || document.hidden || failed) return;
      if (!renderer) {
        try { renderer = createRenderer(canvas); } catch { renderer = null; }
        if (!renderer) { failed = true; host.dataset.mode = 'fallback'; return; }
      }
      frame = requestAnimationFrame(renderFrame);
    };
    const resize = () => { renderer?.resize(); };
    let dprQuery: MediaQueryList | null = null;
    const onDprChange = () => { resize(); watchDpr(); };
    const watchDpr = () => {
      dprQuery?.removeEventListener('change', onDprChange);
      dprQuery = window.matchMedia?.(
        '(resolution: ' + (window.devicePixelRatio || 1) + 'dppx)',
      ) ?? null;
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
    const onContextRestored = () => { lost = false; failed = false; sync(); };
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(
      (entries) => {
        const entry = entries.find((item) => item.target === host);
        if (!entry) return;
        inView = entry.isIntersecting;
        sync();
      }, { threshold: 0.01 },
    );
    const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resize);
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
    <div className="kv-welcome-sculpture" ref={hostRef} aria-hidden="true"
      data-testid="welcome-sculpture" data-mode="fallback" data-ready="false">
      <canvas ref={canvasRef} className="kv-welcome-sculpture-canvas" tabIndex={-1} />
    </div>
  );
});
