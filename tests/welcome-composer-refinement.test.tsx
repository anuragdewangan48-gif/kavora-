import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ComposerDock, compactModelName } from '@/components/chat/ComposerDock';
import { ROTATING_PLACEHOLDER_PROMPTS } from '@/components/chat/AnimatedPromptPlaceholder';

const baseProps = {
  streaming: false,
  onSend: vi.fn(() => true),
  onStop: vi.fn(),
  extended: false,
  onExtendedChange: vi.fn(),
};

afterEach(cleanup);

describe('composer model chip', () => {
  it('keeps the complete model name in the accessible description', () => {
    render(<ComposerDock {...baseProps} modelId="gemini-3.5-flash-lite" />);
    const trigger = screen.getByTestId('composer-model-picker');
    // The accessible *name* stays the stable "Select model" label (tests and
    // assistive tech rely on it); the description carries the full model.
    expect(trigger).toHaveAccessibleName('Select model');
    const describedBy = trigger.getAttribute('aria-describedby');
    expect(describedBy).toBe('kv-composer-active-model');
    expect(document.getElementById(describedBy!)?.textContent).toBe('Gemini 3.5 Flash-Lite');
    expect(trigger).toHaveAttribute('title', 'Model: Gemini 3.5 Flash-Lite');
  });

  it('renders a compact label for narrow screens without losing the full one', () => {
    render(<ComposerDock {...baseProps} modelId="gemini-3.5-flash-lite" />);
    const trigger = screen.getByTestId('composer-model-picker');
    expect(trigger.querySelector('.kv-composer-model-name-full')?.textContent).toBe(
      'Gemini 3.5 Flash-Lite',
    );
    expect(trigger.querySelector('.kv-composer-model-name-compact')?.textContent).toBe(
      '3.5 Flash-Lite',
    );
    // The visible pair is decorative: the accessible text comes from the
    // description above, so the swap cannot confuse a screen reader.
    expect(trigger.querySelector('.kv-composer-model-name')).toHaveAttribute('aria-hidden', 'true');
  });

  it('falls back to the version and variant only when the tail identifies the model', () => {
    expect(compactModelName('Gemini 3.5 Flash-Lite')).toBe('3.5 Flash-Lite');
    expect(compactModelName('Llama 3.3 70B')).toBe('3.3 70B');
    expect(compactModelName('GPT-OSS 120B')).toBe('GPT-OSS 120B');
    expect(compactModelName('Kavora')).toBe('Kavora');
    expect(compactModelName('new-model (unavailable)')).toBe('new-model (unavailable)');
  });
});

describe('composer placeholder', () => {
  it('keeps every rotating hint short enough for the one-line empty field', () => {
    // The field is a fixed single line (an empty composer must not grow when a
    // hint wraps), so a long hint was clipped mid-sentence on a 360px phone.
    for (const prompt of ROTATING_PLACEHOLDER_PROMPTS) {
      expect(prompt.length).toBeLessThanOrEqual(32);
    }
  });
});
