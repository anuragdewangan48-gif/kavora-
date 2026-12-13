import { useLayoutEffect } from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageList } from '@/components/chat/MessageList';
import { useWorkspace } from '@/hooks/use-workspace';
import { createDefaultSnapshot, STORAGE_KEY } from '@/lib/workspace-storage';
import type { Message, Thread, WorkspaceSnapshot } from '@/types/workspace';

const thread = (id: string): Thread => ({
  id,
  title: `Thread ${id}`,
  group: 'Today',
  modelId: 'kavora',
  updatedAt: '2026-01-01T00:00:00.000Z',
});
const history: Message = { id: 'history', role: 'user', content: 'Earlier prompt' };
const snapshot = (messages: Message[] = [history]): WorkspaceSnapshot => ({
  ...createDefaultSnapshot(),
  threads: [thread('local')],
  conversations: { local: messages },
  activeId: 'local',
});

// This is the other tab's write: it must not count as a write from the hook.
const externalSetItem = Storage.prototype.setItem;
function dispatchStorage(value: WorkspaceSnapshot) {
  const raw = JSON.stringify(value);
  externalSetItem.call(localStorage, STORAGE_KEY, raw);
  window.dispatchEvent(
    new StorageEvent('storage', { key: STORAGE_KEY, newValue: raw, storageArea: localStorage }),
  );
  return raw;
}

function openStream() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
  const emit = (event: unknown) =>
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
  return {
    response,
    emit,
    close: () => {
      emit({ type: 'done' });
      controller.close();
    },
  };
}

function renderWorkspace() {
  const ref = { current: null as ReturnType<typeof useWorkspace> | null };
  function Harness() {
    const workspace = useWorkspace({ transport: 'sse', sync: false });
    useLayoutEffect(() => {
      ref.current = workspace;
    });
    const id = workspace.state.activeId;
    return (
      <MessageList
        messages={id ? (workspace.state.conversations[id] ?? []) : []}
        busy={workspace.streaming}
        onRevise={() => {}}
        onBranch={() => {}}
      />
    );
  }
  const view = render(<Harness />);
  return {
    ...view,
    get workspace() {
      return ref.current!;
    },
  };
}

async function readyWorkspace() {
  const view = renderWorkspace();
  await act(async () => {
    await Promise.resolve();
  });
  expect(view.workspace.ready).toBe(true);
  act(() => view.workspace.setState((s) => ({ ...s, activeId: 'local' })));
  act(() => vi.advanceTimersByTime(250));
  return view;
}

function messages(view: ReturnType<typeof renderWorkspace>) {
  return view.workspace.state.conversations.local ?? [];
}

function mockStream() {
  const stream = openStream();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => stream.response),
  );
  return stream;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  localStorage.clear();
  externalSetItem.call(localStorage, STORAGE_KEY, JSON.stringify(snapshot()));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  localStorage.clear();
});

