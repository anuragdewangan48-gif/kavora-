import type { FileSystemTree, WebContainer } from '@webcontainer/api';
import type { WebsiteProject } from './types';

/**
 * Real WebContainer runtime service for Studio dev projects.
 *
 * One WebContainer can exist per page (the API enforces this), so boot is a
 * module-level singleton promise. The API package is imported lazily, only
 * when the user opens the terminal, so ordinary Studio use never pays for it.
 *
 * Isolation: WebContainers need SharedArrayBuffer, which needs cross-origin
 * isolation. Kavora serves `/studio` with COOP same-origin (global) and COEP
 * credentialless (scoped to /studio in next.config.ts) and boots with
 * `coep: 'credentialless'`, matching the official docs. If the page is not
 * cross-origin isolated (older browser, a host that strips headers), boot
 * fails with a typed error the terminal panel surfaces verbatim — nothing
 * here pretends to run when it cannot.
 */

export type StudioRuntimeStatus =
  'idle' | 'booting' | 'ready' | 'installing' | 'starting-server' | 'running' | 'error';

export interface StudioRuntimeEvent {
  kind: 'log' | 'status' | 'server' | 'error';
  status?: StudioRuntimeStatus;
  /** Raw process output chunk; may be a partial line. */
  text?: string;
  url?: string;
  projectId?: string;
}

type Listener = (event: StudioRuntimeEvent) => void;

const listeners = new Set<Listener>();
let status: StudioRuntimeStatus = 'idle';
let statusProjectId: string | null = null;
let bootPromise: Promise<WebContainer> | null = null;
let container: WebContainer | null = null;
let serverUrl: string | null = null;
let mountedProjectId: string | null = null;
let mountedPaths = new Set<string>();

let installProcess: { kill(): void } | null = null;
let devProcess: { kill(): void } | null = null;
let shellProcess: {
  input: WritableStream<string>;
  kill(): void;
} | null = null;
let shellWriter: WritableStreamDefaultWriter<string> | null = null;

export function subscribeStudioRuntime(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emit(event: StudioRuntimeEvent): void {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // A broken listener must never take the runtime down with it.
    }
  }
}

function setStatus(next: StudioRuntimeStatus, projectId?: string): void {
  status = next;
  if (projectId !== undefined) statusProjectId = projectId;
  emit({ kind: 'status', status: next, projectId: statusProjectId ?? undefined });
}

export function getStudioRuntimeStatus(): {
  status: StudioRuntimeStatus;
  url: string | null;
  projectId: string | null;
} {
  return { status, url: serverUrl, projectId: statusProjectId };
}

/** True once a container exists (boot succeeded at least once). */
export function isStudioRuntimeBooted(): boolean {
  return container !== null;
}

/** Append a host-side line (sync notices, lifecycle) to the terminal log. */
export function logStudioRuntime(text: string): void {
  emit({ kind: 'log', text: text.endsWith('\n') ? text : `${text}\n` });
}

export class StudioRuntimeError extends Error {
  constructor(
    message: string,
    readonly code:
      'not-isolated' | 'boot-failed' | 'no-container' | 'no-package-json' | 'process-failed',
  ) {
    super(message);
    this.name = 'StudioRuntimeError';
  }
}

export function studioIsCrossOriginIsolated(): boolean {
  return typeof window !== 'undefined' && window.crossOriginIsolated === true;
}

/**
 * Build the nested FileSystemTree WebContainer.mount expects from a flat
 * Studio project. Pure and exported for tests.
 */
export function buildStudioFileTree(project: WebsiteProject): FileSystemTree {
  const tree: FileSystemTree = {};
  for (const file of project.files) {
    const parts = file.path.split('/').filter(Boolean);
    if (!parts.length) continue;
    let level = tree;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const part = parts[i]!;
      const existing = level[part];
      if (existing && 'directory' in existing) {
        level = existing.directory;
      } else {
        const directory: FileSystemTree = {};
        level[part] = { directory };
        level = directory;
      }
    }
    level[parts[parts.length - 1]!] = { file: { contents: file.content } };
  }
  return tree;
}

