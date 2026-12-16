import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerDock } from '@/components/chat/ComposerDock';
import {
  ROTATING_PLACEHOLDER_PROMPTS, TYPE_CHARACTER_MS, DELETE_CHARACTER_MS, PROMPT_PAUSE_MS,
} from '@/components/chat/AnimatedPromptPlaceholder';

const baseProps = { streaming: false, onSend: vi.fn(() => true), onStop: vi.fn(), extended: false, onExtendedChange: vi.fn() };
let reducedMotion = false;
let motionListener: ((event: MediaQueryListEvent) => void) | undefined;
const input = () => screen.getByLabelText('Message Kavora') as HTMLTextAreaElement;
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const visibleText = () => input().placeholder.replace(/\|$/, '');

beforeEach(() => {
  vi.useFakeTimers();
  reducedMotion = false;
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  vi.stubGlobal('matchMedia', vi.fn(() => ({
    get matches() { return reducedMotion; },
    addEventListener: (_: string, listener: (event: MediaQueryListEvent) => void) => { motionListener = listener; },
    removeEventListener: vi.fn(),
  })));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('native typewriter composer placeholder', () => {
  it('types, pauses, deletes, and loops all six prompts without writing input value', () => {
    const { container } = render(<ComposerDock {...baseProps} />);
    expect(container.querySelector('.kv-composer-prompt')).toBeNull();
    expect(ROTATING_PLACEHOLDER_PROMPTS).toHaveLength(6);
    for (const prompt of ROTATING_PLACEHOLDER_PROMPTS) {
      advance(prompt.length * TYPE_CHARACTER_MS);
      expect(visibleText()).toBe(prompt);
      expect(input().value).toBe('');
      advance(PROMPT_PAUSE_MS - 1);
      expect(visibleText()).toBe(prompt);
      advance(1);
      expect(visibleText()).toBe(prompt.slice(0, -1));
      advance((prompt.length - 1) * DELETE_CHARACTER_MS);
      expect(visibleText()).toBe('');
    }
    advance(TYPE_CHARACTER_MS);
    expect(visibleText()).toBe(ROTATING_PLACEHOLDER_PROMPTS[0][0]);
  });

  it('blinks the cursor while animating', () => {
    render(<ComposerDock {...baseProps} />);
    expect(input().placeholder.endsWith('|')).toBe(true);
    advance(500);
    expect(input().placeholder.endsWith('|')).toBe(false);
    advance(500);
    expect(input().placeholder.endsWith('|')).toBe(true);
  });

  it('stops immediately for real input and restarts after clearing, without obstructing focus', () => {
    render(<ComposerDock {...baseProps} />);
    fireEvent.focus(input());
    advance(100);
    expect(visibleText()).toBe(ROTATING_PLACEHOLDER_PROMPTS[0].slice(0, 2));
    fireEvent.change(input(), { target: { value: 'My own words' } });
    expect(input().placeholder).toBe('Message Kavora…');
    advance(10000);
    expect(input().value).toBe('My own words');
    fireEvent.change(input(), { target: { value: '' } });
    advance(TYPE_CHARACTER_MS);
    expect(visibleText()).toBe('T');
    expect(input().value).toBe('');
  });

  it('never animates private mode and cleans up when the mode changes', () => {
    const { rerender } = render(<ComposerDock {...baseProps} />);
    advance(200);
    rerender(<ComposerDock {...baseProps} privateMode />);
    expect(input().placeholder).toBe('Message Kavora…');
    advance(10000);
    expect(input().placeholder).toBe('Message Kavora…');
    rerender(<ComposerDock {...baseProps} />);
    advance(TYPE_CHARACTER_MS);
    expect(visibleText()).toBe('T');
  });

  it('pauses during IME composition and resumes after submission while streaming', () => {
    const { rerender } = render(<ComposerDock {...baseProps} />);
    fireEvent.compositionStart(input());
    advance(1000);
    expect(input().placeholder).toBe('Message Kavora…');
    fireEvent.compositionEnd(input());
    fireEvent.change(input(), { target: { value: 'A real message' } });
    fireEvent.keyDown(input(), { key: 'Enter', code: 'Enter' });
    expect(baseProps.onSend).toHaveBeenCalledWith('A real message', false, false, false, []);
    rerender(<ComposerDock {...baseProps} streaming />);
    advance(TYPE_CHARACTER_MS);
    expect(input().value).toBe('');
    expect(visibleText()).toBe('T');
    expect(document.querySelector('.kv-composer-root')).toHaveAttribute('data-prism-active', 'true');
  });

  it('respects reduced motion and hidden tabs', () => {
    reducedMotion = true;
    render(<ComposerDock {...baseProps} />);
    advance(1000);
    expect(input().placeholder).toBe('Message Kavora…');
    reducedMotion = false;
    act(() => motionListener?.({ matches: false } as MediaQueryListEvent));
    advance(TYPE_CHARACTER_MS);
    expect(visibleText()).toBe('T');
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    fireEvent(document, new Event('visibilitychange'));
    advance(10000);
    expect(input().placeholder).toBe('Message Kavora…');
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    fireEvent(document, new Event('visibilitychange'));
    advance(TYPE_CHARACTER_MS);
    expect(visibleText()).toBe('T');
  });
});