describe('cross-tab workspace storage', () => {
  it('ignores storage events while an SSE reply is streaming and completes the visible reply', async () => {
    const stream = mockStream();
    const view = await readyWorkspace();
    act(() => {
      expect(view.workspace.send('Question', false)).toBe(true);
    });
    await act(async () => {
      stream.emit({ type: 'delta', content: 'Visible answer' });
    });
    const reply = messages(view).at(-1)!;
    expect(reply).toMatchObject({
      role: 'assistant',
      status: 'streaming',
      content: 'Visible answer',
    });
    expect(screen.getByRole('article', { name: 'Kavora response' })).toHaveTextContent(
      'Visible answer',
    );

    act(() =>
      dispatchStorage({
        ...snapshot([history, messages(view)[1], { ...reply, content: '', status: 'streaming' }]),
        settings: { systemInstructions: 'From another tab', defaultExtendedThinking: true },
      }),
    );
    expect(messages(view).at(-1)).toMatchObject({
      id: reply.id,
      status: 'streaming',
      content: 'Visible answer',
    });
    expect(view.workspace.state.settings.systemInstructions).toBe('');
    expect(
      screen.queryByText('Response stopped. Regenerate to try again.'),
    ).not.toBeInTheDocument();

    await act(async () => {
      stream.emit({ type: 'delta', content: ' stays visible.' });
    });
    await act(async () => {
      stream.close();
    });
    expect(view.workspace.streaming).toBe(false);
    expect(messages(view).at(-1)).toMatchObject({
      id: reply.id,
      status: 'complete',
      content: 'Visible answer stays visible.',
    });
    expect(screen.getByRole('article', { name: 'Kavora response' })).toHaveAttribute(
      'data-status',
      'complete',
    );
    expect(screen.getByRole('article', { name: 'Kavora response' })).toHaveTextContent(
      'Visible answer stays visible.',
    );
  });

  it('merges by message id after completion, keeping the local reply over a stale streaming copy', async () => {
    const stream = mockStream();
    const view = await readyWorkspace();
    act(() => {
      view.workspace.send('Question', false);
    });
    await act(async () => {
      stream.emit({ type: 'delta', content: 'Finished locally' });
    });
    await act(async () => {
      stream.close();
    });
    const reply = messages(view).at(-1)!;
    expect(reply.status).toBe('complete');
    act(() => vi.advanceTimersByTime(250));

    act(() =>
      dispatchStorage({
        ...snapshot([
          { ...history, content: 'Updated in another tab' },
          messages(view)[1],
          { ...reply, content: '', status: 'streaming' },
        ]),
        threads: [thread('local'), thread('remote')],
        conversations: {
          local: [
            { ...history, content: 'Updated in another tab' },
            messages(view)[1],
            { ...reply, content: '', status: 'streaming' },
          ],
          remote: [{ id: 'remote-message', role: 'user', content: 'From another tab' }],
        },
      }),
    );

    expect(messages(view).at(-1)).toMatchObject({
      id: reply.id,
      status: 'complete',
      content: 'Finished locally',
    });
    expect(messages(view)[0].content).toBe('Updated in another tab');
    expect(view.workspace.state.conversations.remote[0].content).toBe('From another tab');
    expect(screen.getByRole('article', { name: 'Kavora response' })).toHaveAttribute(
      'data-status',
      'complete',
    );
    expect(
      screen.queryByText('Response stopped. Regenerate to try again.'),
    ).not.toBeInTheDocument();
  });

  it('keeps a just-completed reply and its user turn when a stale snapshot omits them', async () => {
    const stream = mockStream();
    const view = await readyWorkspace();
    act(() => {
      view.workspace.send('Question', false);
    });
    await act(async () => {
      stream.emit({ type: 'delta', content: 'Finished locally' });
    });
    await act(async () => {
      stream.close();
    });
    const reply = messages(view).at(-1)!;
    const user = messages(view)[1];

    act(() => dispatchStorage(snapshot()));
    expect(messages(view)).toEqual([history, user, reply]);
    expect(screen.getByRole('article', { name: 'Kavora response' })).toHaveAttribute(
      'data-status',
      'complete',
    );
    act(() => vi.advanceTimersByTime(250));
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY)!) as WorkspaceSnapshot;
    expect(stored.conversations.local).toEqual([history, user, reply]);
  });

  it('does not echo a hydrated snapshot back to localStorage', async () => {
    const view = await readyWorkspace();
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    let raw = '';
    act(() => {
      raw = dispatchStorage({
        ...snapshot([
          { id: 'remote-answer', role: 'assistant', content: 'Remote answer', status: 'streaming' },
        ]),
        activeId: 'local',
      });
    });
    expect(messages(view)[0]).toMatchObject({ id: 'remote-answer', status: 'stopped' });
    act(() => vi.advanceTimersByTime(250));
    expect(writes).not.toHaveBeenCalled();
    act(() => window.dispatchEvent(new Event('pagehide')));
    expect(writes).not.toHaveBeenCalled();
    expect(localStorage.getItem(STORAGE_KEY)).toBe(raw);
    act(() => view.workspace.updateSettings({ systemInstructions: 'Later local edit' }));
    act(() => vi.advanceTimersByTime(250));
    expect(writes).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!).settings.systemInstructions).toBe(
      'Later local edit',
    );
  });

  it('does not synchronously rewrite a storage event in a browser runtime', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', '');
    const view = await readyWorkspace();
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    act(() => {
      dispatchStorage(snapshot([{ id: 'remote', role: 'user', content: 'Remote browser update' }]));
    });
    expect(messages(view)[0].content).toBe('Remote browser update');
    expect(writes).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(250));
    expect(writes).not.toHaveBeenCalled();
  });

  it('still saves a real local change batched with a storage hydration', async () => {
    const view = await readyWorkspace();
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    act(() => {
      dispatchStorage({
        ...snapshot(),
        settings: { systemInstructions: 'From another tab', defaultExtendedThinking: true },
      });
      view.workspace.updateSettings({ systemInstructions: 'Local edit' });
    });
    act(() => vi.advanceTimersByTime(250));
    expect(writes).toHaveBeenCalledTimes(1);
    expect(writes).toHaveBeenCalledWith(STORAGE_KEY, expect.any(String));
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!).settings).toEqual({
      systemInstructions: 'Local edit',
      defaultExtendedThinking: true,
    });
  });

  it('still turns interrupted streaming messages into stopped on initial reload', async () => {
    externalSetItem.call(
      localStorage,
      STORAGE_KEY,
      JSON.stringify(
        snapshot([
          { id: 'interrupted', role: 'assistant', content: 'Partial answer', status: 'streaming' },
        ]),
      ),
    );
    const view = await readyWorkspace();
    expect(messages(view)[0]).toMatchObject({
      id: 'interrupted',
      content: 'Partial answer',
      status: 'stopped',
    });
    expect(screen.getByText('Response stopped. Regenerate to try again.')).toBeInTheDocument();
  });
});
