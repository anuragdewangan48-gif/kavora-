import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { useWorkspace } from '@/hooks/use-workspace';
import { STORAGE_KEY } from '@/lib/workspace-storage';
import type { WorkspaceSnapshot } from '@/types/workspace';

const empty = (): WorkspaceSnapshot => ({
  version: 1,
  threads: [],
  conversations: {},
  activeId: null,
  modelId: 'pro',
  settings: { systemInstructions: '', defaultExtendedThinking: true },
});
const thread = (id: string) => ({
  id,
  title: 'Project',
  group: 'Today' as const,
  modelId: 'pro',
  updatedAt: '2025-01-01T00:00:00.000Z',
});
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

type MockServerOptions = {
  mode?: 'transient' | 'conflict-committed' | 'lost-response' | 'forbidden' | 'delayed';
  seededMessages?: Array<Record<string, unknown>>;
};

function mockThreadServer(options: MockServerOptions = {}) {
  const calls: Array<{ path: string; method: string; body?: Record<string, unknown> }> = [];
  let remoteThread: (ReturnType<typeof thread> & { version: number }) | null =
    options.seededMessages ? { ...thread('remote-thread'), version: 2 } : null;
  let remoteMessages: Array<Record<string, unknown>> = (options.seededMessages ?? []).map(
    (message, index) => ({
      id: `remote-message-${index + 1}`,
      thoughts: [],
      status: 'complete',
      sequence: index + 1,
      ...message,
    }),
  );
  let patchAttempts = 0;
  let activePatches = 0;
  let maxConcurrentPatches = 0;
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? 'GET';
    const body =
      typeof init?.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    calls.push({ path, method, body });
    if (path.startsWith('/api/threads?')) {
      return reply({
        items: remoteThread ? [{ ...remoteThread }] : [],
        nextCursor: null,
      });
    }
    if (path === '/api/threads' && method === 'POST') {
      const inputs = (body?.messages as Array<Record<string, unknown>> | undefined) ?? [];
      remoteThread = {
        ...thread('remote-thread'),
        title: String(body?.title ?? 'Project'),
        group: (body?.group ?? 'Today') as 'Today',
        modelId: String(body?.modelId ?? 'pro'),
        id: 'remote-thread',
        version: 1,
      };
      remoteMessages = inputs.map((message, index) => ({
        ...message,
        id: `remote-message-${index + 1}`,
        sequence: index + 1,
      }));
      return reply({ thread: remoteThread, messages: remoteMessages }, 201);
    }
    if (path === '/api/threads/remote-thread' && method === 'GET') {
      if (!remoteThread) return reply({ error: { code: 'THREAD_NOT_FOUND' } }, 404);
      return reply({ thread: remoteThread, messages: remoteMessages });
    }
    if (path === '/api/threads/remote-thread' && method === 'PATCH') {
      patchAttempts++;
      activePatches++;
      maxConcurrentPatches = Math.max(maxConcurrentPatches, activePatches);
      try {
        if (options.mode === 'delayed') await new Promise((resolve) => setTimeout(resolve, 60));
        if (options.mode === 'forbidden') return reply({ error: { code: 'FORBIDDEN' } }, 403);
        if (options.mode === 'transient' && patchAttempts === 1) {
          return reply({ error: { code: 'PERSISTENCE_UNAVAILABLE' } }, 503);
        }
        const messages = (body?.messages as Array<Record<string, unknown>>) ?? [];
        if (options.mode === 'conflict-committed' && patchAttempts === 1) {
          remoteMessages.push(
            ...messages.map((message, index) => ({
              ...message,
              id: `remote-message-${remoteMessages.length + index + 1}`,
              sequence: remoteMessages.length + index + 1,
            })),
          );
          remoteThread!.version++;
          return reply({ error: { code: 'VERSION_CONFLICT' } }, 409);
        }
        if (options.mode === 'lost-response' && patchAttempts === 1) {
          remoteMessages.push(
            ...messages.map((message, index) => ({
              ...message,
              id: `remote-message-${remoteMessages.length + index + 1}`,
              sequence: remoteMessages.length + index + 1,
            })),
          );
          remoteThread!.version++;
          throw new TypeError('Simulated lost response');
        }
        if (Number(body?.expectedVersion) !== remoteThread?.version) {
          return reply({ error: { code: 'VERSION_CONFLICT' } }, 409);
        }
        const offset = remoteMessages.length;
        remoteMessages.push(
          ...messages.map((message, index) => ({
            ...message,
            id: `remote-message-${offset + index + 1}`,
            sequence: offset + index + 1,
          })),
        );
        remoteThread!.version++;
        return reply({ thread: remoteThread, messages: remoteMessages.slice(offset) });
      } finally {
        activePatches--;
      }
    }
    throw new Error(`Unexpected fetch ${method} ${path}`);
  });
  return {
    fetch,
    calls,
    get messages() {
      return remoteMessages;
    },
    get patchAttempts() {
      return patchAttempts;
    },
    get maxConcurrentPatches() {
      return maxConcurrentPatches;
    },
  };
}

