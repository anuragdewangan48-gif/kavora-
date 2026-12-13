import { act, fireEvent, render, screen, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerDock } from '@/components/chat/ComposerDock';
import {
  CLEAR_RESUME_DELAY_MS,
  ROTATING_PLACEHOLDER_PROMPTS,
  ROTATION_INTERVAL_MS,
} from '@/components/chat/AnimatedPromptPlaceholder';

const baseProps = {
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
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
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

describe('intelligent animated composer placeholder', () => {
  it('rotates through all 8 prompts every ~2.8s with vertical exit/enter classes without changing input value', () => {
    const { container } = render(<ComposerDock {...baseProps} />);
    const input = screen.getByLabelText('Message Kavora') as HTMLTextAreaElement;
    const layer = container.querySelector('[data-testid="animated-prompt"]')!;

    expect(layer).toHaveAttribute('data-state', 'visible');
    expect(container.querySelector('[data-testid="animated-prompt-text"]')?.textContent).toBe(
      ROTATING_PLACEHOLDER_PROMPTS[0],
    );
    expect(input.value).toBe('');

    for (let i = 1; i < ROTATING_PLACEHOLDER_PROMPTS.length; i += 1) {
      act(() => {
        vi.advanceTimersByTime(ROTATION_INTERVAL_MS);
      });
      const activeText = container.querySelector('[data-testid="animated-prompt-text"]');
      expect(activeText?.textContent).toBe(ROTATING_PLACEHOLDER_PROMPTS[i]);
      expect(activeText).toHaveClass('kv-composer-prompt-enter');
      expect(container.querySelector('.kv-composer-prompt-exit')).toBeTruthy();
      expect(input.value).toBe('');
    }

    // Wraps back to prompt 0 after the 8th prompt.
    act(() => {
      vi.advanceTimersByTime(ROTATION_INTERVAL_MS);
    });
    expect(container.querySelector('[data-testid="animated-prompt-text"]')?.textContent).toBe(
      ROTATING_PLACEHOLDER_PROMPTS[0],
    );
  });

  it('stops immediately on first character typed and never modifies user text', () => {
    const { container } = render(<ComposerDock {...baseProps} />);
    const input = screen.getByLabelText('Message Kavora') as HTMLTextAreaElement;
    const layer = container.querySelector('[data-testid="animated-prompt"]')!;

    // The decorative layer remains mounted while focus styling hides it.
    fireEvent.focus(input);
    expect(layer).toHaveAttribute('data-state', 'visible');

    // Typing a single character immediately stops and hides the placeholder.
    fireEvent.change(input, { target: { value: 'H' } });
    expect(layer).toHaveAttribute('data-state', 'hidden');
    expect(input.value).toBe('H');

    // Typing a full message leaves text completely unchanged and keeps placeholder hidden.
    fireEvent.change(input, { target: { value: 'Hello Kavora, write tests' } });
    act(() => {
      vi.advanceTimersByTime(ROTATION_INTERVAL_MS * 2);
    });
    expect(layer).toHaveAttribute('data-state', 'hidden');
    expect(input.value).toBe('Hello Kavora, write tests');
  });

  it('waits ~700ms after manual input clear before resuming rotation, and cancels if user types again', () => {
    const { container } = render(<ComposerDock {...baseProps} />);
    const input = screen.getByLabelText('Message Kavora') as HTMLTextAreaElement;
    const layer = container.querySelector('[data-testid="animated-prompt"]')!;

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'Draft text' } });
    expect(layer).toHaveAttribute('data-state', 'hidden');

    // Clear input manually: must stay hidden during the ~700ms delay.
    fireEvent.change(input, { target: { value: '' } });
    expect(layer).toHaveAttribute('data-state', 'hidden');

    act(() => {
      vi.advanceTimersByTime(CLEAR_RESUME_DELAY_MS - 100);
    });
    expect(layer).toHaveAttribute('data-state', 'hidden');

    // Type again before 700ms expires: cancels pending resumption.
    fireEvent.change(input, { target: { value: 'x' } });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(layer).toHaveAttribute('data-state', 'hidden');

    // Clear again and let full 700ms elapse: rotation resumes.
    fireEvent.change(input, { target: { value: '' } });
    act(() => {
      vi.advanceTimersByTime(CLEAR_RESUME_DELAY_MS);
    });
    expect(layer).toHaveAttribute('data-state', 'visible');
    expect(container.querySelector('[data-testid="animated-prompt-text"]')?.textContent).toBe(
      ROTATING_PLACEHOLDER_PROMPTS[1],
    );

    // Continues rotating every 2.8s after resuming.
    act(() => {
      vi.advanceTimersByTime(ROTATION_INTERVAL_MS);
    });
    expect(container.querySelector('[data-testid="animated-prompt-text"]')?.textContent).toBe(
      ROTATING_PLACEHOLDER_PROMPTS[2],
    );
  });

  it('resumes rotation when composer becomes empty after message submission (even while streaming)', () => {
    const onSend = vi.fn(() => true);
    const { container, rerender } = render(<ComposerDock {...baseProps} onSend={onSend} />);
    const input = screen.getByLabelText('Message Kavora') as HTMLTextAreaElement;
    const layer = container.querySelector('[data-testid="animated-prompt"]')!;

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'A real message' } });
    expect(layer).toHaveAttribute('data-state', 'hidden');

    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('A real message', false, false, false, []);
    expect(input.value).toBe('');

    // Simulate parent entering streaming state right after submission.
    rerender(<ComposerDock {...baseProps} onSend={onSend} streaming />);
    expect(layer).toHaveAttribute('data-state', 'visible');
    expect(container.querySelector('[data-testid="animated-prompt-text"]')?.textContent).toBe(
      ROTATING_PLACEHOLDER_PROMPTS[1],
    );

    act(() => {
      vi.advanceTimersByTime(ROTATION_INTERVAL_MS);
    });
    expect(container.querySelector('[data-testid="animated-prompt-text"]')?.textContent).toBe(
      ROTATING_PLACEHOLDER_PROMPTS[2],
    );
  });

  it('keeps placeholder decorative, hides during IME composition, and introduces no shortcut indicators', () => {
    const { container } = render(<ComposerDock {...baseProps} />);
    const layer = container.querySelector('[data-testid="animated-prompt"]')!;
    const input = screen.getByLabelText('Message Kavora');

    expect(layer).toHaveAttribute('aria-hidden', 'true');
    expect(layer.textContent).not.toMatch(/Tab|⌘|Ctrl|Enter/);

    fireEvent.compositionStart(input);
    expect(layer).toHaveAttribute('data-state', 'hidden');
    fireEvent.compositionEnd(input);
    act(() => {
      vi.advanceTimersByTime(CLEAR_RESUME_DELAY_MS);
    });
    expect(layer).toHaveAttribute('data-state', 'visible');
  });

  it('uses the static native placeholder when prefers-reduced-motion is enabled', () => {
    reducedMotion = true;
    const { container } = render(<ComposerDock {...baseProps} />);
    expect(container.querySelector('[data-testid="animated-prompt"]')).toBeNull();
    expect(screen.getByLabelText('Message Kavora')).toHaveAttribute(
      'placeholder',
      'Message Kavora…',
    );

    reducedMotion = false;
    act(() => motionListener?.({ matches: false } as MediaQueryListEvent));
    expect(container.querySelector('[data-testid="animated-prompt"]')).toBeTruthy();
  });

  it('pauses rotation and CSS animation while the browser tab is hidden and resumes on visibility', () => {
    const { container } = render(<ComposerDock {...baseProps} />);
    const layer = container.querySelector('[data-testid="animated-prompt"]')!;

    act(() => {
      vi.advanceTimersByTime(ROTATION_INTERVAL_MS / 2);
    });
    expect(container.querySelector('[data-testid="animated-prompt-text"]')?.textContent).toBe(
      ROTATING_PLACEHOLDER_PROMPTS[0],
    );

    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    fireEvent(document, new Event('visibilitychange'));
    expect(layer).toHaveClass('kv-composer-prompt-paused');

    act(() => {
      vi.advanceTimersByTime(ROTATION_INTERVAL_MS * 3);
    });
    expect(container.querySelector('[data-testid="animated-prompt-text"]')?.textContent).toBe(
      ROTATING_PLACEHOLDER_PROMPTS[0],
    );

    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    fireEvent(document, new Event('visibilitychange'));
    expect(layer).not.toHaveClass('kv-composer-prompt-paused');

    act(() => {
      vi.advanceTimersByTime(ROTATION_INTERVAL_MS / 2);
    });
    expect(container.querySelector('[data-testid="animated-prompt-text"]')?.textContent).toBe(
      ROTATING_PLACEHOLDER_PROMPTS[1],
    );
  });
});
