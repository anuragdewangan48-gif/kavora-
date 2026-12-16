import { createElement } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi, type Mock } from 'vitest';
import { ComposerDock } from '@/components/chat/ComposerDock';
import * as ComposerColorToolbar from '@/components/chat/ComposerColorToolbar';

/** Matches any Unicode pictographic emoji (and its text/VS16 variants). */
const EMOJI_PATTERN = /[\p{Emoji_Presentation}\p{Extended_Pictographic}\u{FE0F}]/u;
/** Forbidden cartoon gradient hues. */
const FORBIDDEN_COLOR_PATTERN = /\b(?:purple|violet|fuchsia|indigo)\b|#[\da-f]{3,8}\b/i;

const CHATBAR_SOURCES = [
  'src/components/chat/ComposerColorToolbar.tsx',
  'src/components/chat/ComposerDock.tsx',
  'src/components/chat/VoiceButton.tsx',
  'src/styles/composer.css',
] as const;

function readSource(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), 'utf8');
}

function renderDock(overrides: {
  streaming?: boolean;
  extended?: boolean;
  webSearch?: boolean;
  onSend?: Mock;
  onExtendedChange?: Mock;
  onWebSearchChange?: Mock;
  onVoiceTranscript?: Mock;
} = {}) {
  const onSend = overrides.onSend ?? vi.fn(() => true);
  const onExtendedChange = overrides.onExtendedChange ?? vi.fn();
  const onWebSearchChange = overrides.onWebSearchChange ?? vi.fn();
  const utils = render(
    createElement(ComposerDock, {
      streaming: overrides.streaming ?? false,
      onSend,
      onStop: vi.fn(),
      extended: overrides.extended ?? false,
      onExtendedChange,
      webSearch: overrides.webSearch ?? false,
      onWebSearchChange,
      onVoiceTranscript: overrides.onVoiceTranscript,
    }),
  );
  return { ...utils, onSend, onExtendedChange, onWebSearchChange };
}

function getBox(container: HTMLElement): HTMLElement {
  return container.querySelector('.kv-composer-box') as HTMLElement;
}