async function streamProcessOutput(
  output: ReadableStream<string>,
  projectId: string,
): Promise<void> {
  const reader = output.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) emit({ kind: 'log', text: value, projectId });
    }
  } catch {
    // Stream closed because the process was killed; nothing to report.
  } finally {
    reader.releaseLock();
  }
}

export async function bootStudioRuntime(projectId: string): Promise<WebContainer> {
  if (container) return container;
  if (bootPromise) return bootPromise;
  if (typeof window === 'undefined') {
    throw new StudioRuntimeError('The dev environment runs in the browser only.', 'no-container');
  }
  if (!studioIsCrossOriginIsolated()) {
    setStatus('error', projectId);
    throw new StudioRuntimeError(
      'This browser context is not cross-origin isolated, so WebContainer cannot start (it needs SharedArrayBuffer). ' +
        'Open Studio over HTTPS (or localhost) in a current Chromium browser with COOP/COEP headers intact, then retry.',
      'not-isolated',
    );
  }
  setStatus('booting', projectId);
  logStudioRuntime('Booting WebContainer (real Node.js runtime in this browser)…\n');
  bootPromise = (async () => {
    try {
      const { WebContainer: WebContainerClass } = await import('@webcontainer/api');
      const instance = await WebContainerClass.boot({ coep: 'credentialless' });
      container = instance;
      instance.on('error', (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        emit({ kind: 'error', text: `WebContainer error: ${message}`, projectId });
        setStatus('error', projectId);
      });
      instance.on('server-ready', (_port: number, url: string) => {
        serverUrl = url;
        setStatus('running', projectId);
        emit({ kind: 'server', url, projectId });
        logStudioRuntime(`Dev server ready: ${url}\n`);
      });
      setStatus('ready', projectId);
      logStudioRuntime('WebContainer ready. Mounting project files…\n');
      return instance;
    } catch (cause) {
      bootPromise = null;
      setStatus('error', projectId);
      if (cause instanceof StudioRuntimeError) throw cause;
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new StudioRuntimeError(`WebContainer failed to boot: ${message}`, 'boot-failed');
    }
  })();
  return bootPromise;
}

/** Mount (or remount, after a project switch) the project into the runtime FS. */
export async function mountStudioProject(project: WebsiteProject): Promise<void> {
  const instance = await bootStudioRuntime(project.id);
  const tree = buildStudioFileTree(project);
  if (mountedProjectId === project.id) {
    // Cheap sync of every file that changed since the last mount.
    for (const file of project.files) {
      await instance.fs.writeFile(file.path, file.content);
      mountedPaths.add(file.path);
    }
    return;
  }
  stopStudioProcesses();
  await instance.mount(tree);
  mountedProjectId = project.id;
  mountedPaths = new Set(project.files.map((file) => file.path));
  serverUrl = null;
  logStudioRuntime(`Mounted ${project.files.length} file(s) from "${project.name}".\n`);
}

/** Sync one edited/renamed/created file into the runtime filesystem. */
export async function syncStudioFileToRuntime(
  projectId: string,
  path: string,
  content: string | null,
): Promise<void> {
  if (!container || mountedProjectId !== projectId) return;
  try {
    if (content === null) {
      await container.fs.rm(path, { force: true });
      mountedPaths.delete(path);
    } else {
      const slash = path.lastIndexOf('/');
      if (slash > 0) {
        await container.fs.mkdir(path.slice(0, slash), { recursive: true }).catch(() => undefined);
      }
      await container.fs.writeFile(path, content);
      mountedPaths.add(path);
    }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    logStudioRuntime(`Could not sync ${path} to the dev environment: ${message}\n`);
  }
}

export async function readStudioRuntimeFile(
  projectId: string,
  path: string,
): Promise<string | null> {
  if (!container || mountedProjectId !== projectId) return null;
  try {
    return await container.fs.readFile(path, 'utf-8');
  } catch {
    return null;
  }
}