async function mountLocalThread(server: ReturnType<typeof mockThreadServer>) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(empty()));
  vi.stubGlobal('fetch', server.fetch);
  const workspace = renderHook(() => useWorkspace({ sync: true, transport: 'local' }));
  await waitFor(() => expect(workspace.result.current.historyReady).toBe(true));
  act(() =>
    workspace.result.current.setState((state) => ({
      ...state,
      threads: [thread('local-thread')],
      conversations: { 'local-thread': [] },
      activeId: 'local-thread',
    })),
  );
  await waitFor(() => expect(server.calls.some((call) => call.method === 'POST')).toBe(true));
  return workspace;
}

const userAndAssistant = (assistantStatus: 'streaming' | 'complete') => [
  {
    id: 'user-turn',
    role: 'user' as const,
    content: 'Question for the assistant',
    status: 'complete' as const,
  },
  {
    id: 'assistant-turn',
    role: 'assistant' as const,
    content: 'A completed answer',
    status: assistantStatus,
  },
];

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('owner-scoped workspace sync', () => {
  it('hydrates remote thread details while preserving local-only threads', async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        ...empty(),
        threads: [thread('offline')],
        conversations: { offline: [{ id: 'local-message', role: 'user', content: 'Keep me' }] },
        activeId: 'offline',
      }),
    );
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.startsWith('/api/threads?'))
        return reply({
          items: [
            {
              ...thread('remote'),
              modelId: 'kavora-pro',
              version: 1,
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          nextCursor: null,
        });
      if (path.startsWith('/api/artifacts'))
        throw new Error(`Artifacts were removed; unexpected fetch ${path}`);
      if (path === '/api/threads/remote')
        return reply({
          thread: {
            ...thread('remote'),
            modelId: 'kavora-pro',
            version: 1,
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          messages: [
            {
              id: 'remote-message',
              role: 'assistant',
              content: 'Hello',
              thoughts: [],
              status: 'complete',
              sequence: 1,
            },
          ],
        });
      if (path === '/api/threads' && init?.method === 'POST')
        return reply(
          { thread: { id: 'saved-offline', version: 1 }, messages: [{ id: 'saved-message' }] },
          201,
        );
      throw new Error(`Unexpected fetch ${path}`);
    });
    vi.stubGlobal('fetch', fetcher);
    const { result } = renderHook(() => useWorkspace({ sync: true, transport: 'local' }));
    await waitFor(() => expect(result.current.state.threads.map((t) => t.id)).toContain('remote'));
    expect(result.current.state.threads.map((t) => t.id)).toContain('offline');
    expect(result.current.state.conversations.remote[0].content).toBe('Hello');
    await waitFor(() =>
      expect(
        fetcher.mock.calls.some(
          ([path, init]) => path === '/api/threads' && init?.method === 'POST',
        ),
      ).toBe(true),
    );
    expect(fetcher.mock.calls.every(([, init]) => init?.credentials === 'include')).toBe(true);
  });

  it('creates, appends, renames, and deletes threads through the database APIs', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(empty()));
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.startsWith('/api/threads?')) return reply({ items: [], nextCursor: null });
      if (path === '/api/threads' && init?.method === 'POST')
        return reply(
          {
            thread: { id: 'server-thread', version: 1 },
            messages: [],
          },
          201,
        );
      if (path === '/api/threads/server-thread' && init?.method === 'PATCH')
        return reply({
          thread: { id: 'server-thread', version: 2 },
          messages: [{ id: 'server-message' }],
        });
      if (path === '/api/threads/server-thread' && init?.method === 'DELETE')
        return reply({ deleted: true });
      throw new Error(`Unexpected fetch ${path}`);
    });
    vi.stubGlobal('fetch', fetcher);
    const { result } = renderHook(() => useWorkspace({ sync: true, transport: 'local' }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() =>
      result.current.setState((s) => ({
        ...s,
        threads: [thread('local')],
        conversations: { local: [] },
        activeId: 'local',
      })),
    );
    await waitFor(() =>
      expect(
        fetcher.mock.calls.some(
          ([path, init]) => path === '/api/threads' && init?.method === 'POST',
        ),
      ).toBe(true),
    );
    act(() =>
      result.current.setState((s) => ({
        ...s,
        conversations: {
          local: [
            {
              id: 'message',
              role: 'assistant',
              content: 'Code',
            },
          ],
        },
      })),
    );
    await waitFor(() =>
      expect(
        fetcher.mock.calls.some(
          ([path, init]) => path === '/api/threads/server-thread' && init?.method === 'PATCH',
        ),
      ).toBe(true),
    );
    act(() =>
      result.current.setState((s) => ({
        ...s,
        threads: [{ ...s.threads[0], title: 'Renamed' }],
      })),
    );
    await waitFor(() =>
      expect(
        fetcher.mock.calls.some(
          ([path, init]) =>
            path === '/api/threads/server-thread' &&
            init?.method === 'PATCH' &&
            JSON.parse(String(init.body)).title === 'Renamed',
        ),
      ).toBe(true),
    );
    act(() =>
      result.current.setState((s) => ({ ...s, threads: [], conversations: {}, activeId: null })),
    );
    await waitFor(() =>
      expect(
        fetcher.mock.calls.some(
          ([path, init]) => path === '/api/threads/server-thread' && init?.method === 'DELETE',
        ),
      ).toBe(true),
    );
  });

  it('flushes pending thread writes on pagehide and unmount in mutation order', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(empty()));
    let finishCreate!: (response: Response) => void;
    const creating = new Promise<Response>((resolve) => {
      finishCreate = resolve;
    });
    let creates = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.startsWith('/api/threads?')) return reply({ items: [], nextCursor: null });
      if (path === '/api/threads' && init?.method === 'POST') {
        creates++;
        return creates === 1
          ? creating
          : reply({ thread: { id: 'second-server', version: 1 }, messages: [] }, 201);
      }
      if (path === '/api/threads/first-server' && init?.method === 'DELETE')
        return reply({ deleted: true });
      throw new Error(`Unexpected fetch ${path}`);
    });
    vi.stubGlobal('fetch', fetcher);
    const workspace = renderHook(() => useWorkspace({ sync: true }));
    await waitFor(() => expect(workspace.result.current.ready).toBe(true));
    // Let the initial remote hydration finish without waiting for the debounce.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    act(() =>
      workspace.result.current.setState((s) => ({
        ...s,
        threads: [thread('first-local')],
        conversations: { 'first-local': [] },
        activeId: 'first-local',
      })),
    );
    act(() => window.dispatchEvent(new Event('pagehide')));
    expect(
      fetcher.mock.calls.some(
        ([path, init]) =>
          path === '/api/threads' && init?.method === 'POST' && init.keepalive === true,
      ),
    ).toBe(true);
    // The delete must wait for the pending POST to return its server-assigned ID.
    act(() =>
      workspace.result.current.setState((s) => ({
        ...s,
        threads: [],
        conversations: {},
        activeId: null,
      })),
    );
    act(() => window.dispatchEvent(new Event('pagehide')));
    expect(
      fetcher.mock.calls.some(
        ([path, init]) => path === '/api/threads/first-server' && init?.method === 'DELETE',
      ),
    ).toBe(false);
    await act(async () => {
      finishCreate(reply({ thread: { id: 'first-server', version: 1 }, messages: [] }, 201));
    });
    await waitFor(() =>
      expect(
        fetcher.mock.calls.some(
          ([path, init]) =>
            path === '/api/threads/first-server' &&
            init?.method === 'DELETE' &&
            init.keepalive === true,
        ),
      ).toBe(true),
    );

    act(() =>
      workspace.result.current.setState((s) => ({
        ...s,
        threads: [thread('second-local')],
        conversations: { 'second-local': [] },
        activeId: 'second-local',
      })),
    );
    workspace.unmount(); // no timer/visibility event: unmount itself flushes
    await waitFor(() => expect(creates).toBe(2));
    expect(
      fetcher.mock.calls
        .filter(([path, init]) => path === '/api/threads' && init?.method === 'POST')
        .at(-1)?.[1]?.keepalive,
    ).toBe(true);
  });

  it('persists the completed assistant response after the user turn without delaying local state', async () => {
    const server = mockThreadServer();
    const workspace = await mountLocalThread(server);
    const messages = userAndAssistant('complete');
    act(() =>
      workspace.result.current.setState((state) => ({
        ...state,
        conversations: { 'local-thread': messages },
      })),
    );
    // The visible response is in workspace state immediately; remote I/O is deferred.
    expect(workspace.result.current.state.conversations['local-thread']).toEqual(messages);
    expect(server.messages).toHaveLength(0);
    await waitFor(() => expect(server.messages).toHaveLength(2));
    expect(server.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(server.messages[1].content).toBe('A completed answer');
    const freshDetail = await server.fetch('/api/threads/remote-thread');
    const confirmed = (await freshDetail.json()) as { messages: Array<{ role: string }> };
    expect(confirmed.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
  });

  it('recovers a transient PATCH failure with bounded backoff', async () => {
    const server = mockThreadServer({ mode: 'transient' });
    const workspace = await mountLocalThread(server);
    act(() =>
      workspace.result.current.setState((state) => ({
        ...state,
        conversations: { 'local-thread': userAndAssistant('complete') },
      })),
    );
    await waitFor(() => expect(server.messages).toHaveLength(2), { timeout: 5000 });
    expect(server.patchAttempts).toBe(2);
  });

  it('reconciles a 409 against remote messages without appending duplicates', async () => {
    const server = mockThreadServer({ mode: 'conflict-committed' });
    const workspace = await mountLocalThread(server);
    act(() =>
      workspace.result.current.setState((state) => ({
        ...state,
        conversations: { 'local-thread': userAndAssistant('complete') },
      })),
    );
    await waitFor(() => expect(server.messages).toHaveLength(2));
    expect(server.patchAttempts).toBe(1);
    expect(server.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
  });

  it('does not duplicate a server-committed PATCH when its response is lost', async () => {
    const server = mockThreadServer({ mode: 'lost-response' });
    const workspace = await mountLocalThread(server);
    act(() =>
      workspace.result.current.setState((state) => ({
        ...state,
        conversations: { 'local-thread': userAndAssistant('complete') },
      })),
    );
    await waitFor(() => expect(server.messages).toHaveLength(2));
    expect(server.patchAttempts).toBe(1);
    expect(server.messages.filter((message) => message.role === 'assistant')).toHaveLength(1);
  });

  it('does not retry permanent authorization failures indefinitely', async () => {
    const server = mockThreadServer({ mode: 'forbidden' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const workspace = await mountLocalThread(server);
    act(() =>
      workspace.result.current.setState((state) => ({
        ...state,
        conversations: { 'local-thread': userAndAssistant('complete') },
      })),
    );
    await waitFor(() => expect(server.patchAttempts).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(server.patchAttempts).toBe(1);
    expect(warn).toHaveBeenCalledWith(
      '[Kavora persistence]',
      expect.objectContaining({
        operation: 'PATCH',
        status: 403,
        errorCode: 'FORBIDDEN',
        retryable: false,
      }),
    );
  });

  it('never persists a streaming assistant message as complete', async () => {
    const server = mockThreadServer();
    const workspace = await mountLocalThread(server);
    act(() =>
      workspace.result.current.setState((state) => ({
        ...state,
        conversations: { 'local-thread': userAndAssistant('streaming') },
      })),
    );
    act(() => window.dispatchEvent(new Event('pagehide')));
    await waitFor(() => expect(server.messages).toHaveLength(1));
    expect(server.messages[0].role).toBe('user');
    expect(server.messages.some((message) => message.role === 'assistant')).toBe(false);
    act(() =>
      workspace.result.current.setState((state) => ({
        ...state,
        conversations: { 'local-thread': userAndAssistant('complete') },
      })),
    );
    await waitFor(() => expect(server.messages).toHaveLength(2));
    expect(server.messages[1].status).toBe('complete');
  });

  it('restores a complete remote conversation after reload', async () => {
    const server = mockThreadServer({
      seededMessages: userAndAssistant('complete'),
    });
    vi.stubGlobal('fetch', server.fetch);
    const workspace = renderHook(() => useWorkspace({ sync: true, transport: 'local' }));
    await waitFor(() => expect(workspace.result.current.historyReady).toBe(true));
    await waitFor(() =>
      expect(workspace.result.current.state.conversations['remote-thread']).toHaveLength(2),
    );
    expect(
      workspace.result.current.state.conversations['remote-thread'].map((message) => message.role),
    ).toEqual(['user', 'assistant']);
  });

  it('persists a pending assistant turn after the browser comes back online', async () => {
    const server = mockThreadServer({ mode: 'transient' });
    const workspace = await mountLocalThread(server);
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    act(() =>
      workspace.result.current.setState((state) => ({
        ...state,
        conversations: { 'local-thread': userAndAssistant('complete') },
      })),
    );
    await waitFor(() => expect(server.patchAttempts).toBe(1));
    expect(server.messages).toHaveLength(0);
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    act(() => window.dispatchEvent(new Event('online')));
    await waitFor(() => expect(server.messages).toHaveLength(2));
  });

  it('serializes rapid snapshots and preserves append order while a write is in flight', async () => {
    const server = mockThreadServer({ mode: 'delayed' });
    const workspace = await mountLocalThread(server);
    act(() =>
      workspace.result.current.setState((state) => ({
        ...state,
        conversations: { 'local-thread': userAndAssistant('complete') },
      })),
    );
    act(() => window.dispatchEvent(new Event('pagehide')));
    act(() =>
      workspace.result.current.setState((state) => ({
        ...state,
        conversations: {
          'local-thread': [
            ...userAndAssistant('complete'),
            { id: 'user-turn-2', role: 'user', content: 'Second question', status: 'complete' },
            {
              id: 'assistant-turn-2',
              role: 'assistant',
              content: 'Second answer',
              status: 'complete',
            },
          ],
        },
      })),
    );
    act(() => window.dispatchEvent(new Event('pagehide')));
    await waitFor(() => expect(server.messages).toHaveLength(4));
    expect(server.maxConcurrentPatches).toBe(1);
    expect(server.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
  });

  it('keeps local data on 503 and network failure without an unhandled rejection', async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        ...empty(),
        threads: [thread('offline')],
        conversations: { offline: [] },
        activeId: 'offline',
      }),
    );
    const fetcher = vi.fn(async () => reply({ error: { code: 'PERSISTENCE_UNAVAILABLE' } }, 503));
    vi.stubGlobal('fetch', fetcher);
    const { result } = renderHook(() => useWorkspace({ sync: true }));
    await waitFor(() => expect(fetcher).toHaveBeenCalled());
    expect(result.current.state.threads[0].id).toBe('offline');
    act(() =>
      result.current.setState((s) => ({ ...s, threads: [{ ...s.threads[0], title: 'Edited' }] })),
    );
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}').threads?.[0]?.title).toBe(
        'Edited',
      ),
    );
    const previousCalls = fetcher.mock.calls.length;
    fetcher.mockRejectedValueOnce(new TypeError('Network offline'));
    act(() => window.dispatchEvent(new Event('online')));
    await waitFor(() => expect(fetcher.mock.calls.length).toBeGreaterThan(previousCalls));
    expect(result.current.state.threads[0].title).toBe('Edited');
  });
});
