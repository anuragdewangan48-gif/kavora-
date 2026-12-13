import { act, fireEvent, render, screen, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerDock } from '@/components/chat/ComposerDock';

const props = {
  streaming: false,
  onSend: vi.fn(() => true),
  onStop: vi.fn(),
  extended: false,
  onExtendedChange: vi.fn(),
};
let reducedMotion = false;
let motionListener: ((event: MediaQueryListEvent) => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  reducedMotion = false;
  motionListener = undefined;
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      get matches() {
        return reducedMotion;
      },
      addEventListener: (_: string, listener: (event: MediaQueryListEvent) => void) => {
        motionListener = listener;
      },
      removeEventListener: vi.fn(),
    })),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('animated composer placeholder', () => {
  it('types, pauses, erases and advances without changing the input', () => {
    const { container } = render(<ComposerDock {...props} />);
    const input = screen.getByLabelText('Message Kavora') as HTMLTextAreaElement;
    const text = container.querySelector('[data-testid="animated-prompt-text"]')!;
    act(() => {
      vi.advanceTimersByTime(30 * 34);
    });
    expect(text.textContent).toBe('Explain this topic in simple words');
    expect(input.value).toBe('');
    act(() => {
      vi.advanceTimersByTime(1000 + 20 * 34 + 180 + 90);
    });
    expect(text.textContent).toBe('Hel');
  });

  it('hides on focus and while populated, and resumes after empty blur', () => {
    const { container } = render(<ComposerDock {...props} />);
    const input = screen.getByLabelText('Message Kavora');
    expect(container.querySelector('[data-testid="animated-prompt"]')).toBeTruthy();
    fireEvent.focus(input);
    expect(container.querySelector('[data-testid="animated-prompt"]')).toBeNull();
    fireEvent.change(input, { target: { value: 'Hello' } });
    fireEvent.blur(input);
    expect(container.querySelector('[data-testid="animated-prompt"]')).toBeNull();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    expect(container.querySelector('[data-testid="animated-prompt"]')).toBeTruthy();
  });

  it('keeps the animation decorative and preserves keyboard submission', () => {
    const onSend = vi.fn(() => true);
    const { container } = render(<ComposerDock {...props} onSend={onSend} />);
    expect(container.querySelector('[data-testid="animated-prompt"]')).toHaveAttribute(
      'aria-hidden',
      'true',
    );
    const input = screen.getByLabelText('Message Kavora');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'A real message' } });
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('A real message', false, false, false, []);
  });

  it('uses the static placeholder when reduced motion is enabled', () => {
    reducedMotion = true;
    const { container } = render(<ComposerDock {...props} />);
    expect(container.querySelector('[data-testid="animated-prompt"]')).toBeNull();
    expect(screen.getByLabelText('Message Kavora')).toHaveAttribute(
      'placeholder',
      'Message Kavora…',
    );
    reducedMotion = false;
    act(() => motionListener?.({ matches: false } as MediaQueryListEvent));
    expect(container.querySelector('[data-testid="animated-prompt"]')).toBeTruthy();
  });

  it('pauses timers in hidden tabs and resumes on visibility', () => {
    const { container } = render(<ComposerDock {...props} />);
    const text = container.querySelector('[data-testid="animated-prompt-text"]')!;
    act(() => {
      vi.advanceTimersByTime(90);
    });
    expect(text.textContent).toBe('Exp');
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    fireEvent(document, new Event('visibilitychange'));
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(text.textContent).toBe('Exp');
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    fireEvent(document, new Event('visibilitychange'));
    act(() => {
      vi.advanceTimersByTime(30);
    });
    expect(text.textContent).toBe('Expl');
  });
});
