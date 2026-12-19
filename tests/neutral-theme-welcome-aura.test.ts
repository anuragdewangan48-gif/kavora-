import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const tokens = readFileSync('src/styles/tokens.css', 'utf8');
const composer = readFileSync('src/styles/composer.css', 'utf8');
const shell = readFileSync('src/styles/redesign.css', 'utf8');
const dark = tokens.slice(tokens.indexOf(':root {'), tokens.indexOf("[data-theme='light']"));
const light = tokens.slice(tokens.indexOf("[data-theme='light']"));
const token = (block: string, name: string) =>
  new RegExp(`--${name}:\\s*([^;]+);`).exec(block)?.[1].trim();

describe('neutral app themes', () => {
  it.each([
    'bg',
    'surface',
    'elevated',
    'border',
    'control-border',
    'hairline',
    'text',
    'text-muted',
    'text-faint',
    'brand',
    'selection',
  ])('keeps --%s achromatic in both themes', (name) => {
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

describe('neutral composer surface', () => {
  it('draws one solid canvas panel instead of a rotating gradient halo', () => {
    expect(composer).not.toContain('conic-gradient');
    expect(composer).not.toContain('@property --kv-composer-angle');
    expect(composer).not.toContain('mask-composite');
    expect(composer).not.toContain("[data-welcome-effects='true']");

    const start = shell.indexOf('/* ---------------- Composer surface');
    const end = shell.indexOf('/* ---------------- Composer toolbar', start);
    const surface = shell.slice(start, end);
    expect(surface).toContain('background: var(--surface)');
    expect(surface).toContain('border: 0');
    expect(surface).toContain('border-radius: 20px');
    expect(surface).not.toContain('!important');
    expect(surface).not.toContain('backdrop-filter: blur');
  });

  it('keeps the typing area borderless and canvas-matched', () => {
    const start = composer.indexOf('.kv-composer-input-wrap {');
    const inputSurface = composer.slice(start, composer.indexOf('}', start));
    expect(inputSurface).toContain('background: transparent');
    expect(inputSurface).toContain('box-shadow: none');
    expect(inputSurface).not.toContain('inset 0 0');
    expect(composer).not.toContain('perspective(');
    expect(composer).not.toContain('rotateX(');
    expect(composer).not.toContain('caret-color: transparent');
  });

  it('separates the panel from the canvas with a hairline ring, brighter on focus', () => {
    const surface = shell.slice(
      shell.indexOf('/* ---------------- Composer surface'),
      shell.indexOf('/* ---------------- Composer toolbar'),
    );
    expect(surface).toContain('0 0 0 1px color-mix(in srgb, var(--text) 9%, transparent)');
    expect(surface).toContain(':hover');
    expect(surface).toContain('var(--text) 15%, transparent');
    expect(surface).toContain(':focus-within');
    expect(surface).toContain('var(--text) 22%, transparent');
  });

  it('reserves welcome-only clearance for the complete panel on every side', () => {
    const marker = shell.indexOf('/* Keep the entire welcome border/halo');
    const clearance = shell.slice(marker);
    expect(clearance).toContain('max-width: calc(var(--content-width) + 32px)');
    expect(clearance).toContain('padding-inline: 16px');
    expect(clearance).toContain('padding-top: 14px');
    expect(clearance).toContain('20px + env(safe-area-inset-bottom, 0px)');
    expect(clearance).toContain('var(--kavora-keyboard-offset, 0px)');
    expect(clearance).not.toContain('.has-messages');
    expect(clearance).not.toContain('overflow: visible');
  });

  it('drops motion on the panel when the reader asks for reduced motion', () => {
    const reduced = shell.slice(shell.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced).toContain('.kv-shell .kv-composer-box');
    expect(reduced).toContain('transition: none');
    expect(reduced).toContain('transform: none');
    expect(composer).not.toContain('.kv-composer-root:has(.kv-composer-input:focus-visible)');
  });
});
