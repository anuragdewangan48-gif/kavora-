'use client';

import { lazy, Suspense, useEffect, useState } from 'react';
import { Menu, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Sidebar } from '@/components/layout/Sidebar';
import {
  useWorkspaceContext,
  WorkspaceProviderBoundary,
} from '@/components/layout/WorkspaceProvider';
import { Button, Dialog, Input } from '@/components/ui';
import { PluginsMarketplace } from './PluginsMarketplace';
import { useThemePreference } from '@/features/settings/use-theme-preference';
import type { Thread } from '@/types/workspace';

const noOp = () => {};

/* The palette is owned by the chat route; lazy-load the same module so the
   plugins sidebar's "Search chats" row opens the identical experience. */
const CommandPalette = lazy(() =>
  import('../layout/CommandPalette').then((module) => ({ default: module.CommandPalette })),
);

export function PluginsWorkspace() {
  return (
    <WorkspaceProviderBoundary>
      <PluginsWorkspaceContent />
    </WorkspaceProviderBoundary>
  );
}

function PluginsWorkspaceContent() {
  const router = useRouter();
  const { setThemePreference } = useThemePreference();
  const {
    state,
    setState,
    ready,
    historyReady,
    newThread: createThread,
    stop,
  } = useWorkspaceContext();
  const [mobileNav, setMobileNav] = useState(false);
  const [palette, setPalette] = useState(false);
  const [editing, setEditing] = useState<Thread | null>(null);
  const [title, setTitle] = useState('');

  useEffect(() => {
    if (!mobileNav) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileNav(false);
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [mobileNav]);

  const select = (id: string) => {
    setState((current) => ({
      ...current,
      activeId: id,
      modelId: current.threads.find((thread) => thread.id === id)?.modelId ?? 'kavora',
    }));
    setMobileNav(false);
    router.push('/chat');
  };

  const newThread = () => {
    createThread();
    setMobileNav(false);
    router.push('/chat');
  };

  const pin = (id: string) => {
    setState((current) => ({
      ...current,
      threads: current.threads.map((thread) =>
        thread.id === id
          ? { ...thread, group: thread.group === 'Pinned' ? 'Today' : 'Pinned' }
          : thread,
      ),
    }));
  };

  const rename = (thread: Thread) => {
    setEditing(thread);
    setTitle(thread.title);
  };

  const stepThread = (delta: number) => {
    const threads = state.threads;
    if (threads.length === 0) return;
    const index = threads.findIndex((thread) => thread.id === state.activeId);
    const target = threads[(Math.max(index, 0) + delta + threads.length) % threads.length];
    if (target) select(target.id);
  };

  const remove = (id: string) => {
    stop();
    setState((current) => {
      const conversations = { ...current.conversations };
      delete conversations[id];
      return {
        ...current,
        threads: current.threads.filter((thread) => thread.id !== id),
        conversations,
        activeId: current.activeId === id ? null : current.activeId,
      };
    });
    toast.success('Thread deleted');
  };

  const sidebar = (
    <Sidebar
      threads={state.threads}
      activeId={state.activeId}
      loading={!ready || !historyReady}
      collapsed={false}
      pluginsActive
      toggle={() => setMobileNav((open) => !open)}
      newThread={newThread}
      // Same search row as /chat — it opens the shared command palette.
      search={() => setPalette(true)}
      select={select}
      pin={pin}
      rename={rename}
      remove={remove}
      setTheme={setThemePreference}
      openSettings={() => router.push('/settings')}
    />
  );

  return (
    <div className="kv-plugins-shell">
      {palette && (
        <Suspense fallback={null}>
          <CommandPalette
            open
            close={() => setPalette(false)}
            threads={state.threads}
            select={select}
            newThread={newThread}
            toggle={noOp}
            setTheme={setThemePreference}
            openSettings={() => router.push('/settings')}
            nextThread={() => stepThread(1)}
            previousThread={() => stepThread(-1)}
          />
        </Suspense>
      )}
      <aside className="kv-plugins-sidebar">{sidebar}</aside>
      {mobileNav && (
        <>
          <button
            type="button"
            className="kv-plugins-scrim"
            aria-label="Close navigation"
            onClick={() => setMobileNav(false)}
          />
          <aside className="kv-plugins-mobile-sidebar" aria-label="Workspace navigation">
            <button
              type="button"
              className="kv-plugins-mobile-close"
              aria-label="Close navigation"
              onClick={() => setMobileNav(false)}
            >
              <X aria-hidden="true" />
            </button>
            {sidebar}
          </aside>
        </>
      )}
      <div className="kv-plugins-stage">
        <header className="kv-plugins-topbar">
          <button
            type="button"
            className="kv-plugins-nav-trigger"
            aria-label="Open navigation"
            aria-expanded={mobileNav}
            onClick={() => setMobileNav(true)}
          >
            <Menu aria-hidden="true" />
          </button>
          <span>Workspace</span>
        </header>
        <main className="kv-plugins-main">
          <PluginsMarketplace />
        </main>
      </div>
      <Dialog
        open={!!editing}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
        title="Rename thread"
        contentClassName="rounded-2xl border border-[var(--hairline)] bg-[var(--elevated)] text-[var(--text)] shadow-[var(--shadow-lg)]"
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!title.trim()) return;
            setState((current) => ({
              ...current,
              threads: current.threads.map((thread) =>
                thread.id === editing?.id
                  ? { ...thread, title: title.trim(), updatedAt: new Date().toISOString() }
                  : thread,
              ),
            }));
            setEditing(null);
          }}
        >
          <label htmlFor="plugin-thread-title">Thread title</label>
          <Input
            id="plugin-thread-title"
            autoFocus
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
          <Button
            className="action primary kv-dialog-primary"
            type="submit"
            disabled={!title.trim()}
          >
            Save changes
          </Button>
        </form>
      </Dialog>
    </div>
  );
}
