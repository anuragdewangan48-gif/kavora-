'use client';
import { memo } from 'react';
import Link from 'next/link';
import {
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Plus,
  Search,
  Settings,
  SunMoon,
} from 'lucide-react';
import { Button, DropdownMenu, MenuItem, ScrollArea, Tooltip } from '@/components/ui';
import { isBrowserRuntime, isDemoThread } from '@/lib/workspace-storage';
import { THEME_OPTIONS, type ThemePreference } from '@/features/settings/settings-schema';
import type { Thread } from '@/types/workspace';

export function ThemeToggle({ setTheme }: { setTheme: (theme: ThemePreference) => void }) {
  return (
    <DropdownMenu
      trigger={
        <Button className="icon kv-icon-button" aria-label="Change theme">
          <SunMoon className="h-4 w-4 shrink-0" aria-hidden="true" />
        </Button>
      }
    >
      {THEME_OPTIONS.map((option) => (
        <MenuItem key={option.value} onSelect={() => setTheme(option.value)}>
          {option.label}
        </MenuItem>
      ))}
    </DropdownMenu>
  );
}

export const Sidebar = memo(function Sidebar({
  threads,
  activeId,
  loading = false,
  collapsed = false,
  toggle,
  newThread,
  search,
  select,
  pin,
  rename,
  remove,
  share,
  exportThread,
  setTheme,
  openSettings,
  pluginsActive = false,
}: {
  threads: Thread[];
  activeId: string | null;
  /** True until local and remote history hydration has settled. */
  loading?: boolean;
  collapsed?: boolean;
  toggle: () => void;
  newThread: () => void;
  /**
   * Opens the chat search palette.
   *
   * Omitted on surfaces that do not own the chat search palette (the Plugins
   * workspace): the "Search chats" row is then not rendered at all instead of
   * sitting there as a button that does nothing.
   */
  search?: () => void;
  select: (id: string) => void;
  pin: (id: string) => void;
  rename: (thread: Thread) => void;
  remove: (id: string) => void;
  /** Clip a read-only share link for the conversation to the clipboard. */
  share?: (thread: Thread) => void;
  /** Download the conversation as a Markdown file. */
  exportThread?: (thread: Thread) => void;
  /** No longer rendered; kept optional so existing callers stay valid. */
  reset?: () => void;
  setTheme: (theme: ThemePreference) => void;
  openSettings: () => void;
  pluginsActive?: boolean;
}) {
  // Real browsers never list seeded demo threads, and the single empty
  // placeholder a fresh session starts with stays hidden until the user has
  // more than one thread. The list is therefore 100% empty before any message.
  let visibleThreads: Thread[] = [];
  const threadsByGroup = new Map<Thread['group'], Thread[]>();
  if (!collapsed) {
    const isRealBrowser = isBrowserRuntime();
    const userThreads = isRealBrowser ? threads.filter((thread) => !isDemoThread(thread)) : threads;
    visibleThreads =
      isRealBrowser && userThreads.length <= 1
        ? userThreads.filter((thread) => thread.title.trim().toLowerCase() !== 'new thread')
        : userThreads;
    for (const thread of visibleThreads) {
      const group = threadsByGroup.get(thread.group);
      if (group) group.push(thread);
      else threadsByGroup.set(thread.group, [thread]);
    }
  }

  return (
    <nav
      className={`sidebar kv-sidebar flex h-full flex-col border-r border-[var(--hairline)] bg-[var(--surface)] text-[var(--text)] ${
        collapsed
          ? 'is-collapsed w-[var(--sidebar-rail-width)] items-center'
          : 'w-[var(--sidebar-width)]'
      }`}
      data-collapsed={collapsed ? 'true' : 'false'}
      aria-label="Threads"
    >
      <div
        className={`sidebar-header flex items-center ${
          collapsed ? 'w-full justify-center' : 'justify-between'
        }`}
      >
        <span
          className={`wordmark kv-wordmark ${collapsed ? 'sr-only' : ''}`}
          aria-label="Kavora workspace"
        >
          Kavora
        </span>
        <Tooltip label="Toggle sidebar">
          <Button
            className="icon kv-icon-button flex items-center justify-center"
            aria-label={collapsed ? 'Expand sidebar' : 'Close sidebar'}
            onClick={toggle}
          >
            {collapsed ? (
              <PanelLeftOpen className="h-4 w-4 shrink-0" aria-hidden="true" />
            ) : (
              <PanelLeftClose className="h-4 w-4 shrink-0" aria-hidden="true" />
            )}
          </Button>
        </Tooltip>
      </div>
      <Button
        className="action sidebar-new-thread flex items-center"
        aria-label="New thread"
        onClick={newThread}
      >
        <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className={collapsed ? 'sr-only' : 'truncate'}>New chat</span>
      </Button>
      <Link
        className={`action sidebar-plugin-link flex items-center ${pluginsActive ? 'active' : ''}`}
        href="/plugins"
        aria-label="Plugins"
        aria-current={pluginsActive ? 'page' : undefined}
        title={collapsed ? 'Plugins' : undefined}
      >
        <Plug className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className={collapsed ? 'sr-only' : 'truncate'}>Plugins</span>
      </Link>
      {search && (
        <Button
          className="action quiet flex items-center"
          aria-label="Search threads"
          onClick={search}
        >
          <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className={collapsed ? 'sr-only' : 'truncate'}>Search chats</span>
        </Button>
      )}
      <ScrollArea>
        {!collapsed && visibleThreads.length === 0 && (
          <p className="empty" role={loading ? 'status' : undefined}>
            {loading ? 'Loading conversations…' : 'No conversations yet'}
          </p>
        )}
        {!collapsed &&
          (['Pinned', 'Today', 'Previous 7 Days'] as const).map((group) => {
            const items = threadsByGroup.get(group);
            return items ? (
              <section key={group}>
                <h2 className="group-label kv-caption">{group}</h2>
                {items.map((t) => (
                  <div
                    className={`row flex items-center rounded-lg transition-colors ${
                      activeId === t.id
                        ? 'active bg-[var(--active)] text-[var(--text)]'
                        : 'text-[var(--text-muted)] hover:bg-[var(--hover)] hover:text-[var(--text)]'
                    }`}
                    key={t.id}
                  >
                    <Button
                      className="row-button bg-transparent! text-inherit!"
                      aria-current={activeId === t.id ? 'page' : undefined}
                      onClick={() => select(t.id)}
                    >
                      <span className="truncate">{t.title}</span>
                    </Button>
                    <DropdownMenu
                      trigger={
                        <Button
                          className="icon kv-icon-button row-menu"
                          aria-label={`Options for ${t.title}`}
                        >
                          <MoreHorizontal className="h-4 w-4 shrink-0" aria-hidden="true" />
                        </Button>
                      }
                    >
                      <MenuItem onSelect={() => pin(t.id)}>
                        {t.group === 'Pinned' ? 'Unpin' : 'Pin'}
                      </MenuItem>
                      <MenuItem onSelect={() => rename(t)}>Rename</MenuItem>
                      {exportThread && (
                        <MenuItem onSelect={() => exportThread(t)}>Export as Markdown</MenuItem>
                      )}
                      {share && <MenuItem onSelect={() => share(t)}>Copy share link</MenuItem>}
                      <MenuItem onSelect={() => remove(t.id)}>Delete</MenuItem>
                    </DropdownMenu>
                  </div>
                ))}
              </section>
            ) : null;
          })}
      </ScrollArea>
      <div className="footer">
        <div
          className={`flex items-center gap-1 ${
            collapsed ? 'flex-col justify-center' : 'justify-start'
          }`}
        >
          <ThemeToggle setTheme={setTheme} />
          <Button className="icon kv-icon-button" aria-label="Settings" onClick={openSettings}>
            <Settings className="h-4 w-4 shrink-0" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </nav>
  );
});
