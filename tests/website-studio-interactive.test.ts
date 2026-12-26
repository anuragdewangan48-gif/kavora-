import { describe, expect, it } from 'vitest';
import { createDefaultProject } from '@/features/website-studio/fixtures';
import {
  addStudioProjectFile,
  buildInteractiveStudioPreviewDocument,
  buildStandaloneStudioHtml,
  buildStudioPreviewDocument,
} from '@/features/website-studio/model';
import { buildStudioAiMessages, parseStudioAiUpdates, STUDIO_AI_SYSTEM_PROMPT } from '@/features/website-studio/ai';

describe('full project awareness in the studio AI context', () => {
  it('includes every project file and a manifest, not only the core three', () => {
    let project = createDefaultProject();
    project = addStudioProjectFile(project, 'about.html', '<!doctype html><html><body><h1>About</h1></body></html>')!;
    project = addStudioProjectFile(project, 'gallery.js', 'console.log("gallery");')!;

    const messages = buildStudioAiMessages(project, 'Add a link to the about page in the footer');

    // The default project ships four files (index.html, styles.css, script.js,
    // README.md); the two additions above make six.
    expect(messages[2].content).toContain('Project file manifest (6):');
    expect(messages[2].content).toContain('--- about.html ---');
    expect(messages[2].content).toContain('--- gallery.js ---');
    expect(messages[2].content).toContain('--- index.html ---');
    expect(messages[2].content).toContain('--- styles.css ---');
  });

  it('keeps every message within the chat limit even for full projects', () => {
    let project = createDefaultProject();
    for (const file of project.files) file.content = 'x'.repeat(200_000);
    project = addStudioProjectFile(project, 'about.html', 'y'.repeat(200_000))!;
    const messages = buildStudioAiMessages(project, 'x'.repeat(4000), { activeFile: 'index.html' });
    expect(messages.every((message) => message.content.length <= 32_000)).toBe(true);
  });

  it('no longer instructs the model to be a static-site editor', () => {
    expect(STUDIO_AI_SYSTEM_PROMPT).not.toContain('static-site editor');
    expect(STUDIO_AI_SYSTEM_PROMPT).toContain('complete awareness of the supplied project');
    // Existing contracts depend on this phrase; keep it stable.
    expect(STUDIO_AI_SYSTEM_PROMPT).toContain('Return only fenced code blocks');
  });

  it('parses edits to additional project pages', () => {
    const updates = parseStudioAiUpdates('```about.html\n<h1>About</h1>\n```');
    expect(updates).toEqual([{ path: 'about.html', content: '<h1>About</h1>\n' }]);
  });
});

describe('interactive sandboxed preview runtime', () => {
  const scriptJs = 'document.body.setAttribute("data-runtime", "interactive");';
  const html =
    '<!doctype html><html><head><title>Runtime</title></head><body><button onclick="alert(1)">Run</button><script>window.inlineRan = true;</script></body></html>';

  function project() {
    const value = createDefaultProject();
    return {
      ...value,
      files: value.files.map((file) =>
        file.path === 'index.html'
          ? { ...file, content: html }
          : file.path === 'script.js'
            ? { ...file, content: scriptJs }
            : file,
      ),
    };
  }

  it('runs project JavaScript (inline and script.js) with all network channels closed', () => {
    const doc = buildInteractiveStudioPreviewDocument(project());
    expect(doc).toContain(scriptJs);
    expect(doc).toContain('window.inlineRan = true;');
    expect(doc).toContain("script-src 'unsafe-inline'");
    expect(doc).toContain("connect-src 'none'");
  });

  it('still strips event handlers in the interactive runtime', () => {
    const doc = buildInteractiveStudioPreviewDocument(project());
    expect(doc).not.toContain('onclick');
    expect(doc).not.toContain('alert(1)');
  });

  it('never injects the editor selection runtime into the interactive preview', () => {
    const doc = buildInteractiveStudioPreviewDocument(project());
    expect(doc).not.toContain('data-studio-selected');
    expect(doc).not.toContain('kavora-studio-select');
  });

  it('keeps the strict preview and standalone export behavior unchanged', () => {
    const strict = buildStudioPreviewDocument(project(), false);
    expect(strict).not.toContain(scriptJs);
    expect(strict).not.toContain('window.inlineRan');
    expect(strict).toContain("script-src 'none'");
    const editing = buildStudioPreviewDocument(project(), true);
    expect(editing).not.toContain(scriptJs);
    expect(editing).not.toContain('window.inlineRan');
    const standalone = buildStandaloneStudioHtml(project());
    expect(standalone).toContain(scriptJs);
    expect(standalone).not.toContain('data-studio-id');
  });
});
