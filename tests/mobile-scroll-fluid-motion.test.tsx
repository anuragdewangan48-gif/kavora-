// @vitest-environment jsdom
/**
 * Mobile app-shell scroll contract + ultra-fluid motion contract.
 *
 * Task 1 — the chat workspace is a *fixed* shell. The outermost wrapper is a
 * viewport-height (`100dvh`) flex column with `overflow: hidden`, the document
 * itself never scrolls or rubber-bands behind it, the message list owns the one
 * flexible scroll region (`flex-1` + `overflow-y-auto`), the composer is docked
 * at the bottom without shrinking, and the empty-state greeting is centered in
 * the free space above that dock.
 *
 * Task 2 — every interactive control answers a press with the same 150ms
 * transform (`scale-95` on the way down in 90ms), and every popover snaps open
 * from `scale-95 / opacity-0` to `scale-100 / opacity-100`. Only `transform`
 * and `opacity` are animated, so a press or an opening menu can never reflow a
 * neighbour: no layout shift, no stutter, no waiting on paint.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MessageList } from '@/components/chat/MessageList';
import type { Message } from '@/types/workspace';

const root = process.cwd();
const read = (relative: string) => readFileSync(join(root, relative), 'utf8');

const workspaceShell = read('src/components/layout/WorkspaceShell.tsx');
const messageListSource = read('src/components/chat/MessageList.tsx');
const buttonSource = read('src/components/ui/button.tsx');
const followUpChips = read('src/components/chat/FollowUpChips.tsx');
const globalsCss = read('src/app/globals.css');
const tokensCss = read('src/styles/tokens.css');
const shellCss = read('src/styles/shell.css');
const chatCss = read('src/styles/chat.css');
const composerCss = read('src/styles/composer.css');
const pluginsCss = read('src/styles/plugins.css');
const motionCss = read('src/styles/motion.css');
const welcomeStageCss = read('src/styles/welcome-stage.css');

/** The declaration block that follows `selector {`, braces included. Pass a
 * leading `\n` in the selector to require the rule to start its own line, so a
 * descendant selector ending in the same name cannot be matched by accident. */
function rule(source: string, selector: string): string {
  const start = source.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`Missing CSS rule: ${selector}`);
  return source.slice(start, source.indexOf('}', start) + 1);
}

/** `@keyframes name { … }`, braces included. */
function keyframes(source: string, name: string): string {
  const start = source.indexOf(`@keyframes ${name} {`);
  if (start < 0) throw new Error(`Missing keyframes: ${name}`);
  let depth = 0;
  for (let index = start; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`Unbalanced keyframes: ${name}`);
}

const conversation: Message[] = [
  { id: 'u1', role: 'user', content: 'Why does the page scroll on mobile?' },
  {
    id: 'a1',
    role: 'assistant',
    content: 'Because the document owns the scroll.',
    status: 'complete',
  },
];

const noop = vi.fn();

describe('Task 1 — the outermost wrapper is a fixed, viewport-height shell', () => {
  it('pins the workspace wrapper to 100dvh with overflow hidden and no rubber band', () => {
    expect(workspaceShell).toContain(
      'className="workspace kv-shell flex h-[100dvh] min-h-0 w-full overflow-hidden overscroll-none"',
    );
    const shell = rule(shellCss, '.kv-shell');
    expect(shell).toContain('display: flex;');
    expect(shell).toContain('height: var(--kavora-vvh, 100dvh);');
    expect(shell).toContain('overflow: hidden;');
    expect(shell).toContain('overscroll-behavior: none;');
  });

  it('locks the document from scrolling behind the shell, and only there', () => {
    expect(globalsCss).toMatch(
      /html:has\(\.kv-shell\),\s*html:has\(\.kv-shell\) body\s*\{[^}]*height: 100%;[^}]*overflow: hidden;[^}]*overscroll-behavior: none;/,
    );
    // Document pages (settings, plugins, memory, legal) keep normal scrolling:
    // the lock is scoped to the shell instead of a bare `body { overflow: … }`.
    expect(globalsCss).not.toMatch(/^\s*body\s*\{[^}]*overflow:\s*hidden;/m);
  });

  it('disables overscroll rubber-banding on the root elements', () => {
    expect(globalsCss).toMatch(/\n {2}html \{[^}]*overscroll-behavior: none;/);
    expect(globalsCss).toMatch(/\n {2}body \{[^}]*overscroll-behavior: none;/);
  });

  it('keeps the stage and the chat surface a non-scrolling flex column', () => {
    expect(workspaceShell).toContain('className="stage flex flex-1 flex-col min-w-0 min-h-0"');
    expect(workspaceShell).toMatch(
      /chat-main relative flex flex-1 flex-col min-h-0 overflow-hidden overscroll-none/,
    );
    expect(workspaceShell).toMatch(
      /flex w-full flex-1 flex-col min-w-0 min-h-0 overflow-hidden \$\{messages\.length/,
    );
  });
});

