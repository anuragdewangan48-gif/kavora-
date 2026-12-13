import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * P0 structural defects from the professional UI/UX audit:
 *
 * 1. The display family must be self-hosted through `next/font/local` so
 *    production builds and visitors do not depend on Google Fonts network access.
 *    Keep `display: swap` and a metric-adjusted fallback to avoid layout shift.
 * 2. Exactly one canonical `.kv-composer-box` rule owns the elevated surface
 *    and its accessible control boundary.
 * 3. Three column widths (720 / 760 / 560) misaligned the message list, the
 *    welcome column and the composer — all three read `--content-width: 680px`.
 * 4. The welcome is static-first: no WebGL shader, glow anchor, or delayed
 *    composer choreography may obscure the greeting or controls.
 */

const root = process.cwd();
const read = (relative: string) => readFileSync(join(root, relative), 'utf8');

const layout = read('src/app/layout.tsx');
const tokens = read('src/styles/tokens.css');
const premium = read('src/styles/premium.css');
const composer = read('src/styles/composer.css');
const welcome = read('src/components/chat/WelcomeGreeting.tsx');
const shell = read('src/styles/shell.css');
const chat = read('src/styles/chat.css');
const workspaceShell = read('src/components/layout/WorkspaceShell.tsx');

const darkBlock = tokens.slice(tokens.indexOf(':root {'), tokens.indexOf('.light {'));
const lightBlock = tokens.slice(tokens.indexOf('.light {'));

const tokenValue = (block: string, name: string) =>
  new RegExp(`--${name}:\\s*([^;]+);`).exec(block)?.[1].trim();

/** Line-anchored count of bare `.kv-composer-box {` base rules. */
const baseRuleCount = (css: string) => (css.match(/^\.kv-composer-box\s*\{/gm) ?? []).length;

/** The declaration block of the single canonical `.kv-composer-box` rule. */
const flagshipBoxRule = (): string => {
  const match = /^\.kv-composer-box\s*\{([^}]*)\}/m.exec(composer);
  if (!match) throw new Error('composer.css has no base .kv-composer-box rule');
  return match[1];
};

describe('P0.1 — Newsreader is self-hosted through next/font/local', () => {
  it('loads the existing local font asset with swap and a metric-adjusted fallback', () => {
    expect(layout).toMatch(/import\s+localFont\s+from\s+'next\/font\/local'/);
    expect(layout).toMatch(
      /@fontsource-variable\/newsreader\/files\/newsreader-latin-wght-normal\.woff2/,
    );
    expect(layout).toMatch(/weight:\s*'200 800'/);
    expect(layout).toMatch(/display:\s*'swap'/);
    expect(layout).toMatch(/variable:\s*'--font-newsreader'/);
    expect(layout).toMatch(/adjustFontFallback:\s*'Times New Roman'/);
    expect(layout).not.toMatch(/next\/font\/google/);
  });

  it('wires --font-display to the local Newsreader variable', () => {
    expect(tokens).toMatch(/--font-display:\s*var\(--font-newsreader\), Georgia, serif;/);
    expect(premium).not.toContain('--font-display');
    expect(tokens).not.toContain('--font-instrument-serif');
  });
});

describe('P0.2 — one canonical .kv-composer-box rule with real surface contrast', () => {
  it('keeps exactly one base rule in composer.css and none in the other layers', () => {
    expect(baseRuleCount(composer)).toBe(1);
    expect(baseRuleCount(premium)).toBe(0);
    // The two conflicting premium overrides (`.kv-shell .kv-composer-box,
    // .kv-shell .kv-composer-box:hover`) are gone.
    expect(premium).not.toMatch(
      /\.kv-shell \.kv-composer-box,\s*\.kv-shell \.kv-composer-box:hover\s*\{/,
    );
    // The light-theme duplicate is folded into the flagship rule.
    expect(composer).not.toMatch(
      /:where\(\[data-theme='light'\], \.light\) \.kv-composer-box\s*\{/,
    );
  });

  it('separates the box from the page with an elevated surface and a solid border', () => {
    const block = flagshipBoxRule();
    expect(block).toMatch(/background:\s*var\(--elevated\)/);
    expect(block).toMatch(/border:\s*1px solid var\(--control-border\)/);
    expect(block).toMatch(/border-radius:\s*var\(--radius-composer\)/);
    // Own stacking context so the pre-rendered elevation layers stay above the
    // dock background.
    expect(block).toMatch(/isolation:\s*isolate/);
    // The surface must actually differ from the page background in both themes.
    expect(tokenValue(darkBlock, 'elevated')).not.toBe(tokenValue(darkBlock, 'bg'));
    expect(tokenValue(lightBlock, 'elevated')).not.toBe(tokenValue(lightBlock, 'bg'));
  });
});

describe('P0.3 — one 680px content column for list, welcome, and composer', () => {
  it('defines --content-width: 680px once', () => {
    expect(tokenValue(darkBlock, 'content-width')).toBe('680px');
    expect(lightBlock).not.toContain('--content-width');
  });

  it('reads the shared width on all three surfaces', () => {
    expect(chat).toMatch(
      /\.message-list\.kv-msg-list\s*\{[^}]*max-width:\s*var\(--content-width\)/,
    );
    expect(shell).toMatch(
      /\.kv-shell main:has\(> \.kv-welcome\) \.kv-welcome\s*\{[^}]*width:\s*100%/,
    );
    expect(shell).toMatch(/\.kv-welcome\s*\{[^}]*max-width:\s*var\(--content-width\)/);
    expect(composer).toMatch(/\.kv-composer-root\s*\{[^}]*max-width:\s*var\(--content-width\)/);
  });

  it('retires the three conflicting hardcoded widths', () => {
    expect(composer).not.toMatch(/max-width:\s*760px/);
    expect(shell).not.toMatch(/max-width:\s*760px/);
    expect(premium).not.toMatch(/max-width:\s*(760|560)px/);
    expect(premium).not.toContain('var(--composer-width)');
    expect(tokens).not.toContain('--composer-width');
  });
});

describe('P0.4 — static-first welcome without decorative shader work', () => {
  it('renders the complete greeting immediately and keeps the composer mounted', () => {
    expect(workspaceShell).toContain('<WelcomeGreeting animate={!hasEverSent} />');
    expect(welcome).toContain('data-complete="true"');
    expect(workspaceShell).not.toContain('kv-composer-reveal');
    expect(workspaceShell).not.toContain('kv-opening');
    expect(workspaceShell).not.toContain('kv-focus-mode');
  });

  it('retires the intro shader, glow anchor, and shader-only tokens', () => {
    for (const source of [workspaceShell, shell, tokens, welcome]) {
      expect(source).not.toContain('IntroShader');
      expect(source).not.toContain('kv-intro-shader');
      expect(source).not.toContain('kv-greeting-anchor');
      expect(source).not.toContain('kv-glow-streak');
      expect(source).not.toContain('--kv-shader-');
    }
  });
});
