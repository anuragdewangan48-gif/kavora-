// @vitest-environment jsdom
/**
 * To-Do template, dev (WebContainer) template, storage bridge, and the
 * extended file model. The To-Do app itself is exercised by loading its
 * built interactive preview document into jsdom and driving the DOM the
 * way a user would: add a task, complete it with the ring button, search.
 */
import { NextRequest } from 'next/server';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { createDevProject } from '@/features/website-studio/dev-template';
import {
  buildInteractiveStudioPreviewDocument,
  deleteStudioProjectFile,
  getStudioFile,
  isStudioDevProject,
  languageForPath,
  normalizeStudioProject,
  renameStudioProjectFile,
} from '@/features/website-studio/model';
import {
  applyStudioStorageRequest,
  parseStudioStorageRequest,
  studioStorageHostKey,
} from '@/features/website-studio/storage-bridge';
import { createTodoProject } from '@/features/website-studio/todo-template';
import { buildStudioFileTree } from '@/features/website-studio/webcontainer-runtime';
import { proxy } from '@/proxy';

const NOW = '2026-01-01T00:00:00.000Z';

describe('to-do template project', () => {
  it('is a valid studio project of kind todo with the four app files', () => {
    const project = createTodoProject('Tasks', 'project-todo-test', NOW);
    expect(project.kind).toBe('todo');
    expect(project.files.map((f) => f.path)).toEqual([
      'index.html',
      'styles.css',
      'script.js',
      'README.md',
    ]);
    expect(normalizeStudioProject(project)).not.toBeNull();
    expect(normalizeStudioProject(JSON.parse(JSON.stringify(project)))?.kind).toBe('todo');
  });

  it('ships every view, the signature completion UI, and bridged persistence', () => {
    const project = createTodoProject('Tasks', 'project-todo-test', NOW);
    const html = getStudioFile(project, 'index.html')!.content;
    const css = getStudioFile(project, 'styles.css')!.content;
    const js = getStudioFile(project, 'script.js')!.content;
    for (const view of ['today', 'upcoming', 'all', 'completed', 'important']) {
      expect(html).toContain(`data-view="${view}"`);
    }
    expect(html).toContain('id="drawer"');
    expect(html).toContain('id="search-input"');
    expect(html).toContain('id="composer-input"');
    expect(css).toContain('@keyframes ringSweep');
    expect(css).toContain('@keyframes tickDraw');
    expect(css).toContain('.task-row.just-done');
    expect(js).toContain('kavora-studio-storage');
    expect(js).toContain('kavora-todo-v1');
  });

  it('runs in the interactive preview: seeds, adds, completes, persists', async () => {
    const project = createTodoProject('Tasks', 'project-todo-dom', NOW);
    const doc = buildInteractiveStudioPreviewDocument(project);
    const dom = new JSDOM(doc, {
      url: 'http://localhost/studio',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
    });
    const { window } = dom;
    const { document } = window;
    // The app loads state asynchronously (storage probe/bridge).
    await new Promise((resolve) => setTimeout(resolve, 60));

    const titles = Array.from(document.querySelectorAll('.task-title')).map((n) => n.textContent);
    expect(titles.length).toBeGreaterThanOrEqual(3);
    expect(titles.join(' ')).toContain('design brief');

    // Add a task through the composer.
    const composer = document.querySelector('#composer-input') as HTMLInputElement;
    composer.value = 'Book the studio tour';
    document
      .querySelector('#composer-add')
      ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    const afterAdd = Array.from(document.querySelectorAll('.task-title')).map((n) => n.textContent);
    expect(afterAdd).toContain('Book the studio tour');

    // Complete the first open task with the signature circle button.
    const before = (document.querySelector('[data-count-for="today"]') as HTMLElement)?.textContent;
    const completeBtn = document.querySelector(
      '.task-row:not(.is-done) .complete-btn',
    ) as HTMLButtonElement;
    expect(completeBtn).not.toBeNull();
    completeBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    // Persistence is debounced (60ms) inside the app; let it flush.
    await new Promise((resolve) => setTimeout(resolve, 180));
    const toast = document.querySelector('#toast-message')?.textContent ?? '';
    expect(toast).toContain('Completed');
    expect(document.querySelector('#toast-action')?.textContent).toBe('Undo');

    // State persisted to localStorage under the app key.
    const stored = window.localStorage.getItem('kavora-todo-v1');
    expect(stored).toBeTruthy();
    const parsed = JSON.parse(stored!);
    const added = parsed.tasks.find((t: { title: string }) => t.title === 'Book the studio tour');
    expect(added).toBeTruthy();
    expect(before).toBeTruthy();

    // Reloading from the persisted state (fresh DOM, same storage) keeps it.
    // beforeParse seeds localStorage before any page script runs.
    const dom2 = new JSDOM(doc, {
      url: 'http://localhost/studio',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      beforeParse(window) {
        window.localStorage.setItem('kavora-todo-v1', stored!);
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const titles2 = Array.from(dom2.window.document.querySelectorAll('.task-title')).map(
      (n) => n.textContent,
    );
    expect(titles2).toContain('Book the studio tour');

    // Search filters the list (within the current Today view).
    const search = dom2.window.document.querySelector('#search-input') as HTMLInputElement;
    search.value = 'brief';
    search.dispatchEvent(new dom2.window.Event('input', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const filtered = Array.from(dom2.window.document.querySelectorAll('.task-title')).map(
      (n) => n.textContent,
    );
    expect(filtered.join(' ')).toContain('design brief');
    expect(filtered.join(' ')).not.toContain('Water the plants');
  });
});

describe('dev (WebContainer) template project', () => {
  it('is a valid dev project with a runnable package.json', () => {
    const project = createDevProject('Dev app', 'project-dev-test', NOW);
    expect(project.kind).toBe('dev');
    expect(isStudioDevProject(project)).toBe(true);
    const pkg = JSON.parse(getStudioFile(project, 'package.json')!.content);
    expect(pkg.scripts.dev).toContain('vite');
    expect(normalizeStudioProject(project)).not.toBeNull();
    expect(getStudioFile(project, 'src/main.ts')).toBeTruthy();
  });

  it('builds a nested WebContainer filesystem tree', () => {
    const project = createDevProject('Dev app', 'project-dev-test', NOW);
    const tree = buildStudioFileTree(project);
    expect(tree['package.json']).toEqual({ file: { contents: expect.stringContaining('"vite"') } });
    const src = (tree['src'] as { directory: Record<string, unknown> }).directory;
    expect(Object.keys(src).sort()).toEqual(['main.ts', 'style.css']);
  });

  it('accepts json/ts/tsx languages and still rejects other extensions', () => {
    expect(languageForPath('package.json')).toBe('json');
    expect(languageForPath('src/main.ts')).toBe('typescript');
    expect(languageForPath('src/App.tsx')).toBe('typescript');
    expect(languageForPath('src/view.jsx')).toBe('jsx');
    expect(languageForPath('evil.exe')).toBeNull();
    expect(languageForPath('.env')).toBeNull();
  });
});

describe('file rename/delete model', () => {
  it('renames non-core files and refuses core files and collisions', () => {
    const project = createDevProject('Dev app', 'project-dev-test', NOW);
    const renamed = renameStudioProjectFile(project, 'src/main.ts', 'src/app.ts');
    expect(renamed).not.toBeNull();
    expect(getStudioFile(renamed!, 'src/app.ts')).toBeTruthy();
    expect(getStudioFile(renamed!, 'src/main.ts')).toBeUndefined();
    expect(renameStudioProjectFile(project, 'index.html', 'home.html')).toBeNull();
    expect(renameStudioProjectFile(project, 'src/main.ts', 'index.html')).toBeNull();
    expect(renameStudioProjectFile(project, 'src/main.ts', 'src/style.css')).toBeNull();
    expect(renameStudioProjectFile(project, 'src/main.ts', 'src/main.exe')).toBeNull();
  });

  it('deletes non-core files and keeps core files', () => {
    const project = createDevProject('Dev app', 'project-dev-test', NOW);
    const deleted = deleteStudioProjectFile(project, 'tsconfig.json');
    expect(deleted).not.toBeNull();
    expect(getStudioFile(deleted!, 'tsconfig.json')).toBeUndefined();
    expect(deleteStudioProjectFile(project, 'styles.css')?.id).toBeUndefined(); // core -> null
    expect(deleteStudioProjectFile(project, 'missing.md')).toBeNull();
  });
});

describe('host storage bridge', () => {
  it('validates requests and applies them namespaced by project', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    const set = parseStudioStorageRequest({
      type: 'kavora-studio-storage',
      id: 'r1',
      op: 'set',
      key: 'kavora-todo-v1',
      value: '{"a":1}',
    });
    expect(set).not.toBeNull();
    const result = applyStudioStorageRequest(storage, 'project-x', set!);
    expect(result.ok).toBe(true);
    expect(store.get(studioStorageHostKey('project-x', 'kavora-todo-v1'))).toBe('{"a":1}');

    const get = parseStudioStorageRequest({
      type: 'kavora-studio-storage',
      id: 'r2',
      op: 'get',
      key: 'kavora-todo-v1',
    });
    expect(applyStudioStorageRequest(storage, 'project-x', get!).value).toBe('{"a":1}');
    // A different project cannot read it.
    expect(applyStudioStorageRequest(storage, 'project-y', get!).value).toBeNull();
  });

  it('rejects malformed or hostile payloads', () => {
    expect(parseStudioStorageRequest(null)).toBeNull();
    expect(parseStudioStorageRequest({ type: 'other', id: 'x', op: 'get', key: 'k' })).toBeNull();
    expect(
      parseStudioStorageRequest({
        type: 'kavora-studio-storage',
        id: 'x',
        op: 'get',
        key: '../etc',
      }),
    ).toBeNull();
    expect(
      parseStudioStorageRequest({ type: 'kavora-studio-storage', id: 'x', op: 'nuke', key: 'k' }),
    ).toBeNull();
    expect(
      parseStudioStorageRequest({
        type: 'kavora-studio-storage',
        id: 'x',
        op: 'set',
        key: 'k',
        value: 42,
      }),
    ).toBeNull();
    expect(
      parseStudioStorageRequest({
        type: 'kavora-studio-storage',
        id: 'x',
        op: 'set',
        key: 'k',
        value: 'x'.repeat(200_001),
      }),
    ).toBeNull();
  });

  it('reports failure instead of throwing when storage is unavailable', () => {
    const broken = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    const req = parseStudioStorageRequest({
      type: 'kavora-studio-storage',
      id: 'r',
      op: 'get',
      key: 'k',
    })!;
    expect(applyStudioStorageRequest(broken, 'p', req).ok).toBe(false);
  });
});

describe('studio-scoped CSP for WebContainer', () => {
  function cspFor(path: string): string {
    const request = new NextRequest(`https://kavora.example.com${path}`);
    return proxy(request).headers.get('content-security-policy') ?? '';
  }

  it('grants webcontainer allowances to /studio only', () => {
    const studio = cspFor('/studio');
    expect(studio).toContain('https://*.webcontainer.io');
    expect(studio).toContain('https://unpkg.com');
    expect(studio).toContain("frame-src 'self' about: https://*.webcontainer.io");

    const home = cspFor('/');
    expect(home).not.toContain('webcontainer.io');
    expect(home).not.toContain('unpkg.com');
    expect(home).toContain("frame-src 'self' about:");
  });
});
