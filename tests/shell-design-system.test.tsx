import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { viewport } from '@/app/layout';
import { Sidebar } from '@/components/layout/Sidebar';
import { TopBar } from '@/components/layout/TopBar';
import { WorkspaceShell } from '@/components/layout/WorkspaceShell';
import { models } from '@/lib/mock-threads';
import { MODELS } from '@/lib/models';
import type { Message, Thread } from '@/types/workspace';

const root = process.cwd();
const read = (relative: string) => readFileSync(join(root, relative), 'utf8');
const tokens = read('src/styles/tokens.css');
const shell = read('src/styles/shell.css');
const globals = read('src/app/globals.css');
const greetingCss = read('src/styles/welcome-greeting.css');

const noop = () => {};

beforeAll(() => {
  window.matchMedia = vi.fn().mockImplementation(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  window.PointerEvent = MouseEvent as typeof PointerEvent;
  window.HTMLElement.prototype.hasPointerCapture = () => false;
  window.HTMLElement.prototype.setPointerCapture = vi.fn();
  window.HTMLElement.prototype.releasePointerCapture = vi.fn();
});

beforeEach(() => localStorage.clear());

const sidebarProps = {
  threads: [] as Thread[],
  activeId: null,
  toggle: noop,
  newThread: noop,
  search: noop,
  select: noop,
  pin: noop,
  rename: noop,
  remove: noop,
  setTheme: noop,
  openSettings: noop,
};

describe('shell palette tokens', () => {
  const darkBlock = tokens.slice(tokens.indexOf(':root {'), tokens.indexOf('.light {'));
  const lightBlock = tokens.slice(tokens.indexOf('.light {'));

  it.each([
    ['bg', '#171717', '#ffffff'],
    ['surface', '#1f1f1f', '#f9f9f9'],
    ['elevated', '#242424', '#ffffff'],
    ['border', '#363636', '#dedede'],
    ['hairline', '#2b2b2b', '#ededed'],
    ['text', '#ececec', '#171717'],
    ['text-muted', '#a6a6a6', '#565656'],
    ['text-faint', '#999999', '#686868'],
    ['accent', '#f2f2f2', '#181818'],
    ['accent-contrast', '#171717', '#ffffff'],
    ['kv-web', '#5ec4b6', '#0b7a6c'],
    ['kv-think', '#c9a7ff', '#6d3fd1'],
  ])('defines --%s for dark and light themes', (name, dark, light) => {
    expect(darkBlock).toMatch(new RegExp(`--${name}:\\s*${dark};`, 'i'));
    expect(lightBlock).toMatch(new RegExp(`--${name}:\\s*${light};`, 'i'));
  });

  it('defines exact hover and active overlays per theme', () => {
    expect(darkBlock).toContain('--hover: rgb(255 255 255 / 0.05);');
    expect(darkBlock).toContain('--active: rgb(255 255 255 / 0.09);');
    expect(lightBlock).toContain('--hover: rgb(0 0 0 / 0.05);');
    expect(lightBlock).toContain('--active: rgb(0 0 0 / 0.08);');
    expect(shell).not.toContain('--hover: rgb(');
    expect(shell).not.toContain('--active: rgb(');
  });

  it('defines the menu shadow per theme', () => {
    expect(darkBlock).toContain(
      '--shadow-menu: 0 0 0 1px rgb(255 255 255 / 0.04), 0 12px 32px -8px rgb(0 0 0 / 0.6);',
    );
    expect(lightBlock).toContain('--shadow-menu: 0 8px 24px -6px rgb(17 17 16 / 0.14);');
  });

  it('keeps the radius scale: 8 rows/inputs, 12 cards/menus/code, 16 dialogs, 26 composer, 999 pills', () => {
    expect(darkBlock).toContain('--radius-sm: 8px;');
    expect(darkBlock).toContain('--radius-md: 12px;');
    expect(darkBlock).toContain('--radius-lg: 16px;');
    expect(darkBlock).toContain('--radius-card: 12px;');
    expect(darkBlock).toContain('--radius-composer: 26px;');
    expect(darkBlock).toContain('--pill-radius: 999px;');
  });

  it('updates the browser theme colors to the real body backgrounds', () => {
    expect(viewport.themeColor).toEqual([
      { media: '(prefers-color-scheme: dark)', color: '#171717' },
      { media: '(prefers-color-scheme: light)', color: '#FFFFFF' },
    ]);
  });
});

describe('shell stylesheet contract', () => {
  it('imports shell.css after shadcn/tailwind.css, removes workspace.css, and only uses kv- class names', () => {
    expect(globals).not.toContain('../styles/workspace.css');
    expect(globals.indexOf("@import '../styles/shell.css';")).toBeGreaterThan(
      globals.indexOf("@import 'shadcn/tailwind.css';"),
    );
    const withoutComments = shell.replace(/\/\*[\s\S]*?\*\//g, '');
    const classNames = [...withoutComments.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1]);
    const allowedLegacy = new Set([
      'light',
      'desktop-sidebar',
      'sidebar',
      'sidebar-header',
      'sidebar-new-thread',
      'is-collapsed',
      'action',
      'scroll',
      'group-label',
      'empty',
      'row',
      'active',
      'row-button',
      'row-menu',
      'footer',
      'has-messages',
      'dialog',
      'dialog-close',
    ]);
    for (const name of classNames) {
      expect(name.startsWith('kv-') || allowedLegacy.has(name), `.${name}`).toBe(true);
    }
  });

  it('pins sidebar, topbar, menu, dialog, drawer, and dock geometry', () => {
    expect(tokens).toContain('--sidebar-width: 248px;');
    expect(tokens).toContain('--sidebar-rail-width: 64px;');
    expect(tokens).toContain('--kv-sidebar-header-height: 56px;');
    expect(tokens).toContain('--kv-footer-height: 56px;');
    expect(tokens).toContain('--kv-row-height: 40px;');
    expect(tokens).toContain('--kv-icon-button: 40px;');
    expect(tokens).toContain('--kv-row-menu-button: 32px;');
    expect(tokens).toContain('--kv-menu-width: 280px;');
    expect(tokens).toContain('--kv-menu-row-height: 52px;');
    expect(tokens).toContain('--duration-menu: 140ms;');
    expect(shell).toContain('width: min(480px, calc(100vw - 32px));');
    expect(shell).toContain('width: min(300px, 86vw);');
    expect(shell).toContain('padding: 8px 24px calc(20px + env(safe-area-inset-bottom, 0px));');
    expect(shell).toContain('margin: 20px 10px 6px;');
    expect(shell).toMatch(
      /@media \(pointer: coarse\)[\s\S]*?min-height: var\(--kv-touch-target\);/,
    );
    expect(tokens).toContain('--kv-touch-target: 44px;');
  });

  it('defines the type scale and the sans-serif greeting', () => {
    for (const [cls, size, leading, weight] of [
      ['kv-caption', '12px', '16px', '500'],
      ['kv-control', '13px', '20px', '500'],
      ['kv-ui', '14px', '20px', '400'],
      ['kv-body', '16px', '28px', '400'],
      ['kv-h3', '18px', '28px', '600'],
      ['kv-h2', '20px', '28px', '600'],
      ['kv-h1', '24px', '32px', '600'],
    ] as const) {
      const block = shell.slice(shell.indexOf(`.${cls} {`));
      const rule = block.slice(0, block.indexOf('}'));
      expect(rule).toContain(`font-size: ${size};`);
      expect(rule).toContain(`line-height: ${leading};`);
      expect(rule).toContain(`font-weight: ${weight};`);
    }
    expect(tokens).toContain('--font-display: var(--font-ui);');
    expect(tokens).toContain('--font-greeting: var(--font-display);');
    expect(tokens).toContain('--kv-greeting-size: 44px;');
    expect(tokens).toContain('--kv-greeting-leading: 50px;');
    expect(tokens).toContain('--kv-greeting-size-tablet: 38px;');
    expect(tokens).toContain('--kv-greeting-leading-tablet: 44px;');
    expect(tokens).toContain('--kv-greeting-size-mobile: 32px;');
    expect(tokens).toContain('--kv-greeting-leading-mobile: 38px;');
    expect(greetingCss).toMatch(
      /\.kv-typewriter-greeting\s*\{[\s\S]*?font-family: var\(--font-display\);/,
    );
    expect(greetingCss).toMatch(/@media \(max-width: 767px\)[\s\S]*?\.kv-typewriter-greeting/);
  });
});

describe('shell components', () => {
  it('renders the complete greeting and no legacy heading in the empty state', () => {
    render(createElement(WorkspaceShell));
    fireEvent.click(screen.getAllByRole('button', { name: /New thread/ })[0]);
    const greeting = screen.getByRole('heading', { name: 'What are you working on?' });
    expect(greeting.className).toContain('kv-greeting');
    expect(screen.queryByText('What can I help with?')).not.toBeInTheDocument();
    const source = read('src/components/layout/WorkspaceShell.tsx');
    expect(source).not.toContain('PromptMinimap');
    expect(source).toContain('kv-shell');
  });

  it('keeps sidebar row aria-labels while showing New chat and Search chats', () => {
    render(createElement(Sidebar, sidebarProps));
    const nav = screen.getByRole('navigation', { name: 'Threads' });
    expect(within(nav).getByRole('button', { name: 'New thread' })).toHaveTextContent('New chat');
    expect(within(nav).getByRole('button', { name: 'Search threads' })).toHaveTextContent(
      'Search chats',
    );
    // Text wordmark without the boxed K monogram.
    const wordmark = within(nav).getByLabelText('Kavora workspace');
    expect(wordmark.textContent).toBe('Kavora');
    expect(wordmark.className).toContain('kv-wordmark');
    expect(nav.querySelector('.monogram')).toBeNull();
  });

  it('renders the model picker menu with names, descriptions, and a selected check', async () => {
    const messages: Message[] = [];
    render(
      createElement(TopBar, {
        collapsed: true,
        modelId: 'kavora',
        toggle: noop,
        selectModel: noop,
        messages,
      }),
    );
    const trigger = screen.getByRole('button', { name: 'Select model' });
    expect(trigger.className).toContain('kv-model-picker');
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    const item = await screen.findByRole('menuitem', { name: /Kavora Pro/ });
    expect(item.textContent).toContain('Deeper reasoning');
    expect(item.querySelector('.kv-model-option')).toBeTruthy();
    const selected = screen.getByRole('menuitem', { name: /Fast everyday answers/ });
    expect(selected.querySelector('[aria-label="Selected"]')).toBeTruthy();
  });

  it('uses canonical automatic profiles and exposes every exact registry model', () => {
    expect(models.slice(0, 3).map((m) => m.id)).toEqual([
      'kavora',
      'kavora-pro',
      'kavora-light',
    ]);
    expect(models.slice(0, 3).map((m) => m.name)).toEqual([
      'Kavora',
      'Kavora Pro',
      'Kavora Light',
    ]);
    expect(models.slice(0, 3).map((m) => m.description)).toEqual([
      'Fast everyday answers · automatic failover',
      'Deeper reasoning · automatic failover',
      'Lowest latency · automatic failover',
    ]);
    expect(models.slice(3).map((m) => ({ id: m.id, name: m.name }))).toEqual(
      MODELS.map((model) => ({ id: model.id, name: model.label })),
    );
  });
});

describe('feature removal', () => {
  it('removes the retired studio routes, APIs, features, and design components', () => {
    for (const path of [
      'src/app/compare',
      'src/app/workflows',
      'src/app/analytics',
      'src/app/evals',
      'src/app/prompts',
      'src/app/research',
      'src/app/design',
      'src/app/api/compare',
      'src/app/api/workflow',
      'src/app/api/workflows',
      'src/features/compare',
      'src/features/workflows',
      'src/features/analytics',
      'src/features/evals',
      'src/features/prompts',
      'src/components/design',
      'src/features/research/ResearchStudio.tsx',
      'src/styles/workspace.css',
      'src/components/chat/PromptMinimap.tsx',
      'src/components/chat/VisualExplanationCard.tsx',
    ]) {
      expect(existsSync(join(root, path)), path).toBe(false);
    }
  });

  it('keeps memory and the research engine used by /api/research', () => {
    for (const path of [
      'src/app/memory/page.tsx',
      'src/app/api/research/route.ts',
      'src/features/research/research-engine.ts',
    ]) {
      expect(existsSync(join(root, path)), path).toBe(true);
    }
    expect(existsSync(join(root, 'src/app/providers/page.tsx'))).toBe(false);
    // The Artifact studio page was removed with the Artifact feature.
    expect(existsSync(join(root, 'src/app/artifacts/page.tsx'))).toBe(false);
  });

  it('keeps emoji and banned iconography out of shell sources', () => {
    const emoji =
      /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{1F000}-\u{1F02F}\u{2B00}-\u{2BFF}]/u;
    for (const path of [
      'src/components/layout/Sidebar.tsx',
      'src/components/layout/TopBar.tsx',
      'src/components/layout/WorkspaceShell.tsx',
      'src/components/layout/CommandPalette.tsx',
      'src/components/ui/index.tsx',
      'src/app/layout.tsx',
      'src/app/page.tsx',
      'src/styles/tokens.css',
      'src/styles/shell.css',
    ]) {
      const source = read(path);
      expect(emoji.test(source), path).toBe(false);
      expect(source, path).not.toMatch(/\b(Sparkles?|Zap|Bot)\b/);
    }
  });
});
