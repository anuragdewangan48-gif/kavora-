import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const projectRoot = process.cwd();
const globalsCssPath = join(projectRoot, 'src/app/globals.css');
const globalsCss = readFileSync(globalsCssPath, 'utf8');

function stripCommentsAndStrings(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

function parseHexLuminance(hex: string): number {
  const normalized = hex.replace('#', '');
  const channels = normalized.match(/.{2}/g)?.map((part) => Number.parseInt(part, 16) / 255) ?? [];
  const linear = channels.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * (linear[0] ?? 0) + 0.7152 * (linear[1] ?? 0) + 0.0722 * (linear[2] ?? 0);
}

function contrastRatio(hexA: string, hexB: string): number {
  const lumA = parseHexLuminance(hexA);
  const lumB = parseHexLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

describe('Agent 7: globals.css multi-color chatbar & mobile responsive utilities', () => {
  it('is syntactically balanced with zero unclosed braces, parens, brackets, or merge markers', () => {
    expect(globalsCss).not.toMatch(/^(?:<{7}|={7}|>{7})/m);

    const sanitized = stripCommentsAndStrings(globalsCss);
    let braceDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;

    for (const char of sanitized) {
      if (char === '{') braceDepth += 1;
      else if (char === '}') braceDepth -= 1;
      else if (char === '(') parenDepth += 1;
      else if (char === ')') parenDepth -= 1;
      else if (char === '[') bracketDepth += 1;
      else if (char === ']') bracketDepth -= 1;

      expect(braceDepth).toBeGreaterThanOrEqual(0);
      expect(parenDepth).toBeGreaterThanOrEqual(0);
      expect(bracketDepth).toBeGreaterThanOrEqual(0);
    }

    expect(braceDepth).toBe(0);
    expect(parenDepth).toBe(0);
    expect(bracketDepth).toBe(0);
  });

  it('preserves 100% of existing imports, @theme inline tokens, @layer base, and control-target rules', () => {
    const requiredImports = [
      "@import './../styles/tokens.css';",
      "@import 'tailwindcss';",
      "@import 'tw-animate-css';",
      "@import '../styles/shell.css';",
    ];
    for (const imp of requiredImports) {
      expect(globalsCss).toContain(imp);
    }
    expect(globalsCss).not.toContain("@import '../styles/workspace.css';");

    expect(globalsCss).toContain('@custom-variant dark (&:is(.dark *));');
    expect(globalsCss).toContain('@theme inline {');
    expect(globalsCss).toContain('@layer base {');

    const existingThemeTokens = [
      '--font-sans',
      '--font-heading',
      '--spacing',
      '--font-mono',
      '--animate-pulse',
      '--animate-spin',
      '--color-background',
      '--color-foreground',
      '--color-surface',
      '--color-elevated',
      '--color-success',
      '--color-warning',
      '--color-danger',
      '--color-card',
      '--color-card-foreground',
      '--color-popover',
      '--color-popover-foreground',
      '--color-primary',
      '--color-primary-hover',
      '--color-primary-foreground',
      '--color-secondary',
      '--color-secondary-foreground',
      '--color-muted',
      '--color-muted-foreground',
      '--color-accent',
      '--color-accent-foreground',
      '--color-destructive',
      '--color-border',
      '--color-input',
      '--color-ring',
      '--text-xs',
      '--text-sm',
      '--text-base',
      '--text-lg',
      '--text-xl',
      '--text-2xl',
      '--text-3xl',
      '--text-4xl',
      '--tracking-tight',
      '--spacing-1',
      '--spacing-4',
      '--spacing-8',
      '--spacing-12',
      '--spacing-16',
      '--spacing-20',
      '--spacing-24',
    ];

    for (const token of existingThemeTokens) {
      expect(globalsCss).toMatch(new RegExp(`${token}:\\s*[^;]*var\\(`));
    }

    expect(globalsCss).toMatch(
      /@media\s*\(max-width:\s*40rem\)[\s\S]*?min-width:\s*var\(--control-target\);[\s\S]*?min-height:\s*var\(--control-target\);/,
    );
  });

  it('removes dead multi-color chatbar bloat and uses unified monochrome tokens', () => {
    const tokensCss = readFileSync(join(projectRoot, 'src/styles/tokens.css'), 'utf8');
    const composerCss = readFileSync(join(projectRoot, 'src/styles/composer.css'), 'utf8');

    expect(globalsCss).not.toContain('.kavora-chatbar-glow');
    expect(globalsCss).not.toContain('.kavora-pill-amber');
    expect(globalsCss).not.toContain('kavoraChatbarPulse');
    expect(globalsCss).not.toContain('.kavora-press');
    expect(composerCss).not.toContain('kavoraAuraBreathe');
    expect(composerCss).not.toContain('rgb(129 140 248)');
    expect(composerCss).not.toContain('rgb(99 102 241)');

    for (const zToken of [
      '--z-sticky',
      '--z-dock',
      '--z-drawer',
      '--z-scrim',
      '--z-dialog',
      '--z-menu',
      '--z-toast',
      '--z-lightbox',
    ]) {
      expect(tokensCss).toContain(zToken);
    }
  });

  it('uses hardware-grade monochrome composer focus and GPU-accelerated transitions', () => {
    const composerCss = readFileSync(join(projectRoot, 'src/styles/composer.css'), 'utf8');
    const chatCss = readFileSync(join(projectRoot, 'src/styles/chat.css'), 'utf8');

    expect(composerCss).toContain('.kv-composer-box');
    // The artifact workbench was removed with the Artifact feature.
    expect(chatCss).not.toMatch(/\.workbench\.kv-wb-panel/);
    expect(chatCss).not.toMatch(/@keyframes workbench-in/);

    const motionCss = readFileSync(join(projectRoot, 'src/styles/motion.css'), 'utf8');
    expect(motionCss).toMatch(/scale3d\(/);
    expect(motionCss).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?transform:\s*none/,
    );
    expect(globalsCss).not.toContain('.kavora-chip-enter');
  });

  it('supports dynamic viewport height (100dvh / --kavora-vvh), safe-area insets, keyboard-open state, and .no-scrollbar', () => {
    expect(globalsCss).toContain('--kavora-vvh: 100dvh;');
    expect(globalsCss).toContain('height: var(--kavora-vvh, 100dvh);');
    expect(globalsCss).toMatch(
      /\.min-h-dvh-safe\s*\{[\s\S]*?min-height:\s*var\(--kavora-vvh,\s*100dvh\);/,
    );

    // Safe-area bottom padding
    expect(globalsCss).toContain('padding-bottom: max(0.5rem, env(safe-area-inset-bottom));');

    // Keyboard-open HTML attribute selector
    expect(globalsCss).toMatch(/html\[data-keyboard-open=['"]true['"]\]/);

    // .no-scrollbar hides scrollbars while preserving smooth iOS momentum scrolling
    expect(globalsCss).toMatch(
      /\.no-scrollbar\s*\{[\s\S]*?scrollbar-width:\s*none;[\s\S]*?-webkit-overflow-scrolling:\s*touch;/,
    );
    expect(globalsCss).toMatch(/\.no-scrollbar::-webkit-scrollbar\s*\{[\s\S]*?display:\s*none;/);
  });

  it('enforces @media (max-width: 768px) mobile iOS auto-zoom prevention and markdown media/table overflow guards', () => {
    const mobileMediaIndex = globalsCss.indexOf('@media (max-width: 768px)');
    expect(mobileMediaIndex).toBeGreaterThan(-1);

    const mobileSection = globalsCss.slice(mobileMediaIndex);

    // iOS Safari auto-zoom prevention (>= 16px on small screens)
    expect(mobileSection).toContain('font-size: max(16px, 1rem);');
    expect(mobileSection).toContain('textarea');
    expect(mobileSection).toContain('input');

    // Safe-area & dynamic viewport inside mobile media block
    expect(mobileSection).toContain('height: var(--kavora-vvh, 100dvh);');
    expect(mobileSection).toContain('padding-bottom: max(0.5rem, env(safe-area-inset-bottom));');

    // Markdown images and tables never overflow mobile viewports
    expect(mobileSection).toMatch(/\.editorial-prose img[\s\S]*?max-width:\s*100%;/);
    expect(mobileSection).toMatch(/\.editorial-prose table[\s\S]*?max-width:\s*100%;/);
    const markdownCss = readFileSync(join(projectRoot, 'src/styles/markdown.css'), 'utf8');
    expect(globalsCss).toContain("@import '../styles/markdown.css'");
    expect(markdownCss).toMatch(
      /\.kv-markdown \.kv-msg-table-wrap\s*\{[^}]*max-width:\s*100%;[^}]*overflow-x:\s*auto;/,
    );
  });

  it('defines theme-scoped --text-faint and --hairline in dark and light themes plus 4px spacing & rail geometry tokens', () => {
    const tokensCss = readFileSync(join(projectRoot, 'src/styles/tokens.css'), 'utf8');
    const shellCss = readFileSync(join(projectRoot, 'src/styles/shell.css'), 'utf8');

    // No stray 1px width assignment to --hairline
    expect(tokensCss).not.toMatch(/--hairline:\s*1px/);
    expect(shellCss).not.toMatch(/var\(--hairline\)\s+solid/);

    // Dark :root block checks
    const rootMatch = tokensCss.match(/:root\s*\{([\s\S]*?)\}/);
    expect(rootMatch).not.toBeNull();
    const rootBlock = rootMatch?.[1] ?? '';
    expect(rootBlock).toMatch(/--text-faint:\s*#8d8c97;/i);
    expect(rootBlock).toMatch(/--hairline:\s*#211f27;/i);

    // Light theme block checks ([data-theme="light"], .light)
    expect(tokensCss).toMatch(/\[data-theme=['"]light['"]\]/);
    expect(tokensCss).toContain('.light {');
    const lightMatch = tokensCss.match(/\.light\s*\{([\s\S]*?)\}/);
    expect(lightMatch).not.toBeNull();
    const lightBlock = lightMatch?.[1] ?? '';
    expect(lightBlock).toMatch(/--text-faint:\s*#62626a;/i);
    expect(lightBlock).toMatch(/--hairline:\s*#ececef;/i);

    // Contrast sanity checks against theme backgrounds
    expect(contrastRatio('#8d8c97', '#0e0d12')).toBeGreaterThan(4.5);
    expect(contrastRatio('#62626a', '#fcfcfc')).toBeGreaterThan(4.5);

    // 4px geometry spacing contract in :root
    const expectedSpacing: Record<string, string> = {
      '--space-1': '4px',
      '--space-2': '8px',
      '--space-3': '12px',
      '--space-4': '16px',
      '--space-5': '20px',
      '--space-6': '24px',
      '--space-8': '32px',
      '--space-10': '40px',
      '--space-11': '44px',
      '--space-12': '48px',
      '--space-16': '64px',
      '--space-24': '96px',
    };
    for (const [token, value] of Object.entries(expectedSpacing)) {
      expect(rootBlock).toMatch(new RegExp(`${token}:\\s*${value};`));
    }

    // Mathematical component geometry tokens
    expect(rootBlock).toMatch(/--sidebar-width:\s*248px;/);
    expect(rootBlock).toMatch(/--sidebar-rail-width:\s*64px;/);
    expect(rootBlock).toMatch(/--header-height:\s*56px;/);
    expect(rootBlock).toMatch(/--control-target:\s*44px;/);
    expect(rootBlock).toMatch(/--reading-width:\s*720px;/);
    expect(rootBlock).toMatch(/--modal-max-width:\s*480px;/);
    expect(rootBlock).toMatch(/--radius-media:\s*12px;/);
    expect(rootBlock).toMatch(/--radius-card:\s*12px;/);

    // Collapsed sidebar rail and hairline borders in shell.css
    expect(shellCss).toContain('var(--sidebar-rail-width, 56px)');
    expect(shellCss).toContain('var(--space-hairline) solid var(--hairline)');
  });
});
