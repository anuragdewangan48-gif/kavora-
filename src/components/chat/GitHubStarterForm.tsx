import Link from 'next/link';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Button, Input } from '@/components/ui';
import { loadPluginConnections, PluginApiError } from '@/features/plugins/ui/api';

type GitHubStatus =
  | 'loading'
  | 'connected'
  | 'disconnected'
  | 'reconnect'
  | 'sign-in'
  | 'forbidden'
  | 'unavailable'
  | 'failed';

async function checkGitHub(signal: AbortSignal): Promise<GitHubStatus> {
  try {
    const snapshot = await loadPluginConnections(
      AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    );
    if (snapshot.ok !== true || !Array.isArray(snapshot.connections)) return 'failed';
    if (!snapshot.readiness.serverProvidersEnabled || !snapshot.readiness.encryptionConfigured) {
      return 'unavailable';
    }
    const connection = snapshot.connections.find(({ provider }) => provider === 'github');
    if (connection?.status === 'connected' && !connection.requiresReauth) return 'connected';
    if (connection && connection.status !== 'disconnected') return 'reconnect';
    const provider = snapshot.providers.find(({ id }) => id === 'github');
    return provider?.configured === false || provider?.connectionMode === 'unavailable'
      ? 'unavailable'
      : 'disconnected';
  } catch (error) {
    if (error instanceof PluginApiError) {
      if (error.status === 401 || error.code === 'UNAUTHENTICATED') return 'sign-in';
      if (error.status === 403) return 'forbidden';
    }
    return 'failed';
  }
}

function hasRepository(value: string): boolean {
  const match = /^[a-z0-9_-]{1,100}\/([a-z0-9_.-]{1,100})$/i.exec(value);
  return !!match && match[1] !== '.' && match[1] !== '..';
}

function improvementPrompt(repository: string): string {
  return (
    `Suggest improvements for the GitHub repository ${repository}. ` +
    'Use only read-only GitHub tools for this exact repository. Review the repository metadata and relevant existing GitHub issues. ' +
    'Prioritize up to three actionable recommendations about documentation, tests, or maintainability and cite what supports each. ' +
    'If access or evidence is limited, say what you could not verify rather than guessing or reviewing a different repository.'
  );
}

export function GitHubStarterForm({
  disabled,
  onSend,
}: {
  disabled: boolean;
  onSend: (prompt: string) => boolean;
}) {
  const [status, setStatus] = useState<GitHubStatus>('loading');
  const [attempt, setAttempt] = useState(0);
  const [value, setValue] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [sendFailed, setSendFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const fieldId = useId();
  const repository = value.trim();
  const valid = hasRepository(repository);

  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    void checkGitHub(controller.signal).then((next) => {
      if (controller.signal.aborted) return;
      request.current = null;
      setStatus(next);
    });
    return () => request.current?.abort();
  }, [attempt]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || request.current || status !== 'connected' || !valid) return;
    const controller = new AbortController();
    request.current = controller;
    setSendFailed(false);
    setSubmitting(true);
    // The connection may have changed while the person was entering a repo.
    // The normal chat runtime still verifies the user and authorizes every read.
    const next = await checkGitHub(controller.signal);
    if (controller.signal.aborted) return;
    request.current = null;
    setSubmitting(false);
    setStatus(next);
    if (next === 'connected' && !onSend(improvementPrompt(repository))) {
      setSendFailed(true);
    }
  }

  if (status === 'connected') {
    return (
      <form className="kv-github-starter" onSubmit={(event) => void submit(event)}>
        <label htmlFor={fieldId}>GitHub repository</label>
        <Input
          className="input"
          id={fieldId}
          aria-describedby={`${fieldId}-hint`}
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          maxLength={201}
          placeholder="owner/repo"
          value={value}
          readOnly={submitting}
          onChange={(event) => setValue(event.target.value)}
        />
        <p id={`${fieldId}-hint`} className="kv-github-starter-hint">
          Enter owner/repo to choose the exact repository. Nothing on GitHub will change.
        </p>
        <Button
          type="submit"
          className="action primary kv-dialog-primary"
          disabled={disabled || submitting || !valid}
        >
          Get suggestions
        </Button>
        {submitting && <p role="status">Checking GitHub connection…</p>}
        {sendFailed && <p role="status">I couldn’t send the prompt. Try again.</p>}
      </form>
    );
  }

  return (
    <div className="kv-github-starter">
      {status === 'loading' && <p role="status">Checking GitHub connection…</p>}
      {status === 'failed' && (
        <>
          <p role="status">I couldn’t check your GitHub connection.</p>
          <Button
            className="action"
            onClick={() => {
              setStatus('loading');
              setAttempt((current) => current + 1);
            }}
          >
            Try again
          </Button>
        </>
      )}
      {status === 'sign-in' && (
        <>
          <p role="status">Sign in to Kavora to use the GitHub plugin.</p>
          <Link href="/sign-in?next=%2Fplugins">Sign in</Link>
        </>
      )}
      {status === 'forbidden' && <p role="status">This account cannot access GitHub plugins.</p>}
      {status === 'unavailable' && (
        <p role="status">GitHub plugins are unavailable in this workspace.</p>
      )}
      {(status === 'disconnected' || status === 'reconnect') && (
        <>
          <p role="status">
            {status === 'disconnected'
              ? 'Connect GitHub in Plugins to get repository suggestions.'
              : 'Your GitHub connection needs attention before you can get suggestions.'}
          </p>
          <Link href="/plugins">
            {status === 'disconnected' ? 'Connect GitHub' : 'Manage GitHub in Plugins'}
          </Link>
        </>
      )}
    </div>
  );
}
