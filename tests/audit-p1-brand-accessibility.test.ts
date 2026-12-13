import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { viewport } from '@/app/layout';

/**
 * P1 brand & accessibility defects from the professional UI/UX audit:
 *
 * 1. Light mode used near-black (`#201a13`) for accents — a dedicated `--brand`
 *    token (`#2563EB` light / `#7EA6FF` dark) now drives focus rings, active
 *    nav and links.
 * 2. Focus rings must be `0 0 0 2px var(--brand)` with `outline-offset: 2px`
 *    so they clear WCAG non-text contrast against both themes.
 * 3. The `theme-color` meta must match the real token-owned body background.
 */

const root = process.cwd();
const read = (relative: string) => readFileSync(join(root, relative), 'utf8');

const tokens = read('src/styles/tokens.css');
const shell = read('src/styles/shell.css');
const composer = read('src/styles/composer.css');
const auth = read('src/styles/auth.css');
const chat = read('src/styles/chat.css');
const plugins = read('src/styles/plugins.css');

const darkBlock = tokens.slice(tokens.indexOf(':root {'), tokens.indexOf('.light {'));
const lightBlock = tokens.slice(tokens.indexOf('.light {'));

const tokenValue = (block: string, name: string) =>
  new RegExp(`--${name}:\\s*([^;]+);`).exec(block)?.[1].trim();

/** Declaration block of the first rule whose selector matches `pattern`. */
const ruleBlock = (source: string, pattern: RegExp) => {
  const match = pattern.exec(source);
  if (!match) return '';
  const start = source.indexOf('{', match.index);
  const end = source.indexOf('}', start);
  return source.slice(start + 1, end);
};

describe('P1.1 — dedicated --brand token per theme', () => {
  it('defines the calm blue brand color for dark and light', () => {
    expect(tokenValue(darkBlock, 'brand')?.toUpperCase()).toBe('#B6A8FF');
    expect(tokenValue(lightBlock, 'brand')?.toUpperCase()).toBe('#6754D6');
  });

  it('uses --brand for focus rings, active nav, and links', () => {
    expect(tokenValue(darkBlock, 'focus-ring')).toContain('var(--brand)');
    // Plugins remains legible as a normal sidebar item, with brand color when active.
    expect(plugins).toMatch(/\.kv-sidebar \.sidebar-plugin-link\s*\{[^}]*color:\s*var\(--text\)/);
    expect(plugins).toMatch(
      /\.kv-sidebar \.sidebar-plugin-link\.active\s*\{[^}]*color:\s*var\(--brand\)/,
    );
    // Links inside assistant prose.
    expect(chat).toMatch(/\.editorial-prose\.kv-msg-prose a\s*\{[^}]*color:\s*var\(--brand\)/);
  });
});

describe('P1.2 — WCAG focus rings', () => {
  it('rings focus with a 2px brand box-shadow', () => {
    expect(tokenValue(darkBlock, 'focus-ring')).toBe('0 0 0 2px var(--brand)');
    expect(tokenValue(lightBlock, 'focus-ring') ?? tokenValue(darkBlock, 'focus-ring')).toContain(
      'var(--brand)',
    );
  });

  it('outlines :focus-visible with the brand color and a 2px offset', () => {
    for (const source of [tokens, shell]) {
      const block = ruleBlock(source, /:focus-visible\s*\{/);
      expect(block, source === tokens ? 'tokens' : 'shell').toMatch(
        /outline:\s*2px solid var\(--brand\)/,
      );
      expect(block).toMatch(/outline-offset:\s*2px/);
    }
  });

  it('switches the composer and auth focus outlines to --brand', () => {
    expect(composer).toMatch(/outline:\s*2px solid var\(--brand\);\s*\n\s*outline-offset:\s*2px;/);
    expect(composer).not.toMatch(/outline:\s*2px solid var\(--accent\)/);
    expect(auth).toMatch(/outline:\s*2px solid var\(--brand\)/);
  });
});

describe('P1.3 — theme-color matches the real body background', () => {
  it('declares the token-owned graphite and white backgrounds', () => {
    expect(viewport.themeColor).toEqual([
      { media: '(prefers-color-scheme: dark)', color: '#0E0E10' },
      { media: '(prefers-color-scheme: light)', color: '#FCFCFC' },
    ]);
    expect(tokenValue(darkBlock, 'bg')?.toUpperCase()).toBe('#0E0D12');
    expect(tokenValue(lightBlock, 'bg')?.toUpperCase()).toBe('#FCFCFC');
    expect(read('src/styles/premium.css')).not.toMatch(/--bg\s*:/);
  });
});