describe('Task 1 — message list scrolls, composer stays docked', () => {
  it('gives the message list the flexible scroll region', () => {
    expect(messageListSource).toContain(
      'conversation-scroll kv-msg-scroll flex-1 min-h-0 w-full overflow-y-auto overscroll-none',
    );
    const scroll = rule(chatCss, '.conversation-scroll');
    expect(scroll).toContain('overflow: auto;');
    expect(scroll).toContain('overscroll-behavior: none;');
    expect(scroll).toContain('flex: 1;');
    expect(scroll).toContain('min-height: 0;');
  });

  it('renders the scroll region with the flexible, self-contained classes', () => {
    render(<MessageList messages={conversation} busy={false} onRevise={noop} onBranch={noop} />);
    const region = screen.getByRole('region', { name: 'Conversation' });
    expect(region.className).toContain('flex-1');
    expect(region.className).toContain('min-h-0');
    expect(region.className).toContain('overflow-y-auto');
    expect(region.className).toContain('overscroll-none');
  });

  it('docks the composer at the bottom without letting it shrink or push', () => {
    expect(workspaceShell).toContain(
      'className="dock-anchor kv-dock mt-auto w-full shrink-0 bg-[var(--bg)]"',
    );
    const dock = rule(shellCss, '\n.kv-dock');
    expect(dock).toContain('position: sticky;');
    expect(dock).toContain('margin-top: auto;');
    expect(dock).toContain('flex-shrink: 0;');
    expect(rule(shellCss, '.kv-shell main:has(> .kv-welcome) .kv-welcome > .kv-dock')).toContain(
      'flex: 0 0 auto;',
    );
  });

  it('never turns the composer rail into a scroll container that clips the + menu', () => {
    // `overflow-x: auto` clips the popover and flips to `overflow: visible`
    // (plugins.css) the moment the menu opens — a scrollbar appearing or
    // disappearing is exactly the layout shift this contract forbids.
    const railGroup = rule(composerCss, '\n.kv-composer-rail-group');
    expect(railGroup).toContain('overflow: visible;');
    expect(composerCss).not.toMatch(/kv-composer-rail-group:first-child \{[^}]*overflow-x: auto/);
  });
});

describe('Task 1 — the empty state is centered above the composer', () => {
  it('centers the greeting in the free flex space, horizontally and vertically', () => {
    // The empty stage owns one wrapper for the sculpture and the greeting.
    expect(workspaceShell).toContain('className="welcome-inner kv-welcome-inner kv-welcome-art');
    expect(workspaceShell).not.toContain('items-stretch');
    // Centring lives in the welcome stage sheet so the art, the greeting and
    // the dock are composed by one authority instead of by bundle order.
    expect(welcomeStageCss).toMatch(
      /\.kv-welcome-inner\.kv-welcome-art \{[^}]*align-items: center;[^}]*justify-content: center;/,
    );
    expect(shellCss).toMatch(
      /\.kv-welcome-inner \{[^}]*justify-content: center;[^}]*justify-content: safe center;[^}]*\}/,
    );
  });

  it('reveals the docked composer immediately instead of after a long intro delay', () => {
    expect(workspaceShell).not.toContain('kv-composer-reveal');
    expect(composerCss).not.toContain('kv-flagship-composer-in');
  });
});

