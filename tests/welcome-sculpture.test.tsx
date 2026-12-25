import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WelcomeSculpture } from '@/components/chat/WelcomeSculpture';

function mockGl() {
  return {
    VERTEX_SHADER: 35633, FRAGMENT_SHADER: 35632, COMPILE_STATUS: 35713,
    LINK_STATUS: 35714, ARRAY_BUFFER: 34962, STATIC_DRAW: 35044,
    FLOAT: 5126, ALIASED_POINT_SIZE_RANGE: 33901, DEPTH_TEST: 2929,
    BLEND: 3042, SRC_ALPHA: 770, ONE: 1, ONE_MINUS_SRC_ALPHA: 771, COLOR_BUFFER_BIT: 16384, POINTS: 0,
    createShader: vi.fn(() => ({})), shaderSource: vi.fn(), compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true), createProgram: vi.fn(() => ({})),
    attachShader: vi.fn(), linkProgram: vi.fn(), getProgramParameter: vi.fn(() => true),
    useProgram: vi.fn(), createBuffer: vi.fn(() => ({})), bindBuffer: vi.fn(),
    getAttribLocation: vi.fn(() => 0), enableVertexAttribArray: vi.fn(), vertexAttribPointer: vi.fn(),
    getUniformLocation: vi.fn(() => ({})), getParameter: vi.fn(() => new Float32Array([1, 64])),
    uniform1f: vi.fn(), uniform3f: vi.fn(), disable: vi.fn(), enable: vi.fn(),
    blendFuncSeparate: vi.fn(), clearColor: vi.fn(),
    bufferData: vi.fn(), viewport: vi.fn(), isContextLost: vi.fn(() => false), clear: vi.fn(),
    drawArrays: vi.fn(), deleteShader: vi.fn(), deleteProgram: vi.fn(), deleteBuffer: vi.fn(),
  };
}

let gl: ReturnType<typeof mockGl>;
let frames: Map<number, FrameRequestCallback>;
let nextFrame: number;
const callbacks: {
  intersection?: IntersectionObserverCallback;
  motion?: () => void;
  resolution?: () => void;
} = {};
const disconnectIntersection = vi.fn();
const disconnectResize = vi.fn();
const motion = {
  matches: false,
  addEventListener: vi.fn((_type: string, listener: () => void) => { callbacks.motion = listener; }),
  removeEventListener: vi.fn(),
};
const resolution = {
  matches: true,
  addEventListener: vi.fn((_type: string, listener: () => void) => { callbacks.resolution = listener; }),
  removeEventListener: vi.fn(),
};
let hiddenDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  gl = mockGl();
  frames = new Map();
  nextFrame = 1;
  callbacks.intersection = undefined;
  callbacks.motion = undefined;
  motion.matches = false;
  motion.addEventListener.mockClear();
  motion.removeEventListener.mockClear();
  disconnectIntersection.mockClear();
  disconnectResize.mockClear();
  hiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden');
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => gl as unknown as WebGLRenderingContext);
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, top: 0, left: 0, right: 800, bottom: 400, width: 800, height: 400,
    toJSON: () => ({}),
  });
  vi.stubGlobal('devicePixelRatio', 1);
  vi.spyOn(navigator, 'hardwareConcurrency', 'get').mockReturnValue(8);
  vi.stubGlobal('matchMedia', vi.fn((query: string) => query.includes('prefers-reduced-motion') ? motion : resolution));
  vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
    const id = nextFrame++;
    frames.set(id, callback);
    return id;
  }));
  vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => { frames.delete(id); }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: IntersectionObserverCallback) { callbacks.intersection = callback; }
    observe() {}
    disconnect() { disconnectIntersection(); }
  });
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() { disconnectResize(); }
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (hiddenDescriptor) Object.defineProperty(document, 'hidden', hiddenDescriptor);
  else Reflect.deleteProperty(document, 'hidden');
});