describe('ComposerDock search pill', () => {
  it('toggles aria-pressed and reports data-composer-mode="web" on the box', () => {
    const { container, onWebSearchChange } = renderDock();
    const toggle = screen.getByTestId('web-search-toggle');
    expect(toggle).toHaveAttribute('aria-label', 'Web Search');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(getBox(container)).toHaveAttribute('data-composer-mode', 'chat');

    fireEvent.click(toggle);
    expect(onWebSearchChange).toHaveBeenCalledWith(true);
  });

  it('reflects the web mode on the box when the webSearch prop is on', () => {
    const { container } = renderDock({ webSearch: true });
    expect(screen.getByTestId('web-search-toggle')).toHaveAttribute('aria-pressed', 'true');
    expect(getBox(container)).toHaveAttribute('data-composer-mode', 'web');
  });

  it('gives web priority over think when both are active', () => {
    const { container } = renderDock({ webSearch: true, extended: true });
    expect(getBox(container)).toHaveAttribute('data-composer-mode', 'web');
    expect(screen.getByTestId('web-search-toggle')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('think-toggle')).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('ComposerDock think pill', () => {
  it('toggles extended thinking and reports data-composer-mode="deep"', () => {
    const { container, onExtendedChange } = renderDock();
    const think = screen.getByTestId('think-toggle');
    expect(think).toHaveAttribute('aria-pressed', 'false');
    expect(think).toHaveTextContent('Think');
    fireEvent.click(think);
    expect(onExtendedChange).toHaveBeenCalledWith(true);
    expect(getBox(container)).toHaveAttribute('data-composer-mode', 'chat');
  });

  it('shows deep mode on the box when extended is on', () => {
    const { container } = renderDock({ extended: true });
    expect(screen.getByTestId('think-toggle')).toHaveAttribute('aria-pressed', 'true');
    expect(getBox(container)).toHaveAttribute('data-composer-mode', 'deep');
  });
});

describe('ComposerDock "+" menu', () => {
  it('opens above the button with Attach file and Think longer', () => {
    renderDock();
    expect(screen.queryByTestId('command-popover')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('command-menu-trigger'));
    const menu = screen.getByTestId('command-popover');
    expect(menu).toBeInTheDocument();
    expect(screen.getByTestId('popover-attach')).toHaveTextContent('Attach file');
    expect(screen.getByTestId('popover-think')).toHaveTextContent('Think longer');
    expect(screen.getByTestId('popover-think')).toHaveAttribute('aria-checked', 'false');
  });

  it('shows a checkmark on Think longer while extended and toggles it', () => {
    const { onExtendedChange } = renderDock({ extended: true });
    fireEvent.click(screen.getByTestId('command-menu-trigger'));
    const think = screen.getByTestId('popover-think');
    expect(think).toHaveAttribute('aria-checked', 'true');
    expect(think.querySelector('svg.lucide-check')).toBeInTheDocument();
    fireEvent.click(think);
    expect(onExtendedChange).toHaveBeenCalledWith(false);
  });

  it('closes on outside click', () => {
    renderDock();
    fireEvent.click(screen.getByTestId('command-menu-trigger'));
    expect(screen.getByTestId('command-popover')).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId('command-popover')).not.toBeInTheDocument();
  });

  it('closes on Escape and on a second click on "+"', () => {
    renderDock();
    fireEvent.click(screen.getByTestId('command-menu-trigger'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('command-popover')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('command-menu-trigger'));
    expect(screen.getByTestId('command-popover')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('command-menu-trigger'));
    expect(screen.queryByTestId('command-popover')).not.toBeInTheDocument();
  });
});

describe('ComposerDock removed controls stay removed', () => {
  it('renders none of the removed rail and starter controls', () => {
    renderDock();
    expect(screen.queryByTestId('enhance-prompt-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('undo-enhance-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('mode-chip-strip')).not.toBeInTheDocument();
    expect(screen.queryByTestId('popover-deep')).not.toBeInTheDocument();
    expect(screen.queryByTestId('popover-visual')).not.toBeInTheDocument();
    expect(screen.queryByTestId('popover-fast')).not.toBeInTheDocument();
    expect(screen.queryByTestId('composer-color-toolbar')).not.toBeInTheDocument();
    expect(screen.queryByTestId(/^starter-row-/)).not.toBeInTheDocument();
    expect(document.querySelector('[data-voice="final-transcript"]')).not.toBeInTheDocument();
    expect(document.querySelector('.kavora-placeholder-fade')).not.toBeInTheDocument();
    expect(document.querySelector('.composer-input-mirror')).not.toBeInTheDocument();
  });

  it('drops the removed exports from ComposerColorToolbar', () => {
    const ns = ComposerColorToolbar as unknown as Record<string, unknown>;
    expect(ns.QUICK_VISUAL_STARTERS).toBeUndefined();
    expect(ns.enhancePrompt).toBeUndefined();
    expect(ns.isEnhanceablePrompt).toBeUndefined();
    expect(ns.VISUAL_EXPLAIN_SUFFIX).toBeUndefined();
    expect(ns.FAST_MODE_SUFFIX).toBeUndefined();
    expect(ns.getComposerGlow).toBeUndefined();
    expect(ns.ComposerColorToolbar).toBeUndefined();
    // Contract exports remain.
    expect(ns.ComposerIcon).toBeDefined();
    expect(ns.COMPOSER_ICONS).toBeDefined();
  });

  it('keeps the native placeholder and no caption or counter under the box', () => {
    const { container } = renderDock();
    const textarea = screen.getByLabelText('Message Kavora') as HTMLTextAreaElement;
    expect(textarea.getAttribute('placeholder')).toBeTruthy();
    expect(textarea.value).toBe('');
    const box = getBox(container);
    expect(box.textContent).not.toContain('Message Kavora'.repeat(1) + 'Message Kavora');
    // Nothing rendered below the box inside the wrapper.
    expect(container.querySelector('.kv-composer-root')?.children).toHaveLength(4);
    expect(container.querySelectorAll('.kv-prism-halo, .kv-prism-plasma, .kv-prism-rim')).toHaveLength(3);
    expect(container.querySelectorAll('.kv-prism-orb')).toHaveLength(2);
  });
});

describe('ComposerDock sending and streaming', () => {
  it('sends with (text, extended, webSearch, deepResearch), clears the draft, keeps Shift+Enter', () => {
    const { onSend } = renderDock({ extended: true, webSearch: true });
    const textarea = screen.getByLabelText('Message Kavora');
    fireEvent.change(textarea, { target: { value: 'Hello world' } });
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('Hello world', true, true, false, []);
    expect((textarea as HTMLTextAreaElement).value).toBe('');
  });

  it('keeps the send button disabled while the draft is empty', () => {
    renderDock();
    expect(screen.getByTestId('send-button')).toBeDisabled();
    expect(screen.getByTestId('send-button')).toHaveAttribute('aria-label', 'Send message');
  });

  it('shows the stop control while streaming and flags the box', () => {
    const onStop = vi.fn();
    const { container } = render(
      createElement(ComposerDock, {
        streaming: true,
        onSend: vi.fn(() => true),
        onStop,
        extended: false,
        onExtendedChange: vi.fn(),
        webSearch: true,
        onWebSearchChange: vi.fn(),
      }),
    );
    const box = getBox(container);
    expect(box).toHaveAttribute('data-streaming', 'true');
    expect(box).toHaveAttribute('data-composer-mode', 'web');
    const stop = screen.getByTestId('stop-button');
    expect(stop).toHaveAttribute('aria-label', 'Stop response');
    expect(screen.queryByTestId('send-button')).not.toBeInTheDocument();
    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('does not render the voice button unless the voice flag is on', () => {
    renderDock();
    expect(screen.queryByTestId('voice-button')).not.toBeInTheDocument();
  });
});

describe('ComposerDock context attachment', () => {
  it('attaches a small text file, shows the chip, and removes it', async () => {
    renderDock();
    const fileInput = screen.getByLabelText('Choose photos and files') as HTMLInputElement;
    const file = new File(['hello world'], 'notes.md', { type: 'text/markdown' });
    Object.defineProperty(file, 'text', { value: async () => 'hello world' });
    fireEvent.change(fileInput, { target: { files: [file] } });
    expect(await screen.findByText('notes.md')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove notes.md' }));
    expect(screen.queryByText('notes.md')).not.toBeInTheDocument();
  });
});

describe('high-craft contract (curated prism palette, no emojis, scoped classes)', () => {
  it('keeps Unicode pictographic emojis out of the chatbar sources', () => {
    for (const file of CHATBAR_SOURCES) {
      expect(EMOJI_PATTERN.test(readSource(file)), file).toBe(false);
    }
  });

  it('limits the optical treatment to the six curated prism hues', () => {
    const palette = ['#4F46E5', '#06B6D4', '#8B5CF6', '#EC4899', '#F59E0B', '#10B981'];
    for (const file of CHATBAR_SOURCES) {
      const source = readSource(file);
      const marker = source.indexOf('/* Flagship Prism.');
      const legacy = marker < 0 ? source : source.slice(0, marker);
      expect(FORBIDDEN_COLOR_PATTERN.test(legacy.replace(/#56b8a8/gi, '').replace(/#d9ae62/gi, '')), file).toBe(false);
      if (marker >= 0) {
        const optics = source.slice(marker);
        for (const color of optics.match(/#[0-9a-f]{6}/gi) ?? []) {
          expect(palette, color).toContain(color.toUpperCase());
        }
        for (const color of palette) expect(optics).toContain(color);
      }
    }
  });

  it('prefixes every class in composer.css with kv-composer', () => {
    const css = readSource('src/styles/composer.css');
    const classSelectors = css.match(/\.[a-zA-Z][a-zA-Z0-9_-]*/g) ?? [];
    for (const selector of classSelectors) {
      // .light / [data-theme='light'] are theme hooks from tokens.css, not ours.
      if (selector === '.light' || selector === '.kv-shell') continue;
      expect(selector.slice(1)).toMatch(/^(kv-composer|kv-prism)/);
    }
  });

  it('blends the composer into the canvas without a dark slab or elevation shadow', () => {
    const css = readSource('src/styles/composer.css');
    const optics = css.slice(css.indexOf('/* Flagship Prism.'));
    expect(optics).toContain('--prism-glass: var(--bg)');
    expect(optics).not.toContain('rgb(24 24 27 / .95)');
    expect(optics).toContain('backdrop-filter: none');
    expect(optics).toContain('box-shadow: none');
    expect(optics).toContain('conic-gradient(from var(--angle), var(--prism-spectrum))');
  });

  it('imports composer.css at the top of ComposerDock', () => {
    const source = readSource('src/components/chat/ComposerDock.tsx');
    expect(source).toContain("import '@/styles/composer.css';");
  });
});