/** Ensure the interactive shell (`jsh`) exists and mirror its output. */
export async function ensureStudioShell(projectId: string): Promise<void> {
  if (!container) throw new StudioRuntimeError('Boot the dev environment first.', 'no-container');
  if (shellProcess) return;
  const shell = await container.spawn('jsh');
  shellProcess = shell;
  shellWriter = shell.input.getWriter();
  void streamProcessOutput(shell.output, projectId);
  void shell.exit.then(() => {
    if (shellProcess === shell) {
      shellProcess = null;
      shellWriter = null;
    }
  });
}

export async function writeStudioShellInput(text: string): Promise<void> {
  if (!shellWriter) return;
  await shellWriter.write(text.endsWith('\n') ? text : `${text}\n`);
}

/**
 * Run `npm install` for real. Resolves with the exit code; output streams to
 * the terminal. Safe to call while a previous install runs (no-op join).
 */
export async function installStudioDependencies(project: WebsiteProject): Promise<number> {
  const instance = await bootStudioRuntime(project.id);
  await mountStudioProject(project);
  if (installProcess) {
    logStudioRuntime('An install is already running.\n');
    return -1;
  }
  setStatus('installing', project.id);
  logStudioRuntime('$ npm install\n');
  const proc = await instance.spawn('npm', ['install']);
  installProcess = proc;
  void streamProcessOutput(proc.output, project.id);
  try {
    const code = await proc.exit;
    if (code === 0) {
      setStatus(serverUrl ? 'running' : 'ready', project.id);
      logStudioRuntime('npm install finished.\n');
    } else {
      setStatus('error', project.id);
      logStudioRuntime(`npm install exited with code ${code}.\n`);
    }
    return code;
  } finally {
    if (installProcess === proc) installProcess = null;
  }
}

/**
 * Run the project's `dev` script (`npm run dev`). The dev server URL arrives
 * through the container's `server-ready` event; this resolves once the
 * process is spawned (the URL follows asynchronously).
 */
export async function startStudioDevServer(project: WebsiteProject): Promise<void> {
  const instance = await bootStudioRuntime(project.id);
  await mountStudioProject(project);
  const pkg = project.files.find((file) => file.path === 'package.json');
  if (!pkg) {
    throw new StudioRuntimeError(
      'This project has no package.json, so there is no dev server to start. Create the "Web app (Vite)" template or add a package.json.',
      'no-package-json',
    );
  }
  if (devProcess) {
    logStudioRuntime('A dev server is already running for this project.\n');
    return;
  }
  setStatus('starting-server', project.id);
  logStudioRuntime('$ npm run dev\n');
  const proc = await instance.spawn('npm', ['run', 'dev']);
  devProcess = proc;
  void streamProcessOutput(proc.output, project.id);
  void proc.exit.then((code) => {
    if (devProcess === proc) devProcess = null;
    if (serverUrl && status === 'running') {
      serverUrl = null;
      setStatus('ready', project.id);
      emit({ kind: 'server', url: '', projectId: project.id });
    }
    if (code !== 0 && status !== 'error') {
      logStudioRuntime(`Dev server exited with code ${code}.\n`);
    }
  });
}

export function stopStudioProcesses(): void {
  for (const proc of [installProcess, devProcess]) {
    try {
      proc?.kill();
    } catch {
      // Already dead.
    }
  }
  installProcess = null;
  devProcess = null;
  if (shellWriter) {
    void shellWriter.abort().catch(() => undefined);
    shellWriter = null;
  }
  try {
    shellProcess?.kill();
  } catch {
    // Already dead.
  }
  shellProcess = null;
  if (serverUrl) {
    serverUrl = null;
    emit({ kind: 'server', url: '' });
  }
}

/** Kill every process but keep the container booted for a fresh shell. */
export function stopStudioDevServer(): void {
  try {
    devProcess?.kill();
  } catch {
    // Already dead.
  }
  devProcess = null;
  try {
    installProcess?.kill();
  } catch {
    // Already dead.
  }
  installProcess = null;
  serverUrl = null;
  emit({ kind: 'server', url: '' });
  if (status === 'running' || status === 'starting-server') setStatus('ready');
}
