'use client';

import { useMemo, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Button } from '@/components/ui';
import { MemoizedMarkdown } from '@/components/chat/MemoizedMarkdown';
import {
  decodeShareToken,
  parseShareTokenFromHash,
  type ShareMessage,
  type SharePayload,
} from '@/lib/share-link';
import { exportSessionToMarkdown } from '@/lib/session-export';

type ShareState =
  | { status: 'loading' }
  | { status: 'missing' }
  | { status: 'invalid' }
  | { status: 'ready'; payload: SharePayload };

function subscribeToHash(onChange: () => void) {
  window.addEventListener('hashchange', onChange);
  return () => window.removeEventListener('hashchange', onChange);
}

/** Render one shared message block. */
function SharedMessage({ message }: { message: ShareMessage }) {
  return (
    <article className="kv-share-turn">
      <p className="kv-share-role">{message.role === 'user' ? 'You' : 'Kavora'}</p>
      <div className="kv-share-body kv-markdown">
        <MemoizedMarkdown content={message.content} />
      </div>
    </article>
  );
}

/**
 * Read-only viewer for `/share#t=<token>` links.
 *
 * The transcript rides in the URL fragment, so this component decodes it on
 * the client and nothing about the conversation is sent to the server.
 */
export function ShareTranscript() {
  // The transcript lives in the URL fragment, so it is read from the
  // external hash (never from React state set inside an effect). The server
  // snapshot is null and renders the empty shell for crawlers.
  const hash = useSyncExternalStore(subscribeToHash, () => window.location.hash, () => null);
  const state = useMemo<ShareState>(() => {
    if (hash === null) return { status: 'loading' };
    const token = parseShareTokenFromHash(hash);
    if (!token) return { status: 'missing' };
    const decoded = decodeShareToken(token);
    return decoded.ok ? { status: 'ready', payload: decoded.payload } : { status: 'invalid' };
  }, [hash]);

  if (state.status === 'loading') return null;

  if (state.status === 'ready') {
    const { payload } = state;
    return (
      <div className="kv-share">
        <header className="kv-share-head">
          <Link href="/" className="kv-share-brand">
            Kavora
          </Link>
          <p className="kv-share-meta">
            Shared conversation · {payload.messages.length}{' '}
            {payload.messages.length === 1 ? 'message' : 'messages'}
          </p>
          <h1>{payload.title}</h1>
        </header>
        <section className="kv-share-thread" aria-label="Shared conversation">
          {payload.messages.map((message, index) => (
            <SharedMessage key={index} message={message} />
          ))}
        </section>
        <footer className="kv-share-foot">
          <Button
            className="action"
            onClick={() => {
              void navigator.clipboard
                .writeText(
                  exportSessionToMarkdown({
                    title: payload.title,
                    messages: payload.messages.map((message, index) => ({
                      id: `shared-${index}`,
                      role: message.role,
                      content: message.content,
                    })),
                  }),
                )
                .then(() => toast.success('Markdown copied'));
            }}
          >
            Copy as Markdown
          </Button>
          <Link href="/" className="kv-share-cta">
            Start your own conversation
          </Link>
        </footer>
      </div>
    );
  }

  return (
    <div className="kv-share">
      <header className="kv-share-head">
        <Link href="/" className="kv-share-brand">
          Kavora
        </Link>
        <h1>
          {state.status === 'missing'
            ? 'This link does not contain a conversation'
            : 'This share link could not be read'}
        </h1>
        <p className="kv-share-meta">
          {state.status === 'missing'
            ? 'Share links carry a read-only copy of one conversation inside the URL. Ask the sender for the complete link.'
            : 'The link may have been cut short by a messaging app. Ask for the complete link, or export the conversation as Markdown instead.'}
        </p>
      </header>
      <footer className="kv-share-foot">
        <Link href="/" className="kv-share-cta">
          Start your own conversation
        </Link>
      </footer>
    </div>
  );
}