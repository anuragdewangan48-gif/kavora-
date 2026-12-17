import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { ComposerDock } from '@/components/chat/ComposerDock';

function Harness() {
  const [search, setSearch] = useState(false);
  const [research, setResearch] = useState(false);
  const [think, setThink] = useState(false);
  const [sent, setSent] = useState(false);
  return <ComposerDock streaming={false} onStop={() => {}}
    onSend={() => { setSent(true); return true; }} extended={think} onExtendedChange={setThink}
    webSearch={search} onWebSearchChange={(next) => { setSearch(next); if (next) setResearch(false); }}
    deepResearch={research} onDeepResearchChange={(next) => { setResearch(next); if (next) setSearch(false); }}
    showPromptSuggestions={!sent} />;
}
const glow = () => document.querySelector('.kv-composer-root');
const mode = (name: string) => screen.getByRole('button', { name });

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('visible composer mode selection', () => {
  it('keeps the welcome border when selecting and focusing toolbar modes', () => {
    render(<Harness />);
    expect(glow()).toHaveAttribute('data-welcome-effects', 'true');
    fireEvent.focus(mode('Web Search'));
    fireEvent.click(mode('Web Search'));
    expect(mode('Web Search')).toHaveAttribute('aria-pressed', 'true');
    expect(mode('Web Search').querySelector('.kv-composer-selected-check')).not.toBeNull();
    expect(glow()).toHaveAttribute('data-welcome-effects', 'true');
    fireEvent.focus(mode('Deep Research'));
    fireEvent.click(mode('Deep Research'));
    expect(mode('Deep Research')).toHaveAttribute('aria-pressed', 'true');
    expect(mode('Web Search')).toHaveAttribute('aria-pressed', 'false');
    expect(mode('Web Search').querySelector('.kv-composer-selected-check')).toBeNull();
    expect(glow()).toHaveAttribute('data-welcome-effects', 'true');
    fireEvent.focus(mode('Think'));
    fireEvent.click(mode('Think'));
    expect(mode('Think')).toHaveAttribute('aria-pressed', 'true');
    expect(mode('Think').querySelector('.kv-composer-selected-check')).not.toBeNull();
    expect(mode('Deep Research')).toHaveAttribute('aria-pressed', 'true');
    expect(glow()).toHaveAttribute('data-welcome-effects', 'true');
    fireEvent.click(mode('Think'));
    expect(mode('Think')).toHaveAttribute('aria-pressed', 'false');
  });

  it('retains selected modes while typing and never restores welcome effects after sending', () => {
    render(<Harness />);
    fireEvent.click(mode('Web Search'));
    fireEvent.click(mode('Think'));
    const input = screen.getByRole('textbox', { name: 'Message Kavora' });
    fireEvent.focus(input);
    expect(glow()).toHaveAttribute('data-welcome-effects', 'true');
    expect(input).toHaveAttribute('placeholder', 'Message Kavora…');
    expect(mode('Web Search')).toHaveAttribute('aria-pressed', 'true');
    expect(mode('Think')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.change(input, { target: { value: 'Research this question' } });
    expect(glow()).toHaveAttribute('data-welcome-effects', 'true');
    fireEvent.click(mode('Send message'));
    fireEvent.blur(input);
    expect(glow()).toHaveAttribute('data-welcome-effects', 'false');
    expect(input).toHaveValue('');
    expect(mode('Web Search')).toHaveAttribute('aria-pressed', 'true');
    expect(mode('Think')).toHaveAttribute('aria-pressed', 'true');
  });

  it('uses full selected fill and contrasting text in both light and dark themes', () => {
    const css = readFileSync('src/styles/redesign.css', 'utf8');
    const start = css.indexOf('/* A selected mode must read as selected');
    const rule = css.slice(start, css.indexOf('/* Distinctive but accessible focus state.', start));
    expect(rule).toContain("[data-mode][aria-pressed='true']:hover");
    expect(rule).toContain('background: var(--accent)');
    expect(rule).toContain('color: var(--accent-contrast)');
    expect(rule).toContain('border-color: var(--accent)');
    expect(rule).not.toContain('background: var(--active)');
    const composerCss = readFileSync('src/styles/composer.css', 'utf8');
    expect(composerCss).not.toContain('.kv-composer-root:has(.kv-composer-input:focus-visible)');
    expect(composerCss).not.toContain('.kv-composer-input-wrap:has(.kv-composer-input:focus-visible)::after');
  });
});
