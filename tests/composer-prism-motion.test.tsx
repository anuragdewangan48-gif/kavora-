import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { usePrismMotion } from '@/components/chat/usePrismMotion';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('prism motion choreography', () => {
  it('eases from a 9s cycle to 1.8s and back, and pauses while hidden', () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 16));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    const animation = {
      animationName: 'kv-prism-flow-angle', playbackRate: 1,
      play: vi.fn(), pause: vi.fn(),
      updatePlaybackRate: vi.fn((rate: number) => { animation.playbackRate = rate; }),
    };
    const root = Object.assign(document.createElement('div'), {
      getAnimations: () => [animation as unknown as Animation],
    });
    const ref = { current: root };
    const view = renderHook(({ active }) => usePrismMotion(ref, active), { initialProps: { active: false } });
    act(() => vi.advanceTimersByTime(800));
    expect(animation.playbackRate).toBeCloseTo(1);
    view.rerender({ active: true });
    act(() => vi.advanceTimersByTime(350));
    expect(animation.playbackRate).toBeGreaterThan(1);
    expect(animation.playbackRate).toBeLessThan(5);
    act(() => vi.advanceTimersByTime(500));
    expect(animation.playbackRate).toBeCloseTo(5);
    view.rerender({ active: false });
    act(() => vi.advanceTimersByTime(800));
    expect(animation.playbackRate).toBeCloseTo(1);
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(animation.pause).toHaveBeenCalled();
    expect(root.dataset.prismPaused).toBe('true');
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(root.dataset.prismPaused).toBe('false');
    view.unmount();
  });
});
