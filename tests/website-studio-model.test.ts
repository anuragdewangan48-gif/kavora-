import { describe, expect, it } from 'vitest';
import { createDefaultProject } from '@/features/website-studio/fixtures';
import {
  applyStudioStyles,
  buildStandaloneStudioHtml,
  buildStudioPreviewDocument,
  createDefaultLibrary,
  createStudioDiff,
  describeStudioElement,
  ensureStudioIds,
  parseStudioLibrary,
  stripStudioIds,
  updateStudioElementText,
} from '@/features/website-studio/model';

const NOW = '2026-12-26T00:00:00.000Z';

describe('website studio project model', () => {
  it('keeps existing selection hooks and does not rewrite script contents', () => {
    const source = '<html><body><script>const example = "<div>not markup</div>";</script><h1 id="title">Hello</h1></body></html>';
    const result = ensureStudioIds(source);
    expect(result).toContain('<h1 id="title" data-studio-id="h1-title">Hello</h1>');
    expect(result).toContain('const example = "<div>not markup</div>";');
    expect(ensureStudioIds(result)).toBe(result);
  });

  it('does not treat markup inside raw text as an editable element', () => {
    const source = '<script>const fake = "<div data-studio-id=\\"hero-title\\">Bad</div>";</script><p data-studio-id="hero-description">Safe</p>';
    expect(describeStudioElement(source, 'hero-title')).toBeNull();
    expect(describeStudioElement(source, 'hero-description')?.text).toBe('Safe');
    expect(ensureStudioIds(source)).toContain('const fake = "<div data-studio-id=\\"hero-title\\">Bad</div>";');
    expect(describeStudioElement('<!-- <div data-studio-id="hero-title">Bad</div> --><p data-studio-id="hero-description">Safe</p>', 'hero-title')).toBeNull();
  });

  it('describes and updates a plain text element without injecting markup', () => {
    const project = createDefaultProject();
    const descriptor = describeStudioElement(
      project.files.find((file) => file.path === 'index.html')!.content,
      'hero-description',
    );
    expect(descriptor).toMatchObject({ id: 'hero-description', tag: 'p', filePath: 'index.html' });
    const updated = updateStudioElementText(project, 'hero-description', 'A <better> & bolder idea', NOW);
    const html = updated.files.find((file) => file.path === 'index.html')!.content;
    expect(html).toContain('A &lt;better&gt; &amp; bolder idea');
    expect(html).not.toContain('<better>');
    expect(describeStudioElement(html, 'hero-description')?.text).toBe('A <better> & bolder idea');
  });

  it('requires Code mode for nested markup instead of flattening it', () => {
    const project = createDefaultProject();
    const html = project.files.find((file) => file.path === 'index.html')!.content;
    expect(describeStudioElement(html, 'hero-title')?.hasMarkup).toBe(true);
    expect(updateStudioElementText(project, 'hero-title', 'Flattened', NOW)).toBe(project);
  });

  it('writes visual properties into the same CSS file used by the preview', () => {
    const project = createDefaultProject();
    const updated = applyStudioStyles(
      project,
      'hero-title',
      { color: '#112233', fontSize: '72px', padding: '24px', textAlign: 'center' },
      NOW,
    );
    const css = updated.files.find((file) => file.path === 'styles.css')!.content;
    expect(css).toContain('[data-studio-id="hero-title"]');
    expect(css).toContain('color: #112233;');
    expect(css).toContain('font-size: 72px;');
    expect(css).toContain('padding: 24px;');
    expect(css).toContain('text-align: center;');
    const again = applyStudioStyles(updated, 'hero-title', { color: '#445566' }, NOW);
    const nextCss = again.files.find((file) => file.path === 'styles.css')!.content;
    expect(nextCss.match(/\[data-studio-id="hero-title"\]/g)).toHaveLength(1);
    expect(nextCss).toContain('font-size: 72px;');
    expect(nextCss).toContain('color: #445566;');
  });

  it('rejects CSS declaration injection through the inspector', () => {
    const project = createDefaultProject();
    const updated = applyStudioStyles(project, 'hero-title', { color: 'red; background-image: url(secret)' }, NOW);
    expect(updated).toBe(project);
  });

  it('shows the nearest trailing context in a bounded diff', () => {
    const before = createDefaultProject();
    const after = createDefaultProject();
    before.files.find((file) => file.path === 'index.html')!.content = 'one\ntwo\nold\nfour\nfive\nsix';
    after.files.find((file) => file.path === 'index.html')!.content = 'one\ntwo\nnew\nfour\nfive\nsix';
    const diff = createStudioDiff(before, after)[0];
    expect(diff?.lines.map((line) => `${line.type}:${line.text}`)).toEqual([
      'context:one',
      'context:two',
      'deletion:old',
      'addition:new',
      'context:five',
      'context:six',
    ]);
  });

  it('round-trips a valid library and rejects malformed persistence', () => {
    const library = createDefaultLibrary();
    const restored = parseStudioLibrary(JSON.stringify(library));
    expect(restored?.activeProjectId).toBe(library.activeProjectId);
    expect(restored?.projects[0]?.name).toBe('North & Form');
    expect(parseStudioLibrary('{not json')).toBeNull();
    expect(parseStudioLibrary(JSON.stringify({ ...library, activeProjectId: 'missing' }))).toBeNull();
  });
});

