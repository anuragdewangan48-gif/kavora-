import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const tokens = readFileSync('src/styles/tokens.css', 'utf8');
const composer = readFileSync('src/styles/composer.css', 'utf8');
const shell = readFileSync('src/styles/redesign.css', 'utf8');
const dark = tokens.slice(tokens.indexOf(':root {'), tokens.indexOf("[data-theme='light']"));
const light = tokens.slice(tokens.indexOf("[data-theme='light']"));
const token = (block: string, name: string) => new RegExp(`--${name}:\\s*([^;]+);`).exec(block)?.[1].trim();

describe('neutral app themes', () => {
  it.each(['bg', 'surface', 'elevated', 'border', 'control-border', 'hairline', 'text', 'text-muted', 'text-faint', 'brand', 'selection'])('keeps --%s achromatic in both themes', (name) => {
    for (const block of [dark, light]) {
      const value = token(block, name);
      expect(value).toMatch(/^#[0-9a-f]{6}$/i);
      expect(value?.slice(1, 3)).toBe(value?.slice(3, 5));
      expect(value?.slice(3, 5)).toBe(value?.slice(5, 7));
    }
  });
  it('uses a white light canvas and dark neutral canvas without serif display text', () => {
    expect(token(light, 'bg')).toBe('#ffffff');
    expect(token(dark, 'bg')).toBe('#171717');
    expect(tokens).toContain('--font-display: var(--font-ui);');
  });
});

describe('welcome-only ambient color', () => {
  it('creates glow only under the explicit welcome state', () => {
    expect(composer).toContain("[data-welcome-effects='true']::before");
    expect(composer).toContain("[data-welcome-effects='true']::after");
    expect(composer).toContain('pointer-events: none');
    expect(composer).not.toContain('conic-gradient');
    expect(composer).not.toContain('@property --angle');
  });
  it('keeps the actual form borderless and canvas-matched', () => {
    const start = shell.indexOf('/* ---------------- Composer surface');
    const end = shell.indexOf('/* ---------------- Composer toolbar', start);
    const surface = shell.slice(start, end);
    expect(surface).toContain('background: transparent');
    expect(surface).toContain('border: 0');
    expect(surface).toContain('box-shadow: none');
    expect(surface).not.toContain('!important');
  });
  it('provides static reduced-motion optics and bounded mobile blur', () => {
    expect(composer).toContain('.kv-composer-root::before, .kv-composer-root::after { animation: none !important; }');
    expect(composer).toContain('filter: blur(16px)');
    expect(composer).toContain('outline: 2px solid var(--brand)');
  });
});
