import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette } from '@/components/layout/CommandPalette';
import { WorkspaceShell } from '@/components/layout/WorkspaceShell';
import { MEMORY_STORAGE_KEY, saveMemories, type MemoryItem } from '@/features/memory/memory-store';
import { useWorkspace } from '@/hooks/use-workspace';
import { initialThreads } from '@/lib/mock-threads';

beforeAll(() => {
  window.matchMedia = vi.fn().mockImplementation(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  window.PointerEvent = MouseEvent as typeof PointerEvent;
  window.HTMLElement.prototype.hasPointerCapture = () => false;
  window.HTMLElement.prototype.setPointerCapture = vi.fn();
  window.HTMLElement.prototype.releasePointerCapture = vi.fn();
});

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function sseResponse(events: readonly unknown[]): Response {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}

const STUDIO_LABELS = [
  'Workspace',
  'Live AI Providers',
  'Deep Research',
  'Enterprise Evals',
  'Multi-Model Arena',
  'Prompt Optimizer',
  'Memory Vault',
  'Agent Workflows',
  'Telemetry Observatory',
  'Code & Diff Artifacts',
  'Design System',
];

describe('clean sidebar and command palette without studio navigation', () => {
  it('renders only the core sidebar chrome and no studio navigation', () => {
    render(<WorkspaceShell />);

    const nav = screen.getByRole('navigation', { name: 'Threads' });
    expect(within(nav).getByRole('button', { name: /New thread/ })).toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: 'Search threads' })).toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: 'Settings' })).toBeInTheDocument();
    // The Shortcuts text button is gone; shortcuts stay reachable via the palette and Mod+/.
    expect(within(nav).queryByRole('button', { name: 'Shortcuts' })).not.toBeInTheDocument();

    // The Explore studios disclosure and its 11 route links are gone.
    expect(screen.queryByText('Explore studios')).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Studios' })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: 'Providers' })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: 'Memory' })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: 'Artifacts' })).not.toBeInTheDocument();
    expect(within(nav).getAllByRole('link')).toHaveLength(1);
    expect(within(nav).getByRole('link', { name: 'Plugins' })).toHaveAttribute('href', '/plugins');
    for (const label of STUDIO_LABELS) {
      expect(within(nav).queryByRole('link', { name: label })).not.toBeInTheDocument();
    }

    // Demo reset controls are gone from the footer as well.
    expect(screen.queryByText('More options')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Clear demo threads/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Reset demo threads/ })).not.toBeInTheDocument();
  });

  it('shows only clean chat actions in the command palette', () => {
    const close = vi.fn();
    render(
      <CommandPalette
        open
        close={close}
        threads={initialThreads}
        select={vi.fn()}
        newThread={vi.fn()}
        toggle={vi.fn()}
        setTheme={vi.fn()}
        openSettings={vi.fn()}
      />,
    );

    const results = screen.getByRole('listbox', { name: 'Search results' });
    expect(within(results).getByRole('option', { name: 'New thread' })).toBeInTheDocument();
    expect(within(results).getByRole('option', { name: 'Toggle sidebar' })).toBeInTheDocument();
    expect(within(results).getByRole('option', { name: 'Settings' })).toBeInTheDocument();
    expect(
      within(results).queryByRole('option', { name: 'Keyboard shortcuts' }),
    ).not.toBeInTheDocument();
    expect(
      within(results).getByRole('option', { name: 'Switch to Dark theme' }),
    ).toBeInTheDocument();

    // No studio jumps and no demo-thread reset anywhere in the palette.
    expect(screen.queryByRole('group', { name: 'Studios' })).not.toBeInTheDocument();
    for (const label of STUDIO_LABELS) {
      expect(
        within(results).queryByRole('option', { name: new RegExp(`Open ${label}`, 'i') }),
      ).not.toBeInTheDocument();
    }
    expect(
      within(results).queryByRole('option', { name: /Clear demo threads/i }),
    ).not.toBeInTheDocument();

    // Threads remain searchable and selectable.
    const search = screen.getByRole('combobox', { name: 'Search threads and actions' });
    fireEvent.change(search, { target: { value: 'mountains' } });
    const matches = within(results).getAllByRole('option');
    expect(matches).toHaveLength(1);
    expect(matches[0]).toHaveTextContent('Weekend in the mountains');
  });

  it('runs a palette chat action and closes the dialog', () => {
    const close = vi.fn();
    const newThread = vi.fn();
    render(
      <CommandPalette
        open
        close={close}
        threads={initialThreads}
        select={vi.fn()}
        newThread={newThread}
        toggle={vi.fn()}
        setTheme={vi.fn()}
        openSettings={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('option', { name: 'New thread' }));
    expect(newThread).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('useWorkspace Memory Vault wiring', () => {
  it('forwards pinned memories on send and regenerate', async () => {
    const memories: MemoryItem[] = [
      {
        id: 'mem-pinned-1',
        title: 'Strict Architecture Rule',
        category: 'Architecture',
        content: 'Always validate tenant boundaries before running queries.',
        pinned: true,
        tokenCount: 14,
        updatedAt: '2026-11-28T00:00:00.000Z',
      },
      {
        id: 'mem-unpinned-1',
        title: 'Draft Scratchpad',
        category: 'Domain Knowledge',
        content: 'Unpinned scratch note that should stay excluded.',
        pinned: false,
        tokenCount: 10,
        updatedAt: '2026-11-28T00:00:00.000Z',
      },
    ];
    saveMemories(memories);

    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
        void _input;
        void _init;
        return sseResponse([
          { type: 'delta', content: 'Grounded live answer.' },
          {
            type: 'meta',
            usage: {
              promptTokens: 80,
              completionTokens: 20,
              totalTokens: 100,
              latencyMs: 190,
              mode: 'live',
            },
          },
          { type: 'done' },
        ]);
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useWorkspace({ transport: 'sse' }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    act(() => {
      result.current.updateSettings({ systemInstructions: 'Lead with decisions.' });
    });
    act(() => {
      expect(result.current.send('Review our multi-tenant database layer', true)).toBe(true);
    });
    await waitFor(() => expect(result.current.streaming).toBe(false));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, firstInit] = fetchMock.mock.calls[0]!;
    const firstBody = JSON.parse(String(firstInit?.body)) as {
      systemInstructions?: string;
    };
    expect(firstBody.systemInstructions).toContain('Lead with decisions.');
    expect(firstBody.systemInstructions).toContain('Strict Architecture Rule');
    expect(firstBody.systemInstructions).toContain(
      'Always validate tenant boundaries before running queries.',
    );
    expect(firstBody.systemInstructions).not.toContain('Unpinned scratch note');

    // Regenerating the assistant reply forwards the exact same pinned memory context.
    const activeMessages =
      result.current.state.conversations[result.current.state.activeId ?? ''] ?? [];
    const lastAssistant = activeMessages[activeMessages.length - 1];
    act(() => {
      result.current.revise(lastAssistant.id);
    });
    await waitFor(() => expect(result.current.streaming).toBe(false));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, secondInit] = fetchMock.mock.calls[1]!;
    const secondBody = JSON.parse(String(secondInit?.body)) as {
      systemInstructions?: string;
    };
    expect(secondBody.systemInstructions).toContain('Strict Architecture Rule');
    expect(localStorage.getItem(MEMORY_STORAGE_KEY)).toContain('Strict Architecture Rule');
  });

  it('renders no LOCAL DEMO badges', async () => {
    render(<WorkspaceShell />);
    expect(screen.queryByText('LOCAL DEMO')).not.toBeInTheDocument();
  });
});