describe('website studio document serialization', () => {
  it('inlines assets into an isolated preview and includes selection runtime only in edit mode', () => {
    const project = createDefaultProject();
    const preview = buildStudioPreviewDocument(project, true);
    expect(preview).toContain('Content-Security-Policy');
    expect(preview).toContain("default-src 'none'");
    expect(preview).toContain('data-studio-styles');
    expect(preview).toContain('kavora-studio-select');
    expect(preview).toContain('data-studio-id="hero-title"');
    const readOnly = buildStudioPreviewDocument(project, false);
    expect(readOnly).not.toContain('kavora-studio-select');
  });

  it('uses the request nonce for sandboxed preview scripts but not portable exports', () => {
    const project = createDefaultProject();
    const preview = buildStudioPreviewDocument(project, true, 'request-nonce');
    const scripts = preview.match(/<script\b[^>]*>/gi) ?? [];
    expect(scripts.length).toBeGreaterThan(0);
    expect(scripts.every((tag) => tag.includes('nonce="request-nonce"'))).toBe(true);
    expect(preview).toContain("frame-src 'none'");
    expect(buildStandaloneStudioHtml(project)).not.toContain('nonce="request-nonce"');
  });

  it('removes editor hooks and runtime from portable HTML', () => {
    const html = buildStandaloneStudioHtml(createDefaultProject());
    expect(html).not.toContain('data-studio-id');
    expect(html).not.toContain('kavora-studio-select');
    expect(html).toContain('<style data-studio-styles>');
    expect(stripStudioIds('<div data-studio-id="x" class="y">Hello</div>')).toBe('<div class="y">Hello</div>');
  });

  it('strips project scripts and event handlers from previews but preserves them in exports', () => {
    const project = createDefaultProject();
    project.files.find((file) => file.path === 'index.html')!.content = `<!doctype html><html><body onload="projectHandler()"><script>projectInline()</script><script src="https://example.test/project.js"></script><a href="javascript:projectLink()">Open</a><h1 data-studio-id="hero-title">Safe</h1></body></html>`;
    project.files.find((file) => file.path === 'script.js')!.content = 'projectExternal()';
    const preview = buildStudioPreviewDocument(project, true, 'request-nonce');
    expect(preview).not.toContain('projectInline');
    expect(preview).not.toContain('projectExternal');
    expect(preview).not.toContain('projectHandler');
    expect(preview).not.toContain('javascript:');
    expect(preview).toContain('data-studio-runtime');
    expect(preview).toContain('nonce="request-nonce"');
    expect(preview).toContain("script-src 'nonce-request-nonce'");
    const exported = buildStandaloneStudioHtml(project);
    expect(exported).toContain('projectInline');
    expect(exported).toContain('projectExternal');
    expect(exported).toContain('projectHandler');
  });
});
