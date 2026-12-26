'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { CirclePlay, Download, Square, TerminalSquare, X } from 'lucide-react';
import { isStudioDevProject } from '../model';
import {
  bootStudioRuntime,
  ensureStudioShell,
  getStudioRuntimeStatus,
  installStudioDependencies,
  isStudioRuntimeBooted,
  logStudioRuntime,
  mountStudioProject,
  startStudioDevServer,
  stopStudioDevServer,
  subscribeStudioRuntime,
  writeStudioShellInput,
  type StudioRuntimeStatus,
} from '../webcontainer-runtime';
import type { WebsiteProject } from '../types';

interface StudioTerminalProps {
  project: WebsiteProject;
  onServerUrlChange: (url: string | null) => void;
  onClose: () => void;
}

const MAX_LOG_LINES = 600;

const STATUS_LABEL: Record<StudioRuntimeStatus, string> = {
  idle: 'Not started',
  booting: 'Booting runtime…',
  ready: 'Ready',
  installing: 'Installing dependencies…',
  'starting-server': 'Starting dev server…',
  running: 'Dev server running',
  error: 'Error — see log',
};

export function StudioTerminal({ project, onServerUrlChange, onClose }: StudioTerminalProps) {
  const [lines, setLines] = useState<string[]>([]);
  const [status, setStatus] = useState<StudioRuntimeStatus>(() => getStudioRuntimeStatus().status);
  const [busy, setBusy] = useState(false);
  const [command, setCommand] = useState('');
  const [shellReady, setShellReady] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);
  const projectRef = useRef(project);
  const onServerUrlChangeRef = useRef(onServerUrlChange);
  useEffect(() => {
    projectRef.current = project;
  }, [project]);
  useEffect(() => {
    onServerUrlChangeRef.current = onServerUrlChange;
  }, [onServerUrlChange]);
  const isDev = isStudioDevProject(project);

  useEffect(() => {
    return subscribeStudioRuntime((event) => {
      if (event.kind === 'log' && event.text) {
        setLines((current) => {
          const chunks = event.text!.split(/(?<=\n)/);
          const next = [...current, ...chunks].filter((line) => line.length > 0);
          return next.slice(-MAX_LOG_LINES);
        });
      } else if (event.kind === 'status' && event.status) {
        setStatus(event.status);
      } else if (event.kind === 'server') {
        onServerUrlChangeRef.current(event.url ? event.url : null);
      } else if (event.kind === 'error' && event.text) {
        setLines((current) => [...current.slice(-MAX_LOG_LINES + 1), `${event.text}\n`]);
      }
    });
  }, []);

  useEffect(() => {
    const node = logRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [lines, status]);

  const run = useCallback(
    async (label: string, action: () => Promise<void>) => {
      if (busy) return;
      setBusy(true);
      logStudioRuntime(`\n— ${label} —\n`);
      try {
        await action();
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        logStudioRuntime(`Error: ${message}\n`);
        setStatus('error');
      } finally {
        setBusy(false);
      }
    },
    [busy],
  );

  const handleBoot = () =>
    void run('Boot dev environment', async () => {
      await bootStudioRuntime(projectRef.current.id);
      await mountStudioProject(projectRef.current);
      await ensureStudioShell(projectRef.current.id);
      setShellReady(true);
    });

  const handleInstall = () =>
    void run('npm install', async () => {
      await installStudioDependencies(projectRef.current);
    });

  const handleDevServer = () =>
    void run('npm run dev', async () => {
      await startStudioDevServer(projectRef.current);
    });

  const handleStop = () => {
    stopStudioDevServer();
    logStudioRuntime('Stopped dev server and background processes.\n');
  };

  const submitCommand = (event: React.FormEvent) => {
    event.preventDefault();
    const value = command.trim();
    if (!value) return;
    setCommand('');
    logStudioRuntime(`$ ${value}\n`);
    void (async () => {
      try {
        if (!shellReady) {
          await bootStudioRuntime(projectRef.current.id);
          await mountStudioProject(projectRef.current);
          await ensureStudioShell(projectRef.current.id);
          setShellReady(true);
        }
        await writeStudioShellInput(value);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        logStudioRuntime(`Error: ${message}\n`);
      }
    })();
  };

  // Boot stays available until a container actually exists — including
  // after a failed boot (e.g. headers stripped by a proxy), so the user can
  // fix the environment and retry without reloading the page.
  const booted =
    isStudioRuntimeBooted() ||
    status === 'ready' ||
    status === 'running' ||
    status === 'installing' ||
    status === 'starting-server';
  const showActions = booted;

  return (
    <section className="studio-terminal" aria-label="Dev environment terminal">
      <header className="studio-terminal-head">
        <span className="studio-terminal-title">
          <TerminalSquare aria-hidden="true" /> Terminal
          <span className={`studio-runtime-pill studio-runtime-${status}`} role="status">
            {STATUS_LABEL[status]}
          </span>
        </span>
        <span className="studio-terminal-actions">
          {!showActions && (
            <button
              type="button"
              className="studio-button studio-button-primary studio-button-small"
              onClick={handleBoot}
              disabled={busy}
            >
              Boot dev environment
            </button>
          )}
          {showActions && (
            <>
              <button
                type="button"
                className="studio-button studio-button-small"
                onClick={handleInstall}
                disabled={busy || !isDev}
                title={
                  isDev ? 'Run npm install in the WebContainer' : 'This project has no package.json'
                }
              >
                <Download aria-hidden="true" /> Install deps
              </button>
              <button
                type="button"
                className="studio-button studio-button-small"
                onClick={handleDevServer}
                disabled={busy || !isDev}
                title={isDev ? 'Run npm run dev' : 'This project has no package.json dev script'}
              >
                <CirclePlay aria-hidden="true" /> Start dev server
              </button>
              <button
                type="button"
                className="studio-button studio-button-small"
                onClick={handleStop}
                disabled={busy}
              >
                <Square aria-hidden="true" /> Stop
              </button>
            </>
          )}
          <button
            type="button"
            className="studio-icon-button studio-icon-button-small"
            aria-label="Close terminal"
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </button>
        </span>
      </header>
      {!isDev && (
        <p className="studio-terminal-note">
          This is a static project. The terminal still boots a real Node.js runtime; to run a dev
          server, create the &ldquo;Web app (Vite)&rdquo; template or set this project up with a
          package.json.
        </p>
      )}
      <div
        className="studio-terminal-log"
        ref={logRef}
        role="log"
        aria-label="Terminal output"
        tabIndex={0}
      >
        {lines.length === 0 ? (
          <p className="studio-terminal-empty">
            A real Node.js runtime (WebContainer) — nothing is simulated. Boot it, install
            dependencies, and start the dev server; output and errors stream here.
          </p>
        ) : (
          lines.map((line, index) => (
            <span key={index} className="studio-terminal-line">
              {line}
            </span>
          ))
        )}
      </div>
      <form className="studio-terminal-input-row" onSubmit={submitCommand}>
        <span aria-hidden="true">$</span>
        <label className="sr-only" htmlFor="studio-terminal-command">
          Terminal command
        </label>
        <input
          id="studio-terminal-command"
          value={command}
          onChange={(event) => setCommand(event.target.value)}
          placeholder={
            shellReady
              ? 'npm install lucide, ls, cat package.json…'
              : 'Type a command to boot the shell and run it (e.g. npm install)'
          }
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
        />
        <button type="submit" className="studio-button studio-button-primary studio-button-small">
          Run
        </button>
      </form>
    </section>
  );
}