describe('Task 2 — one press response for every control', () => {
  it('defines the press tokens once', () => {
    expect(tokensCss).toContain('--ease-press: cubic-bezier(0, 0, 0.58, 1);');
    expect(tokensCss).toContain('--press-scale: 0.95;');
    expect(tokensCss).toContain('--press-scale-row: 0.985;');
    // 150ms release / 90ms press-in already exist as shared duration tokens.
    expect(tokensCss).toContain('--duration-fast: 150ms;');
    expect(tokensCss).toContain('--duration-instant: 90ms;');
  });

  it('imports the motion layer last so it is the single authority', () => {
    expect(globalsCss).toContain("@import '../styles/motion.css';");
    expect(globalsCss.indexOf("@import '../styles/motion.css';")).toBeGreaterThan(
      globalsCss.indexOf("@import '../styles/premium.css';"),
    );
  });

  it('transitions transform on every shell, dialog, menu and feature-page control', () => {
    expect(motionCss).toMatch(
      /\.kv-shell button,[\s\S]*?\{[^}]*transform var\(--duration-fast\) var\(--ease-press\)/,
    );
    for (const selector of [
      '.kv-shell button',
      '.kv-dialog button',
      '.kv-menu-item',
      '.kv-feature-page button',
      "[data-slot='button']",
      '.kv-press',
    ]) {
      expect(motionCss, selector).toContain(selector);
    }
    // The browser's own tap delay and grey flash would mask the press.
    expect(motionCss).toContain('touch-action: manipulation;');
    expect(motionCss).toContain('-webkit-tap-highlight-color: transparent;');
  });

  it('presses in 90ms and releases in 150ms at scale 0.95', () => {
    expect(motionCss).toMatch(
      /:active:not\(:disabled\)[\s\S]*?\{[^}]*transform: scale3d\(var\(--press-scale\), var\(--press-scale\), 1\);[^}]*transition-duration: var\(--duration-instant\);/,
    );
  });

  it('keeps wide rows on the subtler scale by redefining the token, not the transform', () => {
    expect(motionCss).toMatch(
      /\.kv-menu-item,[\s\S]*?\{[^}]*--press-scale: var\(--press-scale-row\);/,
    );
    for (const row of ['.kv-sidebar .action', '.row-button', '.kv-composer-menu-item']) {
      expect(motionCss, row).toContain(row);
    }
  });

  it('mirrors the press in the composer controls so they respond outside the shell too', () => {
    for (const selector of [
      '.kv-composer-icon-btn',
      '.kv-composer-pill',
      '.kv-composer-model-btn',
      '.kv-composer-send',
      '.kv-composer-menu-item',
    ]) {
      expect(rule(composerCss, selector), selector).toContain(
        'transform var(--duration-fast) var(--ease-press)',
      );
    }
    expect(composerCss).toMatch(
      /\.kv-composer-send:active:not\(:disabled\) \{[^}]*transform: scale3d\(var\(--press-scale\), var\(--press-scale\), 1\);/,
    );
    expect(rule(chatCss, '.jump-to-latest')).toContain(
      'transform var(--duration-fast) var(--ease-press)',
    );
    expect(chatCss).toMatch(
      /\.jump-to-latest:active \{[^}]*transform: scale3d\(var\(--press-scale\), var\(--press-scale\), 1\);/,
    );
  });

  it('opts the Tailwind-styled controls into the same press', () => {
    expect(buttonSource).toContain('active:scale-95');
    expect(buttonSource).toContain('duration-150');
    expect(buttonSource).toContain('ease-out');
    expect(buttonSource).toContain('active:duration-[var(--duration-instant)]');
    expect(buttonSource).toMatch(/transition-\[[^\]]*transform[^\]]*\]/);
    expect(followUpChips).toContain('active:scale-95');
    expect(followUpChips).toMatch(/transition-\[[^\]]*transform[^\]]*\]/);
  });

  it('rests the press under prefers-reduced-motion', () => {
    expect(motionCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?:active[\s\S]*?\{[^}]*transform: none;/,
    );
    // shell.css already rests every transition and animation globally.
    expect(shellCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?transition: none !important;[\s\S]*?animation: none !important;/,
    );
  });
});

describe('Task 2 — popovers snap open without shifting anything', () => {
  it('opens the + menu from scale-95/opacity-0 in 150ms, anchored to its trigger', () => {
    const menu = rule(composerCss, '.kv-composer-menu');
    expect(menu).toContain('position: absolute;');
    expect(menu).toContain('transform-origin: bottom left;');
    expect(menu).toContain(
      'animation: kv-composer-menu-in var(--duration-fast) var(--ease-press) forwards;',
    );
    expect(keyframes(composerCss, 'kv-composer-menu-in')).toMatch(
      /from \{\s*opacity: 0;\s*transform: scale3d\(var\(--press-scale\), var\(--press-scale\), 1\);\s*\}\s*to \{\s*opacity: 1;\s*transform: scale3d\(1, 1, 1\);\s*\}/,
    );
  });

  it('opens Radix menus and the plugin picker on the same snap', () => {
    expect(rule(shellCss, '.kv-menu')).toContain('transform-origin:');
    expect(keyframes(shellCss, 'kv-menu-in')).toMatch(
      /from \{\s*opacity: 0;\s*transform: scale3d\(var\(--press-scale\), var\(--press-scale\), 1\)/,
    );
    expect(rule(pluginsCss, '.kv-plugin-picker')).toContain(
      'animation: kv-plugin-picker-in var(--duration-fast) var(--ease-press) both;',
    );
    expect(keyframes(pluginsCss, 'kv-plugin-picker-in')).toMatch(
      /to \{\s*opacity: 1;\s*transform: scale3d\(1, 1, 1\);/,
    );
  });

  it('animates transform and opacity only — never a layout property', () => {
    const banned = /\b(?:width|height|top|left|right|bottom|margin|padding)\s*:/;
    for (const source of [motionCss, composerCss, shellCss, pluginsCss]) {
      for (const [, name, body] of source.matchAll(/@keyframes\s+([\w-]+)\s*\{([\s\S]*?\n\})/g)) {
        expect(banned.test(body), `${name} animates layout`).toBe(false);
      }
    }
    expect(motionCss).not.toContain('!important');
  });
});
