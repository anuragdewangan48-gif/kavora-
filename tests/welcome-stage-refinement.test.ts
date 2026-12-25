import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Structural guards for the welcome stage.
 *
 * These are not pixel tests: they pin the decisions that produced the visual
 * regressions this refinement fixed, so a later edit cannot silently bring them
 * back. Comments are stripped so prose about a former problem never satisfies
 * a check.
 */
const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');

const sculptureCss = stripComments(read('src/styles/welcome-sculpture.css'));
const stageCss = stripComments(read('src/styles/welcome-stage.css'));
const shellSource = read('src/components/layout/WorkspaceShell.tsx');

describe('welcome sculpture frame', () => {
  it('is shipped by a statically imported module, not only by the lazy chunk', () => {
    // A stylesheet imported only from a `lazy()` module is dropped from the dev
    // graph, which rendered the host as an unstyled 300x150 canvas.
    expect(shellSource).toMatch(
      /import\s+'@\/styles\/welcome-sculpture\.css';/,
    );
  });

  it('reserves its own space in flow so it cannot overlap the heading or composer', () => {
    const frame = sculptureCss.slice(
      sculptureCss.indexOf('.kv-welcome-sculpture {'),
      sculptureCss.indexOf('.kv-welcome-sculpture-canvas'),
    );
    expect(frame).toMatch(/position:\s*relative;/);
    expect(frame).not.toMatch(/position:\s*absolute;/);
    expect(frame).toMatch(/height:\s*var\(--kv-art-height\)/);
  });

  it('feathers every edge of the layer', () => {
    expect(sculptureCss).toMatch(/mask-image:\s*radial-gradient\(/);
  });

  it('has no grey light-mode halo and keeps the deep navy tint for dark mode only', () => {
    // `#020917` mixed into `var(--bg)` produced a muddy grey disc on white.
    expect(sculptureCss).not.toMatch(/#020917/i);
    const lightAtmosphere = sculptureCss.slice(
      sculptureCss.indexOf('.kv-welcome-sculpture {'),
      sculptureCss.indexOf("[data-theme='dark']"),
    );
    expect(lightAtmosphere).not.toMatch(/var\(--bg\)/);
    expect(lightAtmosphere).not.toMatch(/radial-gradient\([\s\S]*#0b3f7a/);
    expect(sculptureCss).toMatch(
      /\[data-theme='dark'\]\s*\.kv-welcome-sculpture/,
    );
  });
});

describe('welcome stage composition', () => {
  it('gives the art the free space and pins the composer under it', () => {
    const innerRule = stageCss.slice(
      stageCss.indexOf('.kv-shell .chat-main.is-empty .kv-welcome-inner.kv-welcome-art {'),
      stageCss.indexOf('.kv-shell .chat-main.is-empty > .kv-welcome > .kv-dock {'),
    );
    expect(innerRule).toMatch(/flex:\s*1 1 auto;/);
    expect(innerRule).toMatch(/overflow:\s*hidden;/);

    const dockRule = stageCss.slice(
      stageCss.indexOf('.kv-shell .chat-main.is-empty > .kv-welcome > .kv-dock {'),
    );
    expect(dockRule).toMatch(/flex:\s*0 0 auto;/);
    expect(dockRule).toMatch(/margin-top:\s*0;/);
  });

  it('keeps one editorial greeting scale with balanced wrapping', () => {
    expect(stageCss).toMatch(/text-wrap:\s*balance;/);
    expect(stageCss).toMatch(/font-family:\s*var\(--font-display\);/);
    expect(stageCss).toMatch(/font-size:\s*clamp\(30px/);
  });

  it('shows the composer beam only in the welcome state, without a pointer target', () => {
    expect(stageCss).toMatch(/@property --kv-beam-angle/);
    const beam = stageCss.slice(stageCss.indexOf('.kv-composer-root .kv-composer-box::after'));
    expect(beam).toMatch(/pointer-events:\s*none;/);
    expect(beam).toMatch(/inset:\s*0;/);
    expect(stageCss).toMatch(
      /\.kv-composer-root\[data-welcome-effects='true'\]\s*\.kv-composer-box::after\s*\{[^}]*opacity:/,
    );
    // Resting state is invisible: the beam never appears mid-conversation.
    expect(beam).toMatch(/opacity:\s*0;/);
    expect(stageCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*kv-composer-box::after[\s\S]*animation:\s*none;/,
    );
  });

  it('never truncates the model chip inside a word on a narrow phone', () => {
    expect(stageCss).toMatch(/\.kv-composer-model-name-compact\s*\{[^}]*display:\s*none;/);
    expect(stageCss).toMatch(/@media \(max-width: 420px\)[\s\S]*kv-composer-model-name-full[\s\S]*display:\s*none;/);
  });
});