function intersect(visible: boolean) {
  const host = screen.getByTestId('welcome-sculpture');
  act(() => callbacks.intersection?.(
    [{
      target: host,
      isIntersecting: visible,
      intersectionRatio: visible ? 1 : 0,
      boundingClientRect: host.getBoundingClientRect(),
      intersectionRect: host.getBoundingClientRect(),
      rootBounds: null,
      time: 0,
    }],
    {} as IntersectionObserver,
  ));
}
function step(timestamp: number) {
  const pending = [...frames.values()];
  frames.clear();
  act(() => { pending.forEach((callback) => callback(timestamp)); });
}
function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
  act(() => document.dispatchEvent(new Event('visibilitychange')));
}

describe('welcome sculpture lifecycle', () => {
  it('keeps a static fallback if visibility observation is unavailable', () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const view = render(<WelcomeSculpture />);
    expect(gl.createProgram).not.toHaveBeenCalled();
    expect(frames.size).toBe(0);
    view.unmount();
  });

  it('adapts drawing-buffer resolution when DPR changes without a CSS resize', () => {
    const view = render(<WelcomeSculpture />);
    intersect(true);
    const canvas = view.container.querySelector('canvas')!;
    expect(canvas.width).toBe(800);
    vi.stubGlobal('devicePixelRatio', 2);
    act(() => callbacks.resolution?.());
    expect(canvas.width).toBe(1400);
    expect(canvas.height).toBe(700);
    view.unmount();
  });

  it('reduces geometry density only after sustained slow frame intervals', () => {
    const view = render(<WelcomeSculpture />);
    intersect(true);
    step(0);
    const before = gl.bufferData.mock.calls.length;
    for (let index = 1; index <= 120; index += 1) step(index * 32);
    expect(gl.bufferData.mock.calls.length).toBe(before + 1);
    // Geometry is uploaded at a quality transition, never on every RAF.
    expect(gl.drawArrays).toHaveBeenCalledTimes(121);
    view.unmount();
  });

  it('defers GPU initialization until visible, uses one noninteractive canvas, and pauses offscreen or hidden', () => {
    const view = render(<WelcomeSculpture />);
    const host = screen.getByTestId('welcome-sculpture');
    expect(host).toHaveAttribute('aria-hidden', 'true');
    expect(host.querySelectorAll('canvas')).toHaveLength(1);
    expect(host.querySelector('canvas')).toHaveAttribute('tabindex', '-1');
    expect(gl.createProgram).not.toHaveBeenCalled();
    intersect(true);
    step(0);
    expect(gl.drawArrays).toHaveBeenCalledTimes(1);
    expect(host).toHaveAttribute('data-mode', 'running');
    intersect(false);
    expect(frames.size).toBe(0);
    expect(host).toHaveAttribute('data-mode', 'paused');
    intersect(true);
    setHidden(true);
    expect(frames.size).toBe(0);
    setHidden(false);
    step(32);
    expect(gl.createProgram).toHaveBeenCalledTimes(1);
    expect(gl.drawArrays).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('keeps the static fallback without allocating WebGL or RAF for reduced motion', () => {
    motion.matches = true;
    const view = render(<WelcomeSculpture />);
    intersect(true);
    expect(gl.createProgram).not.toHaveBeenCalled();
    expect(frames.size).toBe(0);
    expect(screen.getByTestId('welcome-sculpture')).toHaveAttribute('data-mode', 'fallback');
    view.unmount();
  });

  it('switches to the static fallback when motion preferences change', () => {
    const view = render(<WelcomeSculpture />);
    intersect(true);
    step(0);
    motion.matches = true;
    act(() => callbacks.motion?.());
    expect(gl.deleteBuffer).toHaveBeenCalledTimes(1);
    expect(frames.size).toBe(0);
    expect(screen.getByTestId('welcome-sculpture')).toHaveAttribute('data-ready', 'false');
    motion.matches = false;
    act(() => callbacks.motion?.());
    step(16);
    expect(gl.createProgram).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('uses the static fallback when WebGL is unavailable or shader compilation fails', () => {
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null);
    const first = render(<WelcomeSculpture />);
    intersect(true);
    expect(screen.getByTestId('welcome-sculpture')).toHaveAttribute('data-ready', 'false');
    expect(frames.size).toBe(0);
    first.unmount();
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(gl as unknown as WebGLRenderingContext);
    gl.getShaderParameter.mockReturnValue(false);
    const second = render(<WelcomeSculpture />);
    intersect(true);
    expect(gl.deleteShader).toHaveBeenCalledTimes(1);
    expect(frames.size).toBe(0);
    second.unmount();
  });

  it('handles context loss with a still fallback and rebuilds only after restoration', () => {
    const view = render(<WelcomeSculpture />);
    intersect(true);
    step(0);
    const canvas = view.container.querySelector('canvas')!;
    const lost = new Event('webglcontextlost', { cancelable: true });
    act(() => canvas.dispatchEvent(lost));
    expect(lost.defaultPrevented).toBe(true);
    expect(frames.size).toBe(0);
    expect(screen.getByTestId('welcome-sculpture')).toHaveAttribute('data-mode', 'fallback');
    // Lost resources are invalid already; avoid deleting stale handles.
    expect(gl.deleteProgram).not.toHaveBeenCalled();
    act(() => canvas.dispatchEvent(new Event('webglcontextrestored')));
    step(16);
    expect(gl.createProgram).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('releases GPU resources, frames, observers and event listeners on unmount', () => {
    const removeDocument = vi.spyOn(document, 'removeEventListener');
    const removeCanvas = vi.spyOn(HTMLCanvasElement.prototype, 'removeEventListener');
    const view = render(<WelcomeSculpture />);
    intersect(true);
    step(0);
    view.unmount();
    expect(frames.size).toBe(0);
    expect(disconnectIntersection).toHaveBeenCalledTimes(1);
    expect(disconnectResize).toHaveBeenCalledTimes(1);
    expect(gl.deleteBuffer).toHaveBeenCalledTimes(1);
    expect(gl.deleteProgram).toHaveBeenCalledTimes(1);
    expect(gl.deleteShader).toHaveBeenCalledTimes(2);
    expect(motion.removeEventListener).toHaveBeenCalledWith('change', expect.any(Function));
    expect(removeDocument).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    expect(removeCanvas).toHaveBeenCalledWith('webglcontextlost', expect.any(Function));
    expect(removeCanvas).toHaveBeenCalledWith('webglcontextrestored', expect.any(Function));
  });
  it('fits the projection to the canvas aspect so the fabric is never clipped', () => {
    const view = render(<WelcomeSculpture />);
    intersect(true);
    step(0);
    // The harness canvas is 800x400 (aspect 2). The vertical bound wins there,
    // so the projection scale is the NDC fit divided by the fabric's view-space
    // height; a hard-coded camera-only fit is what used to clip the sheet.
    const values = gl.uniform1f.mock.calls.map(([, value]) => value as number);
    expect(values.some((value) => Math.abs(value - 0.94 / 0.252) < 1e-6)).toBe(true);
    view.unmount();
  });

  it('re-tunes the palette for the active theme without rebuilding the GPU context', async () => {
    document.documentElement.classList.add('dark');
    const view = render(<WelcomeSculpture />);
    intersect(true);
    step(0);
    const darkPalette = gl.uniform3f.mock.calls.slice();
    expect(darkPalette.length).toBeGreaterThanOrEqual(2);
    expect(darkPalette[0].slice(1)).toEqual([0.012, 0.15, 0.46]);

    document.documentElement.classList.remove('dark');
    await act(async () => {
      await Promise.resolve();
    });

    // The theme mutation only rewrites colour uniforms; geometry and program
    // are untouched, so switching themes costs nothing.
    expect(gl.uniform3f.mock.calls.length).toBeGreaterThan(darkPalette.length);
    expect(gl.uniform3f.mock.calls.at(-2)?.slice(1)).toEqual([0.008, 0.17, 0.78]);
    expect(gl.createProgram).toHaveBeenCalledTimes(1);
    expect(gl.bufferData).toHaveBeenCalledTimes(1);
    view.unmount();
    document.documentElement.classList.remove('dark');
  });
});
