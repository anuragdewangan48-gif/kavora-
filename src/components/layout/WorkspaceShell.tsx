'use client';
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ComponentType } from 'react';
import { useRouter } from 'next/navigation';
import { useThemePreference } from '@/features/settings/use-theme-preference';
import { toast } from 'sonner';
import { Button, Dialog, Input } from '@/components/ui';
import { useWorkspaceContext, WorkspaceProvider, WorkspaceProviderBoundary } from './WorkspaceProvider';
import { isTabletViewport } from '@/lib/utils';
import { useSpeculativeInput } from '@/hooks/useSpeculativeInput';
import { copyShareLink, downloadThreadMarkdown } from '@/lib/share-actions';
import { ComposerDock } from '@/components/chat/ComposerDock';
import { WelcomeGreeting } from '@/components/chat/WelcomeGreeting';
import { WebsiteStudioLauncher } from '@/features/website-studio/components/WebsiteStudioLauncher';
import { WebsiteStudioLogo } from '@/features/website-studio/components/WebsiteStudioLogo';
// The sculpture's frame must ship in the shell stylesheet, not inside the lazy
// chunk: a stylesheet imported only by a `lazy()` module is never emitted into
// the dev graph (the host renders unstyled: a 300x150 canvas in normal flow,
// no mask, no atmosphere). Importing it here keeps dev and production identical.
import '@/styles/welcome-sculpture.css';
import { MessageList } from '@/components/chat/MessageList';
import type { Message, Thread } from '@/types/workspace';
import type { ProcessedAttachment } from '@/features/attachments/contracts';
import { Sidebar } from './Sidebar';
import { TopBar } from './TopBar';
import { OfflineBanner } from './OfflineBanner';
import { isModelSelectionAvailable } from '@/lib/models';

const CommandPalette = lazy(() =>
  import('./CommandPalette').then((module) => ({ default: module.CommandPalette })),
);

// Request this optional GPU module only when the empty branch mounts.
const WelcomeSculpture = lazy<ComponentType>(() =>
  import('@/components/chat/WelcomeSculpture')
    .then((module) => ({ default: module.WelcomeSculpture }))
    .catch(() => ({ default: () => null })),
);

const EMPTY_MESSAGES: Message[] = [];
// WelcomeGreeting renders the accessible product copy: What are you working on?

export function WorkspaceShell() {
  return (
    <WorkspaceProviderBoundary>
      <WorkspaceMode />
    </WorkspaceProviderBoundary>
  );
}

function WorkspaceMode() {
  const [privateMode, setPrivateMode] = useState(false);
  const normalDraft = useRef('');
  const [savedNormalDraft, setSavedNormalDraft] = useState('');
  const rememberDraft = useCallback((draft: string) => { normalDraft.current = draft; }, []);
  const togglePrivate = useCallback(() => {
    setSavedNormalDraft(normalDraft.current);
    setPrivateMode((value) => !value);
  }, []);
  useEffect(() => {
    const leavePrivate = () => setPrivateMode(false);
    window.addEventListener('pagehide', leavePrivate);
    return () => window.removeEventListener('pagehide', leavePrivate);
  }, []);
  return privateMode ? (
    <WorkspaceProvider key="private" temporary sync={false}>
      <WorkspaceShellContent privateMode onTogglePrivate={togglePrivate} />
    </WorkspaceProvider>
  ) : (
    <WorkspaceShellContent key="normal" privateMode={false} onTogglePrivate={togglePrivate}
      initialDraft={savedNormalDraft} onDraftChange={rememberDraft} />
  );
}

