// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Sidebar } from '@/components/layout/Sidebar';
import { TopBar } from '@/components/layout/TopBar';
import { WorkspaceShell } from '@/components/layout/WorkspaceShell';
import { CommandPalette } from '@/components/layout/CommandPalette';
import { MessageList } from '@/components/chat/MessageList';
import { MessageTurn } from '@/components/chat/MessageTurn';
import type { Message, Thread } from '@/types/workspace';

const noop = () => {};
const originalMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (originalMatchMedia) Object.defineProperty(window, 'matchMedia', originalMatchMedia);
  else Reflect.deleteProperty(window, 'matchMedia');
});

describe('Kavora UI Audit — Shell & conversation', () => {
  describe('Sidebar (D7 & D13)', () => {
    it('renders no Studios section while keeping aria-label="Threads" intact', () => {
      const { container } = render(
        createElement(Sidebar, {
          threads: [],
          activeId: null,
          toggle: noop,
          newThread: noop,
          search: noop,
          select: noop,
          pin: noop,
          rename: noop,
          remove: noop,
          setTheme: noop,
          openSettings: noop,
        }),
      );

      const nav = screen.getByRole('navigation', { name: 'Threads' });
      expect(nav).toBeTruthy();

      // The Studios section and every studio route link are gone.
      expect(within(nav).queryByRole('region', { name: 'Studios' })).toBeNull();
      expect(within(nav).queryByText('Studios')).toBeNull();
      expect(within(nav).getAllByRole('link')).toHaveLength(1);
      expect(within(nav).getByRole('link', { name: 'Plugins' })).toHaveAttribute(
        'href',
        '/plugins',
      );

      // Core chrome stays: header, 2 action rows, scroll area, footer.
      expect(container.querySelector('nav.sidebar > .sidebar-header')).toBeTruthy();
      expect(container.querySelector('nav.sidebar > .footer')).toBeTruthy();
      expect(within(nav).getByRole('button', { name: 'New thread' })).toBeTruthy();
      expect(within(nav).getByRole('button', { name: 'Search threads' })).toBeTruthy();

      // Footer keeps theme + settings icon buttons; the Shortcuts text button is gone.
      expect(within(nav).getByRole('button', { name: 'Change theme' })).toBeTruthy();
      expect(within(nav).getByRole('button', { name: 'Settings' })).toBeTruthy();
      expect(within(nav).queryByRole('button', { name: 'Shortcuts' })).toBeNull();
    });

    it('replaces "Demo threads reset" with "Conversation history cleared"', () => {
      const shellSource = readFileSync(
        resolve(process.cwd(), 'src/components/layout/WorkspaceShell.tsx'),
        'utf8',
      );
      const sidebarSource = readFileSync(
        resolve(process.cwd(), 'src/components/layout/Sidebar.tsx'),
        'utf8',
      );

      expect(shellSource).not.toContain('Demo threads reset');
      expect(sidebarSource).not.toContain('Demo threads reset');
      expect(shellSource).toContain('Conversation history cleared');
    });
  });

  describe('TopBar (D5)', () => {
    it('renders a clean safe-area header with sidebar toggle, thread title, and actions', () => {
      const messages: Message[] = [{ id: 'u1', role: 'user', content: 'Hello' }];

      render(
        createElement(TopBar, {
          collapsed: true,
          modelId: 'kavora',
          toggle: noop,
          selectModel: noop,
          threadTitle: 'UI Audit Review',
          messages,
        }),
      );

      const header = screen.getByRole('banner', { name: 'Workspace controls' });
      expect(header.className).toContain('kv-topbar');
      expect(header.className).toContain('pt-[env(safe-area-inset-top)]');
      expect(within(header).getByRole('button', { name: 'Open sidebar' })).toBeTruthy();
      expect(within(header).getByTestId('topbar-thread-title').textContent).toBe('UI Audit Review');
      expect(within(header).queryByRole('button', { name: 'Export thread' })).toBeNull();
    });
  });

  describe('MessageList & MessageTurn (C3, D6, D12)', () => {
    it('renders the static sans-serif empty heading "What can I help with?"', () => {
      render(
        createElement(MessageList, {
          messages: [],
          busy: false,
          onRevise: noop,
          onBranch: noop,
        }),
      );

      const headings = screen.getAllByRole('heading');
      expect(headings).toHaveLength(1);
      const heading = headings[0];
      expect(heading.textContent).toBe('What can I help with?');
      expect(heading.className).toContain('font-sans');
      expect(heading.className).toContain('text-2xl');
      expect(heading.className).toContain('leading-8');
      expect(heading.className).toContain('font-medium');
      expect(heading.className).toContain('tracking-tight');
      expect(heading.className).toContain('text-[var(--text)]');
    });

    it('keeps .jump-to-latest at z-20 outside the .conversation-scroll fade mask', () => {
      const messages: Message[] = [
        { id: 'u1', role: 'user', content: 'First message' },
        { id: 'a1', role: 'assistant', content: 'First reply', status: 'complete' },
      ];

      const { container } = render(
        createElement(MessageList, {
          messages,
          busy: false,
          onRevise: noop,
          onBranch: noop,
        }),
      );

      const scroller = container.querySelector('.conversation-scroll') as HTMLDivElement;
      expect(scroller).toBeTruthy();

      Object.defineProperty(scroller, 'scrollHeight', { value: 2000, configurable: true });
      Object.defineProperty(scroller, 'clientHeight', { value: 500, configurable: true });
      Object.defineProperty(scroller, 'scrollTop', { value: 100, configurable: true });

      fireEvent.scroll(scroller);

      const jumpButton = screen.getByRole('button', { name: 'Jump to latest' });
      expect(jumpButton.className).toContain('jump-to-latest');
      expect(jumpButton.className).toContain('z-20');
      expect(scroller.contains(jumpButton)).toBe(false);
    });

    it('renders user turn as a right-aligned bubble and assistant turn as left-aligned full-width', () => {
      const userMessage: Message = { id: 'u1', role: 'user', content: 'Audit this layout' };
      const assistantMessage: Message = {
        id: 'a1',
        role: 'assistant',
        content: 'Here is the audit.',
        status: 'complete',
      };

      const { container } = render(
        createElement(MessageList, {
          messages: [userMessage, assistantMessage],
          busy: false,
          onRevise: noop,
          onBranch: noop,
        }),
      );

      const userTurn = container.querySelector('.user-turn');
      const userBubble = container.querySelector('.user-prompt');
      expect(userTurn?.className).toContain('items-end');
      // Shrink-to-fit bubble capped against the reading column (the old
      // cyclic max-w-[80%] collapsed short prompts onto two lines).
      expect(userBubble?.className).toContain('w-fit');
      expect(userBubble?.className).toContain('max-w-[85%]');
      expect(userBubble?.className).toContain('rounded-2xl');
      expect(userBubble?.className).toContain('bg-[var(--elevated)]');
      expect(userBubble?.className).toContain('px-4');
      expect(userBubble?.className).toContain('py-2.5');
      expect(userBubble?.className).toContain('text-[var(--text)]');

      const assistantTurn = container.querySelector('.assistant-turn');
      expect(assistantTurn?.className).toContain('w-full');
      expect(assistantTurn?.className).toContain('bg-transparent');
      expect(assistantTurn?.className).toContain('border-0');
      expect(assistantTurn?.className).toContain('text-left');
      expect(assistantTurn?.querySelector('img, .avatar')).toBeNull();
    });

    it('renders at most 1 active streaming indicator during every streaming phase', () => {
      const countActiveIndicators = (container: HTMLElement) =>
        container.querySelectorAll('[data-streaming-indicator="true"]').length;

      // Phase 1: pending busy before assistant message exists
      const pending = render(
        createElement(MessageList, {
          messages: [{ id: 'u1', role: 'user', content: 'Hi' }],
          busy: true,
          onRevise: noop,
          onBranch: noop,
        }),
      );
      expect(countActiveIndicators(pending.container)).toBe(1);
      expect(pending.container.querySelectorAll('.kv-msg-thought')).toHaveLength(1);
      expect(pending.container.querySelectorAll('.is-streaming')).toHaveLength(0);
      pending.unmount();

      // Phase 2: streaming assistant message with empty content (optimistic ThinkingBlock)
      const thinking = render(
        createElement(MessageList, {
          messages: [
            { id: 'u1', role: 'user', content: 'Hi' },
            { id: 'a1', role: 'assistant', content: '', status: 'streaming' },
          ],
          busy: true,
          onRevise: noop,
          onBranch: noop,
        }),
      );
      expect(countActiveIndicators(thinking.container)).toBe(1);
      // The pending ThinkingBlock is gone; MessageTurn's optimistic reasoning
      // card carries the thinking state for the empty streaming reply.
      expect(
        thinking.container.querySelectorAll(
          '.message-turn > [data-slot="collapsible"]:not([data-tool])',
        ),
      ).toHaveLength(1);
      expect(thinking.container.querySelectorAll('.is-streaming')).toHaveLength(0);
      thinking.unmount();

      // Phase 3: streaming assistant message with tokens arriving (no thought)
      const streamingText = render(
        createElement(MessageList, {
          messages: [
            { id: 'u1', role: 'user', content: 'Hi' },
            { id: 'a1', role: 'assistant', content: 'Streaming reply...', status: 'streaming' },
          ],
          busy: true,
          onRevise: noop,
          onBranch: noop,
        }),
      );
      expect(countActiveIndicators(streamingText.container)).toBe(1);
      expect(
        streamingText.container.querySelectorAll(
          '.message-turn > [data-slot="collapsible"]:not([data-tool])',
        ),
      ).toHaveLength(0);
      expect(streamingText.container.querySelectorAll('.is-streaming')).toHaveLength(0);
      streamingText.unmount();

      // Phase 4: searching web during streaming
      const searching = render(
        createElement(MessageTurn, {
          message: {
            id: 'a2',
            role: 'assistant',
            content: '',
            status: 'streaming',
            search: { status: 'searching', sources: [] },
          },
          busy: true,
          onRevise: vi.fn(),
          onBranch: vi.fn(),
        }),
      );
      expect(countActiveIndicators(searching.container)).toBe(1);
      expect(
        searching.container.querySelectorAll(
          '.message-turn > [data-slot="collapsible"]:not([data-tool])',
        ),
      ).toHaveLength(0);
      expect(searching.container.querySelectorAll('.is-streaming')).toHaveLength(0);
    });
  });

  describe('WorkspaceShell layout', () => {
    it('uses clean flex layout with WelcomeGreeting and ComposerDock, without a decorative shader', () => {
      const source = readFileSync(
        resolve(process.cwd(), 'src/components/layout/WorkspaceShell.tsx'),
        'utf8',
      );
      expect(source).toContain('className="workspace kv-shell flex');
      expect(source).toContain('className="stage flex flex-1 flex-col min-w-0 min-h-0"');
      expect(source).toContain('WelcomeGreeting');
      expect(source).not.toContain('IntroShader');
      expect(source).toContain('ComposerDock');
    });

    it('centers the empty-state greeting above the docked composer, docks active-state composer, and wires tokenized sidebar rail + overlay backdrop', () => {
      const source = readFileSync(
        resolve(process.cwd(), 'src/components/layout/WorkspaceShell.tsx'),
        'utf8',
      );
      expect(source).toContain('md:w-[var(--sidebar-rail-width)]!');
      expect(source).toContain('md:w-[var(--sidebar-width)]!');
      expect(source).toContain('bg-[var(--overlay)]');
      expect(source).toContain('welcome kv-welcome items-center');
      expect(source).toContain('dock-anchor kv-dock mt-auto w-full shrink-0 bg-[var(--bg)]');
    });

    it('renders active and empty-state docked composers, collapses desktop sidebar to w-16 rail, and renders mobile drawer overlay backdrop', () => {
      const originalInnerWidth = window.innerWidth;
      Object.defineProperty(window, 'innerWidth', {
        value: 1280,
        writable: true,
        configurable: true,
      });
      // jsdom may omit matchMedia or retain its initial 1024px viewport;
      // evaluate width queries against the explicit viewport used by this test.
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: (query: string) => {
          const minWidth = /\(min-width:\s*(\d+)px\)/.exec(query)?.[1];
          const maxWidth = /\(max-width:\s*(\d+)px\)/.exec(query)?.[1];
          const isCoarsePointer = query.includes('(pointer: coarse)');
          const matches =
            (!minWidth || window.innerWidth >= Number(minWidth)) &&
            (!maxWidth || window.innerWidth <= Number(maxWidth)) &&
            (!isCoarsePointer || false);
          return {
            matches,
            media: query,
            onchange: null,
            addListener: noop,
            removeListener: noop,
            addEventListener: noop,
            removeEventListener: noop,
            dispatchEvent: () => false,
          };
        },
      });

      const { container } = render(createElement(WorkspaceShell));

      const main = container.querySelector('main.chat-main');
      expect(main?.className).toContain('has-messages');
      expect(main?.className).toContain('overflow-hidden');
      const dockAnchor = container.querySelector('.dock-anchor');
      expect(dockAnchor?.className).toContain('mt-auto');
      expect(dockAnchor?.className).toContain('shrink-0');

      const aside = container.querySelector('aside.desktop-sidebar') as HTMLElement;
      expect(aside.className).toContain('md:w-[var(--sidebar-width)]!');

      fireEvent.click(within(aside).getByRole('button', { name: 'New thread' }));
      expect(main?.className).toContain('is-empty');
      const welcome = container.querySelector('.welcome');
      expect(welcome).toBeTruthy();
      expect(
        within(welcome as HTMLElement).getByRole('heading', { name: 'What are you working on?' }),
      ).toBeTruthy();
      expect(
        within(welcome as HTMLElement).getByRole('heading', { name: 'What are you working on?' })
          .className,
      ).toContain('kv-greeting');
      const emptyStateDock = welcome?.querySelector('.dock-anchor');
      expect(emptyStateDock).toBeTruthy();
      expect(emptyStateDock?.querySelector('.kv-composer-root')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Close sidebar' }));
      expect(aside.className).toContain('md:w-[var(--sidebar-rail-width)]!');
      const nav = within(aside).getByRole('navigation', { name: 'Threads', hidden: true });
      expect(nav.className).toContain('w-[var(--sidebar-rail-width)]');

      fireEvent.click(screen.getByRole('button', { name: 'Open sidebar' }));
      expect(aside.className).toContain('md:w-[var(--sidebar-width)]!');

      Object.defineProperty(window, 'innerWidth', {
        value: 375,
        writable: true,
        configurable: true,
      });
      fireEvent.click(screen.getByRole('button', { name: 'Open sidebar' }));
      const backdrop = screen.getByTestId('mobile-drawer-backdrop');
      expect(backdrop.className).toContain('bg-[var(--overlay)]');

      Object.defineProperty(window, 'innerWidth', {
        value: originalInnerWidth,
        writable: true,
        configurable: true,
      });
    });
  });

  describe('Sidebar geometry & active thread monochrome styling (Audit 2.1)', () => {
    const sampleThreads: Thread[] = [
      {
        id: 'thread-active',
        title: 'Design system review',
        group: 'Today',
        updatedAt: '2026-11-29T00:00:00.000Z',
        modelId: 'kavora',
      },
      {
        id: 'thread-idle',
        title: 'API latency notes',
        group: 'Today',
        updatedAt: '2026-11-29T00:00:00.000Z',
        modelId: 'kavora',
      },
    ];

    it('uses shared width tokens when expanded and collapsed, h-4 w-4 icons, and neutral --active thread state', () => {
      const { container, rerender } = render(
        createElement(Sidebar, {
          threads: sampleThreads,
          activeId: 'thread-active',
          collapsed: false,
          toggle: noop,
          newThread: noop,
          search: noop,
          select: noop,
          pin: noop,
          rename: noop,
          remove: noop,
          setTheme: noop,
          openSettings: noop,
        }),
      );

      const nav = screen.getByRole('navigation', { name: 'Threads' });
      expect(nav.className).toContain('w-[var(--sidebar-width)]');
      expect(nav.className).toContain('border-[var(--hairline)]');

      const activeRow = container.querySelector('.row.active');
      expect(activeRow).toBeTruthy();
      expect(activeRow?.className).toContain('bg-[var(--active)]');
      expect(activeRow?.className).toContain('text-[var(--text)]');

      const icons = Array.from(nav.querySelectorAll('svg'));
      expect(icons.length).toBeGreaterThan(0);
      for (const icon of icons) {
        const cls = icon.getAttribute('class') ?? '';
        expect(cls).toContain('h-4');
        expect(cls).toContain('w-4');
      }

      rerender(
        createElement(Sidebar, {
          threads: sampleThreads,
          activeId: 'thread-active',
          collapsed: true,
          toggle: noop,
          newThread: noop,
          search: noop,
          select: noop,
          pin: noop,
          rename: noop,
          remove: noop,
          setTheme: noop,
          openSettings: noop,
        }),
      );

      expect(nav.className).toContain('w-[var(--sidebar-rail-width)]');
      expect(nav.getAttribute('data-collapsed')).toBe('true');
      expect(container.querySelector('nav.sidebar > .sidebar-header')).toBeTruthy();
      expect(container.querySelector('nav.sidebar > .footer')).toBeTruthy();
      expect(
        within(nav).getByRole('button', { name: 'Expand sidebar', hidden: true }),
      ).toBeTruthy();
      expect(within(nav).getAllByRole('link', { hidden: true })).toHaveLength(1);
      expect(within(nav).getByRole('link', { name: 'Plugins', hidden: true })).toHaveAttribute(
        'href',
        '/plugins',
      );
    });
  });

  describe('SettingsDialog & CommandPalette monochrome surface unification (Audit 2.5)', () => {
    const bannedPalettePattern =
      /\b(?:indigo|violet|purple|blue|cyan|emerald|amber|zinc|slate)-[0-9]{2,3}\b/;

    it('renders CommandPalette on the unified neutral elevated surface with search input, grouped commands and empty state', () => {
      const paletteSource = readFileSync(
        resolve(process.cwd(), 'src/components/layout/CommandPalette.tsx'),
        'utf8',
      );
      expect(paletteSource).not.toMatch(bannedPalettePattern);

      const threads: Thread[] = [
        {
          id: 't-1',
          title: 'Architecture notes',
          group: 'Today',
          updatedAt: '2026-11-29T00:00:00.000Z',
          modelId: 'kavora',
        },
      ];

      render(
        createElement(CommandPalette, {
          open: true,
          close: noop,
          threads,
          select: noop,
          newThread: noop,
          toggle: noop,
          setTheme: noop,
          openSettings: noop,
        }),
      );

      const dialog = screen.getByRole('dialog', { name: 'Search workspace' });
      expect(dialog.className).toContain('bg-[var(--elevated)]');
      expect(dialog.className).toContain('border');
      expect(dialog.className).toContain('border-[var(--hairline)]');
      expect(dialog.className).toContain('rounded-2xl');
      expect(dialog.className).toContain('text-[var(--text)]');
      expect(dialog.innerHTML).not.toMatch(bannedPalettePattern);

      const searchInput = within(dialog).getByRole('combobox', {
        name: 'Search threads and actions',
      });
      expect(searchInput).toBeTruthy();

      expect(within(dialog).getByRole('group', { name: 'Actions' })).toBeTruthy();
      expect(within(dialog).getByRole('group', { name: 'Appearance' })).toBeTruthy();
      expect(within(dialog).getByRole('group', { name: 'Threads' })).toBeTruthy();

      const shortcuts = dialog.querySelectorAll('[data-slot="command-shortcut"]');
      expect(shortcuts.length).toBe(0);
      expect(within(dialog).getByRole('option', { name: 'New thread' })).toBeTruthy();

      fireEvent.change(searchInput, { target: { value: 'zzzz-nonexistent-query' } });
      expect(within(dialog).getByRole('status').textContent).toContain(
        'No matching threads or actions',
      );
    });
  });
});
