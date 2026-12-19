import { existsSync, readFileSync } from 'node:fs';
import { createElement } from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ComposerDock } from '@/components/chat/ComposerDock';
import { StarterPrompts, STARTER_PROMPTS } from '@/components/chat/StarterPrompts';
import { WelcomeGreeting } from '@/components/chat/WelcomeGreeting';

const read = (path: string) => readFileSync(path, 'utf8');
const tokens = read('src/styles/tokens.css');
const shell = read('src/styles/shell.css');
const premium = read('src/styles/premium.css');
const composer = read('src/styles/composer.css');
const chat = read('src/styles/chat.css');
const workspace = read('src/components/layout/WorkspaceShell.tsx');

function themeBlock(light: boolean) {
  const darkStart = tokens.indexOf(':root {');
  const lightStart = tokens.indexOf('.light {');
  return light ? tokens.slice(lightStart) : tokens.slice(darkStart, lightStart);
}

function color(block: string, name: string) {
  const value = new RegExp(`--${name}:\\s*(#[\\da-f]{6})`, 'i').exec(block)?.[1];
  if (!value) throw new Error(`Missing hex color --${name}`);
  return value;
}

function luminance(hex: string) {
  const channels = hex
    .slice(1)
    .match(/.{2}/g)!
    .map((part) => Number.parseInt(part, 16) / 255);
  const linear = channels.map((value) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrast(first: string, second: string) {
  const [high, low] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (high + 0.05) / (low + 0.05);
}

describe('quiet workspace refinement', () => {
  it('keeps welcome controls persistently available without decorative glow or idle choreography', () => {
    expect(workspace).toContain('<WelcomeGreeting animate={!hasEverSent} />');
    for (const retired of [
      'focusMode',
      'kv-focus-mode',
      'kv-glow-streak',
      'kv-opening',
      'MutationObserver(activity)',
    ]) {
      expect(workspace, retired).not.toContain(retired);
      expect(shell, retired).not.toContain(retired);
    }
    expect(premium).not.toMatch(/radial-gradient|kv-aurora|kv-wordmark::before/);
  });

  it('renders the complete greeting immediately with one accessible sentence', () => {
    const { container } = render(createElement(WelcomeGreeting, { animate: true }));
    const heading = screen.getByRole('heading', { name: 'What are you working on?' });
    expect(heading).toHaveTextContent('What are you working on?');
    expect(heading).toHaveAttribute('data-complete', 'true');
    expect(container.querySelector('.kv-typewriter-cursor')).toBeNull();
    expect(container.querySelectorAll('.kv-greeting-letter')).toHaveLength(0);
  });

  it('gives every starter a stable accessible name, visible outcome, and decorative icon', () => {
    render(createElement(StarterPrompts, { onTextSend: () => false, onGitHubSend: () => false }));
    for (const starter of STARTER_PROMPTS) {
      const button = screen.getByRole('button', { name: starter.title });
      const description = document.getElementById(button.getAttribute('aria-describedby') ?? '');
      expect(description).toHaveTextContent(starter.summary);
      expect(description).not.toHaveClass('sr-only');
      expect(button.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    }
  });

  it('owns one content-sized composer with 44px controls and one solid primary action', () => {
    const base = /^\.kv-composer-box\s*\{([^}]*)\}/m.exec(composer)?.[1] ?? '';
    expect(base).not.toMatch(/min-height/);
    expect(base).toContain('border: 0;');
    expect(base).toContain('background: transparent;');
    expect(base).toContain('box-shadow: none;');
    expect(composer).toMatch(
      /\.kv-composer-pill\[aria-pressed='true'][\s\S]*?background:\s*color-mix\(in srgb, var\(--text\) 9%, transparent\)/,
    );
    expect(composer).not.toContain('kv-composer-aurora');
    expect(composer).not.toContain("[data-welcome-effects='true']");
    expect(composer).not.toContain('mask-composite');
    expect(existsSync('src/styles/composer-flagship.css')).toBe(false);
    expect(read('src/components/chat/ComposerDock.tsx')).not.toContain('kv-composer-aurora');
    expect(premium).not.toMatch(/\.kv-composer-(?:box|rail|pill|send|icon-btn)/);

    const { container } = render(
      createElement(ComposerDock, {
        streaming: false,
        onSend: () => true,
        onStop: () => undefined,
        extended: false,
        onExtendedChange: () => undefined,
      }),
    );
    expect(container.querySelector('.kv-composer-aurora')).toBeNull();

    render(
      createElement(ComposerDock, {
        streaming: false,
        onSend: () => true,
        onStop: () => undefined,
        extended: true,
        onExtendedChange: () => undefined,
        webSearch: true,
        onWebSearchChange: () => undefined,
      }),
    );
    expect(screen.getByRole('button', { name: 'Turn off Web Search' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Turn off Think' })).toBeVisible();
    expect(composer).toMatch(
      /@container \(max-width: 580px\)[\s\S]*?\.kv-composer-active-modes\s*\{/,
    );
  });

  it('defines semantic colors in both themes with AA text and 3:1 control boundaries', () => {
    for (const light of [false, true]) {
      const block = themeBlock(light);
      for (const name of ['control-border', 'selection', 'selection-text', 'info']) {
        expect(color(block, name)).toMatch(/^#[\da-f]{6}$/i);
      }
      for (const surface of ['bg', 'surface', 'elevated']) {
        for (const text of [
          'text',
          'text-muted',
          'text-faint',
          'accent',
          'danger',
          'success',
          'warning',
          'info',
        ]) {
          expect(
            contrast(color(block, text), color(block, surface)),
            `${text} on ${surface}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
        expect(
          contrast(color(block, 'control-border'), color(block, surface)),
        ).toBeGreaterThanOrEqual(3);
      }
      expect(
        contrast(color(block, 'accent-contrast'), color(block, 'accent')),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrast(color(block, 'accent-contrast'), color(block, 'accent-hover')),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrast(color(block, 'selection-text'), color(block, 'selection')),
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps message actions discoverable and does not inflate inline links on coarse pointers', () => {
    const actions = /(^|\n)\.response-actions\.kv-msg-actions\s*\{([^}]*)\}/.exec(chat)?.[2] ?? '';
    expect(actions).toContain('opacity: 1;');
    const coarse = /@media \(pointer: coarse\)\s*\{[\s\S]*?\n\}/.exec(shell)?.[0] ?? '';
    expect(coarse).not.toMatch(/\.kv-shell\s+a\s*,/);
  });
});
