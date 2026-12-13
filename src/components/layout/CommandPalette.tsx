'use client';
import { useState } from 'react';
import { Search } from 'lucide-react';
import { Button, Dialog, Input } from '@/components/ui';
import { THEME_OPTIONS, type ThemePreference } from '@/features/settings/settings-schema';
import type { Thread } from '@/types/workspace';

type PaletteSection = 'Actions' | 'Appearance' | 'Threads';

type PaletteAction = {
  id: string;
  title: string;
  section: PaletteSection;
  keywords?: string;
  run: () => void;
};

export function CommandPalette({
  open,
  close,
  threads,
  select,
  newThread,
  toggle,
  setTheme,
  openSettings,
  exportActive,
  shareActive,
  nextThread,
  previousThread,
}: {
  open: boolean;
  close: () => void;
  threads: Thread[];
  select: (id: string) => void;
  newThread: () => void;
  toggle: () => void;
  setTheme: (theme: ThemePreference) => void;
  openSettings: () => void;
  /** Download the active conversation as Markdown. Omitted without one. */
  exportActive?: () => void;
  /** Clip a read-only share link for the active conversation. */
  shareActive?: () => void;
  /** Switch to the next conversation in sidebar order. */
  nextThread?: () => void;
  /** Switch to the previous conversation in sidebar order. */
  previousThread?: () => void;
}) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const normalizedQuery = query.trim().toLowerCase();
  const allActions: PaletteAction[] = [
    { id: 'new', title: 'New thread', section: 'Actions', run: newThread },
    { id: 'toggle', title: 'Toggle sidebar', section: 'Actions', run: toggle },
    { id: 'settings', title: 'Settings', section: 'Actions', run: openSettings },
    ...(nextThread
      ? [
          {
            id: 'next-thread',
            title: 'Next thread',
            section: 'Actions' as const,
            run: nextThread,
          },
        ]
      : []),
    ...(previousThread
      ? [
          {
            id: 'previous-thread',
            title: 'Previous thread',
            section: 'Actions' as const,
            run: previousThread,
          },
        ]
      : []),
    ...(exportActive
      ? [
          {
            id: 'export-thread',
            title: 'Export thread as Markdown',
            section: 'Actions' as const,
            keywords: 'download md file',
            run: exportActive,
          },
        ]
      : []),
    ...(shareActive
      ? [
          {
            id: 'share-thread',
            title: 'Copy share link',
            section: 'Actions' as const,
            keywords: 'share url public link',
            run: shareActive,
          },
        ]
      : []),
    ...THEME_OPTIONS.map((option) => ({
      id: option.value,
      title: `Switch to ${option.label} theme`,
      section: 'Appearance' as const,
      run: () => setTheme(option.value),
    })),
    ...threads.map((t) => ({
      id: t.id,
      title: t.title,
      section: 'Threads' as const,
      run: () => select(t.id),
    })),
  ];
  const actions = allActions.filter((action) => {
    if (!normalizedQuery) return true;
    return `${action.title} ${action.keywords ?? ''}`.toLowerCase().includes(normalizedQuery);
  });

  const groupedActions: Array<{
    section: PaletteSection;
    items: Array<{ action: PaletteAction; flatIndex: number }>;
  }> = [];
  actions.forEach((action, flatIndex) => {
    const last = groupedActions[groupedActions.length - 1];
    if (last && last.section === action.section) {
      last.items.push({ action, flatIndex });
    } else {
      groupedActions.push({ section: action.section, items: [{ action, flatIndex }] });
    }
  });

  const run = (action: PaletteAction) => {
    action.run();
    close();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={close}
      title="Search workspace"
      contentClassName="overflow-hidden! rounded-2xl border border-[var(--hairline)] bg-[var(--elevated)] p-0! text-[var(--text)] shadow-[var(--shadow-lg)] [&>.dialog-title]:sr-only! [&>.dialog-close]:top-3! [&>.dialog-close]:right-3! [&>.dialog-close]:text-[var(--text-muted)]!"
    >
      <div className="flex items-center gap-3 border-b border-[var(--hairline)] bg-[var(--elevated)] px-4 py-3 pr-12">
        <Search aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
        <Input
          autoFocus
          aria-label="Search threads and actions"
          placeholder="Search threads and actions..."
          value={query}
          role="combobox"
          aria-expanded={true}
          aria-controls="command-results"
          aria-activedescendant={actions[index] ? `command-${actions[index].id}` : undefined}
          className="h-auto! w-full! flex-1! rounded-none! border-0! bg-transparent! p-0! text-sm! text-[var(--text)]! shadow-none! placeholder:text-[var(--text-muted)]! focus-visible:outline-none! focus-visible:shadow-none!"
          onChange={(e) => {
            setQuery(e.target.value);
            setIndex(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setIndex((i) =>
                actions.length
                  ? (i + (e.key === 'ArrowDown' ? 1 : -1) + actions.length) % actions.length
                  : 0,
              );
            }
            if (e.key === 'Enter' && actions[index]) {
              e.preventDefault();
              run(actions[index]);
            }
          }}
        />
      </div>
      <div
        className="max-h-[var(--palette-height)] overflow-y-auto p-2"
        id="command-results"
        role="listbox"
        aria-label="Search results"
      >
        {groupedActions.map((group) => (
          <div
            key={group.section}
            role="group"
            aria-labelledby={`command-group-${group.section.toLowerCase()}`}
            className="mb-1.5 border-t border-[var(--hairline)] pt-1.5 first:border-t-0 first:pt-0 last:mb-0"
          >
            <p
              id={`command-group-${group.section.toLowerCase()}`}
              className="px-2.5 pb-1 pt-1 text-xs font-medium text-[var(--text-muted)]"
            >
              {group.section}
            </p>
            {group.items.map(({ action: a, flatIndex }) => (
              <Button
                role="option"
                aria-selected={index === flatIndex}
                aria-label={a.title}
                id={`command-${a.id}`}
                key={a.id}
                className="flex! w-full! items-center! justify-between! gap-3! rounded-lg! border-0! bg-transparent! px-2.5! py-2! text-left! text-sm! font-normal! text-[var(--text)]! transition-colors! hover:bg-[var(--hover)]! aria-selected:bg-[var(--surface)]!"
                onClick={() => run(a)}
              >
                <span className="truncate">{a.title}</span>
              </Button>
            ))}
          </div>
        ))}
        {!actions.length && (
          <p className="py-8 text-center text-sm text-[var(--text-muted)]" role="status">
            No matching threads or actions
          </p>
        )}
      </div>
    </Dialog>
  );
}