function WorkspaceShellContent({ privateMode, onTogglePrivate, initialDraft = '', onDraftChange }: {
  privateMode: boolean;
  onTogglePrivate: () => void;
  initialDraft?: string;
  onDraftChange?: (draft: string) => void;
}) {
  const { data: preferences, setThemePreference } = useThemePreference();
  const engine = useWorkspaceContext();
  const {
    state,
    setState,
    ready,
    historyReady,
    streaming,
    pendingTool,
    send,
    stop,
    steerResearch,
    revise,
    branch,
    newThread: createThread,
    reset: resetWorkspace,
    storageError,
  } = engine;
  const { threads, activeId, modelId, settings } = state;
  const messages: Message[] = state.conversations[activeId ?? ''] ?? EMPTY_MESSAGES;

  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    const touchPrimary = window.matchMedia?.('(pointer: coarse)').matches ?? false;
    if (isTabletViewport() || touchPrimary) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setCollapsed(true);
    }
  }, []);
  const [drawer, setDrawer] = useState(false);
  const [palette, setPalette] = useState(false);
  const [editing, setEditing] = useState<Thread | null>(null);
  const [title, setTitle] = useState('');
  const [extended, setExtended] = useState(settings.defaultExtendedThinking);
  const [webSearch, setWebSearch] = useState(false);
  const [deepResearch, setDeepResearch] = useState(false);
  const [trackedDefault, setTrackedDefault] = useState(settings.defaultExtendedThinking);
  const [hasEverSent, setHasEverSent] = useState(() => messages.length > 0);

  useEffect(() => {
    if (messages.length > 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setHasEverSent(true);
    }
  }, [messages.length]);

  const speculation = useSpeculativeInput({
    enabled: !privateMode && !deepResearch && isModelSelectionAvailable(modelId),
    getContext: () => ({
      modelId,
      extendedThinking: extended,
      webSearch,
      deepResearch,
      responseStyle: preferences.chat.responseStyle,
      threadId: activeId,
    }),
  });
  const speculationRef = useRef(speculation);
  useEffect(() => {
    speculationRef.current = speculation;
  });
  const handleDraftChange = useCallback((draft: string) => {
    onDraftChange?.(draft);
    speculationRef.current.updateDraft(draft);
  }, [onDraftChange]);
  const sendWithSpeculation = useCallback(
    (
      content: string,
      sendExtended: boolean,
      sendWebSearch: boolean,
      sendDeepResearch = false,
      attachments: ProcessedAttachment[] = [],
    ) => {
      // A turn with files is never speculated: the leading chunk would be
      // generated without the image or document the user is asking about.
      const hit =
        privateMode || sendDeepResearch || attachments.length ? null : speculationRef.current.consume(content);
      const sent = send(
        content,
        sendExtended,
        sendWebSearch,
        hit ?? undefined,
        sendDeepResearch,
        attachments,
      );
      if (sent) setHasEverSent(true);
      return sent;
    },
    [send, privateMode],
  );

  const extendedRef = useRef(extended);

  useEffect(() => {
    extendedRef.current = extended;
  });

  if (settings.defaultExtendedThinking !== trackedDefault) {
    setTrackedDefault(settings.defaultExtendedThinking);
    setExtended(settings.defaultExtendedThinking);
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setExtended(preferences.chat.defaultExtendedThinking);
    setWebSearch(!privateMode && preferences.chat.webSearchDefault);
    if (privateMode || !preferences.chat.deepResearchDefault) setDeepResearch(false);
    else setDeepResearch(true);
  }, [
    preferences.chat.defaultExtendedThinking,
    preferences.chat.webSearchDefault,
    preferences.chat.deepResearchDefault,
    privateMode,
  ]);

  const toggle = useCallback(() => {
    const touchPrimary = window.matchMedia?.('(pointer: coarse)').matches ?? false;
    if (window.innerWidth < 768 || touchPrimary) setDrawer((v) => !v);
    else setCollapsed((v) => !v);
  }, []);

  const handleWebSearchChange = useCallback((value: boolean) => {
    setWebSearch(value);
    if (value) setDeepResearch(false);
  }, []);
  const handleDeepResearchChange = useCallback((value: boolean) => {
    setDeepResearch(value);
    if (value) setWebSearch(false);
  }, []);

  const newThread = useCallback(() => {
    createThread();
    setDrawer(false);
  }, [createThread]);

  let router: ReturnType<typeof useRouter> | null = null;
  try {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    router = useRouter();
  } catch {
    router = null;
  }
  const openSettings = useCallback(() => {
    if (router) router.push('/settings');
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    else window.location.assign('/settings');
  }, [router]);

  const select = useCallback(
    (id: string) => {
      setState((s) => ({
        ...s,
        activeId: id,
        modelId: s.threads.find((t) => t.id === id)?.modelId ?? 'kavora',
      }));
      setDrawer(false);
    },
    [setState],
  );

  const navigateThread = useCallback(
    (delta: number) => {
      if (!threads.length) return;
      const index = threads.findIndex((t) => t.id === activeId);
      const nextIndex =
        index === -1
          ? delta > 0
            ? 0
            : threads.length - 1
          : (index + delta + threads.length) % threads.length;
      select(threads[nextIndex].id);
    },
    [threads, activeId, select],
  );

  const handleShareThread = useCallback(
    async (thread: Thread) => {
      const result = await copyShareLink(thread, state.conversations[thread.id] ?? EMPTY_MESSAGES);
      if (result.status === 'copied') toast.success('Share link copied');
      else if (result.status === 'too-large') {
        toast.error(
          'This conversation is too large for a share link. Export it as Markdown instead.',
        );
      } else {
        toast.error('Could not copy the share link');
      }
    },
    [state.conversations],
  );

  const handleExportThread = useCallback(
    (thread: Thread) => {
      downloadThreadMarkdown(thread, state.conversations[thread.id] ?? EMPTY_MESSAGES);
      toast.success('Markdown file downloaded');
    },
    [state.conversations],
  );

  const openSearchPalette = useCallback(() => {
    setDrawer(false);
    setPalette(true);
  }, []);
  const pinThread = useCallback(
    (id: string) =>
      setState((s) => ({
        ...s,
        threads: s.threads.map((t) =>
          t.id === id ? { ...t, group: t.group === 'Pinned' ? 'Today' : 'Pinned' } : t,
        ),
      })),
    [setState],
  );
  const renameThread = useCallback((thread: Thread) => {
    setEditing(thread);
    setTitle(thread.title);
  }, []);
  const removeThread = useCallback(
    (id: string) => {
      stop();
      setState((s) => {
        const conversations = { ...s.conversations };
        delete conversations[id];
        return {
          ...s,
          threads: s.threads.filter((t) => t.id !== id),
          conversations,
          activeId: s.activeId === id ? null : s.activeId,
        };
      });
      toast.success('Thread deleted');
    },
    [setState, stop],
  );
  const resetThreads = useCallback(() => {
    resetWorkspace();
    toast.success('Conversation history cleared');
  }, [resetWorkspace]);

  const selectModel = useCallback(
    (id: string) => {
      setState((s) => ({
        ...s,
        modelId: id,
        threads: s.threads.map((t) => (t.id === s.activeId ? { ...t, modelId: id } : t)),
      }));
    },
    [setState],
  );

  const handleRevise = useCallback(
    (id: string, text?: string) => revise(id, text, extendedRef.current),
    [revise],
  );

  const handleBranch = useCallback(
    (id: string) => {
      branch(id);
    },
    [branch],
  );

  const renderSidebar = (isCollapsed: boolean) => (
    <Sidebar
      threads={threads}
      activeId={activeId}
      loading={!ready || !historyReady}
      collapsed={isCollapsed}
      toggle={toggle}
      newThread={newThread}
      search={openSearchPalette}
      select={select}
      pin={pinThread}
      rename={renameThread}
      remove={removeThread}
      share={privateMode ? undefined : handleShareThread}
      exportThread={privateMode ? undefined : handleExportThread}
      reset={resetThreads}
      setTheme={setThemePreference}
      openSettings={openSettings}
    />
  );

  const composer = (
    <ComposerDock
      privateMode={privateMode}
      streaming={streaming}
      onSend={sendWithSpeculation}
      initialDraft={initialDraft}
      onDraftChange={handleDraftChange}
      onStop={stop}
      extended={extended}
      onExtendedChange={setExtended}
      webSearch={webSearch}
      onWebSearchChange={handleWebSearchChange}
      deepResearch={deepResearch}
      onDeepResearchChange={handleDeepResearchChange}
      modelId={modelId}
      onSelectModel={selectModel}
      showPromptSuggestions={!privateMode && messages.length === 0}
    />
  );

  const activeThread = threads.find((t) => t.id === activeId);
  const activeThreadTitle =
    activeThread &&
    (messages.length > 0 || activeThread.title.trim().toLowerCase() !== 'new thread')
      ? activeThread.title
      : undefined;

  return (
    // Fixed app shell: one viewport-height (100dvh) flex column that never
    // scrolls as a document. The message list owns the single scroll region
    // (`flex-1 overflow-y-auto`), the composer is docked under it without
    // shrinking, and `overscroll-none` stops iOS rubber-banding the page —
    // which is what dragged the composer off-screen on mobile.
    <div className="workspace kv-shell flex h-[100dvh] min-h-0 w-full overflow-hidden overscroll-none">
      <aside
        className={`desktop-sidebar hidden shrink-0 overflow-hidden transition-[width] md:flex ${
          collapsed
            ? 'collapsed md:w-[var(--sidebar-rail-width)]! md:translate-x-0! md:opacity-100! md:visible! md:pointer-events-auto!'
            : 'md:w-[var(--sidebar-width)]!'
        }`}
      >
        {renderSidebar(collapsed)}
      </aside>
      {drawer && (
        <div
          aria-hidden="true"
          data-testid="mobile-drawer-backdrop"
          className="fixed inset-0 z-40 bg-[var(--overlay)] md:hidden"
          onClick={() => setDrawer(false)}
        />
      )}
      <Dialog
        drawer
        open={drawer}
        onOpenChange={setDrawer}
        title="Workspace navigation"
        contentClassName="backdrop:bg-[var(--overlay)] bg-[var(--surface)] border-r border-[var(--hairline)] max-w-80"
      >
        {renderSidebar(false)}
      </Dialog>
      {/* The stage is the flex column the shell scrolls inside: `min-h-0` lets
          the chat surface shrink to the space the banner and top bar leave, so
          nothing here can grow the document. */}
      <div className="stage flex flex-1 flex-col min-w-0 min-h-0">
        <OfflineBanner />
        <TopBar
          collapsed={collapsed}
          toggle={toggle}
          modelId={modelId}
          selectModel={selectModel}
          threadTitle={activeThreadTitle}
          messages={messages}
          showModelPicker={false}
          privateMode={privateMode}
          onTogglePrivate={onTogglePrivate}
        />
        {privateMode && (
          <p role="status" className="px-4 py-2 text-center text-sm text-[var(--text-muted)]">
            Private chat · Not saved to history or synced. Cleared when you leave private mode or reload.
            Text only; no saved memories or plugins. Messages are still processed by AI providers.
          </p>
        )}
        <main
          className={`chat-main relative flex flex-1 flex-col min-h-0 overflow-hidden overscroll-none ${messages.length ? 'has-messages' : 'is-empty'}`}
        >
          {/* Exactly one h1 on the landing page, owned by the brand; the
              active thread stays a heading one level below so screen-reader
              heading navigation still reaches it. */}
          <h1 className="sr-only">Kavora AI</h1>
          <h2 className="sr-only">{activeThread?.title ?? 'Start a new thread'}</h2>
          {storageError && (
            <p className="storage-notice kv-storage-notice" role="status">
              Local storage is unavailable or unreadable. Keep this tab open to retain your changes.
            </p>
          )}
          <div
            className={`flex w-full flex-1 flex-col min-w-0 min-h-0 overflow-hidden ${messages.length ? 'kv-chat-column' : 'welcome kv-welcome items-center'}`}
          >
            {messages.length > 0 ? (
              <MessageList
                key={activeId}
                messages={messages}
                busy={streaming}
                pendingTool={pendingTool}
                onRevise={handleRevise}
                onBranch={handleBranch}
                onSteerResearch={steerResearch}
              />
            ) : (
              <div className="welcome-inner kv-welcome-inner kv-welcome-art website-studio-welcome flex w-full flex-1 flex-col items-center justify-center">
                <Suspense fallback={null}>
                  <WelcomeSculpture />
                </Suspense>
                <WelcomeGreeting animate={!hasEverSent} />
                <WebsiteStudioLogo className="website-studio-welcome-logo" />
                {!privateMode && <WebsiteStudioLauncher />}
              </div>
            )}
            {/* Keep the dock mounted in the same position when a conversation starts. */}
            <div className="dock-anchor kv-dock mt-auto w-full shrink-0 bg-[var(--bg)]">
              {composer}
            </div>
            
          </div>
        </main>
      </div>
      {palette && (
        <Suspense fallback={null}>
          <CommandPalette
            open
            close={() => setPalette(false)}
            threads={threads}
            select={select}
            newThread={newThread}
            toggle={toggle}
            setTheme={setThemePreference}
            openSettings={openSettings}
            exportActive={!privateMode && activeThread ? () => handleExportThread(activeThread) : undefined}
            shareActive={!privateMode && activeThread ? () => void handleShareThread(activeThread) : undefined}
            nextThread={() => navigateThread(1)}
            previousThread={() => navigateThread(-1)}
          />
        </Suspense>
      )}
      <Dialog
        open={!!editing}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
        title="Rename thread"
        contentClassName="rounded-2xl border border-[var(--hairline)] bg-[var(--elevated)] text-[var(--text)] shadow-[var(--shadow-lg)]"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!title.trim()) return;
            setState((s) => ({
              ...s,
              threads: s.threads.map((t) =>
                t.id === editing?.id
                  ? { ...t, title: title.trim(), updatedAt: new Date().toISOString() }
                  : t,
              ),
            }));
            setEditing(null);
          }}
        >
          <label htmlFor="thread-title">Thread title</label>
          <Input
            id="thread-title"
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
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
