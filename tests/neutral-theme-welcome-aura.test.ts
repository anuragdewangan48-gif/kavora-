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
    expect(composer).toContain('conic-gradient(from var(--kv-composer-angle)');
    expect(composer).toContain('@property --kv-composer-angle');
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
  it('removes the typing-area box and masks color out of the center', () => {
    const start = composer.indexOf('.kv-composer-input-wrap {');
    const inputSurface = composer.slice(start, composer.indexOf('}', start));
    expect(inputSurface).toContain('background: transparent');
    expect(inputSurface).toContain('box-shadow: none');
    expect(inputSurface).not.toContain('inset 0 0');
    expect(composer).toContain('mask-composite: exclude');
    expect(composer).toContain('-webkit-mask-composite: xor');
    expect(composer).toContain('@supports (mask-composite: exclude)');
    expect(composer).not.toContain('perspective(');
    expect(composer).not.toContain('rotateX(');
    expect(composer).not.toContain('translate3d(0, 3px, 0)');
    const ringStart = composer.indexOf(".kv-composer-root[data-welcome-effects='true']::after {");
    const ring = composer.slice(ringStart, composer.indexOf('}', ringStart));
    expect(ring).toContain('inset: 0;');
    expect(composer).toContain('filter: blur(3px)');
    expect(composer).not.toContain('caret-color: transparent');
  });
  it('reserves welcome-only clearance for the complete halo on every side', () => {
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

  it('keeps reduced-motion borders static and preserves keyboard focus', () => {
    expect(composer).toContain('animation: none !important; transform: none;');
    expect(composer).not.toContain('.kv-composer-root:has(.kv-composer-input:focus-visible)');
    expect(composer).toContain('.kv-composer-input-wrap:has(.kv-composer-input:focus-visible)::after');
    expect(composer).toContain('width: 24px');
    expect(composer).toContain('height: 2px');
    expect(composer).toContain('pointer-events: none');
  });
});
