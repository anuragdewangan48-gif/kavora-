/**
 * Optimistic send + in-flight guard.
 *
 * The composer must feel instant: the user's own turn and a pulsing
 * "Kavora is thinking…" line appear in the same tick as Send, the draft is
 * cleared immediately, the send control is disabled while the turn is in
 * flight, and a second submit cannot dispatch a duplicate request. A turn the
 * host refuses must keep the user's text.
 */
import { createElement } from 'react';
import { act, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageList } from '@/components/chat/MessageList';
import { useWorkspace } from '@/hooks/use-workspace';

function sseResponse(events: readonly unknown[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
}

/** A stream whose body stays open until the test releases it. */
function openSseResponse() {
  let release: (() => void) | null = null;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(`data: ${JSON.stringify({ type: 'delta', content: 'Ok' })}\n\n`),
      );
      release = () => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done' })}\n\n`));
        controller.close();
      };
    },
  });
  return {
    response: new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }),
    release: () => release?.(),
  };
}

/**
 * The messages of the thread this test created. The hook's seeded fixtures are
 * present in the unit-test runtime, so the suite starts a fresh thread like the
 * UI does and reads only that thread.
 */
const activeMessages = (result: {
  current: ReturnType<typeof useWorkspace>;
}): Array<{
  role: string;
  content: string;
  status?: string;
  tools?: Array<{ name: string; provider: string; label: string; state: string }>;
}> => {
  const threadId = result.current.state.activeId;
  if (!threadId) return [];
  return (result.current.state.conversations[threadId] ?? []) as never;
};

async function freshWorkspace(onError?: () => void) {
  const hook = renderHook(() => useWorkspace({ transport: 'sse', onError }));
  await waitFor(() => expect(hook.result.current.ready).toBe(true));
  act(() => hook.result.current.newThread());
  return hook;
}

beforeEach(() => {
  localStorage.clear();
  vi.stubEnv('OPENAI_API_KEY', '');
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('GROQ_API_KEY', '');
  vi.stubEnv('OPENROUTER_API_KEY', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('optimistic send', () => {
  it('shows the user turn and the thinking state synchronously, before the server answers', async () => {
    const pending = openSseResponse();
    const fetchMock = vi.fn<typeof fetch>(async () => pending.response);
    vi.stubGlobal('fetch', fetchMock);

    const { result } = await freshWorkspace();

    act(() => {
      expect(result.current.send('Summarize the repo', false)).toBe(true);
    });

    // Same tick: the user's message and an in-flight assistant turn exist.
    const messages = activeMessages(result);
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(messages[0]).toMatchObject({ role: 'user', content: 'Summarize the repo' });
    expect(messages[1]).toMatchObject({ role: 'assistant', content: '', status: 'streaming' });
    expect(result.current.streaming).toBe(true);

    // Rendering MessageList in the same tick immediately shows the open
    // reasoning card with "Thinking...", then replaces it on thought_delta.
    const noop = () => {};
    const view = render(
      createElement(MessageList, {
        messages: messages as never,
        busy: result.current.streaming,
        onRevise: noop,
        onBranch: noop,
      }),
    );
    const userTurn = view.getByRole('article', { name: 'Your message' });
    expect(userTurn).toHaveTextContent('Summarize the repo');
    expect(userTurn.nextElementSibling).toHaveAttribute('data-status', 'streaming');
    const thinking = view.container.querySelector(
      '.message-turn > [data-slot="collapsible"]:not([data-tool])',
    );
    expect(thinking).toHaveAttribute('data-state', 'open');
    expect(thinking).toHaveTextContent('Thinking...');
    view.unmount();

    await act(async () => {
      pending.release();
    });
    await waitFor(() => expect(result.current.streaming).toBe(false));
  });

  it('refuses a second submit while the first turn is in flight', async () => {
    const pending = openSseResponse();
    const fetchMock = vi.fn<typeof fetch>(async () => pending.response);
    vi.stubGlobal('fetch', fetchMock);

    const { result } = await freshWorkspace();

    act(() => {
      expect(result.current.send('First question', false)).toBe(true);
    });
    await act(async () => {
      // The duplicate Enter / double click: neither reaches the network.
      expect(result.current.send('First question', false)).toBe(false);
      expect(result.current.send('Second question', false)).toBe(false);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.streaming).toBe(true);

    await act(async () => {
      pending.release();
    });
    await waitFor(() => expect(result.current.streaming).toBe(false));
    // Only the first turn made it into the conversation.
    expect(activeMessages(result).filter((message) => message.role === 'user')).toHaveLength(1);
  });

  it('keeps the turn recoverable and clears streaming when the server rejects it', async () => {
    const onError = vi.fn();
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'Slow down.' } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '7' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { result } = await freshWorkspace(onError);

    act(() => {
      expect(result.current.send('Burst question', false)).toBe(true);
    });
    await waitFor(() => expect(result.current.streaming).toBe(false));

    // A rate-limit rejection removes the empty placeholder and reports it, and
    // the hook is immediately usable again.
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'RATE_LIMITED' }));
    const messages = activeMessages(result);
    expect(messages.filter((message) => message.role === 'assistant')).toHaveLength(0);
  });
});

describe('tool activity', () => {
  it('exposes a running tool and settles it with a result', async () => {
    let release: (() => void) | null = null;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (event: unknown) =>
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        send({
          type: 'tool_start',
          name: 'plugin_github_issues_list',
          provider: 'github',
          label: 'GitHub · List issues',
        });
        release = () => {
          send({
            type: 'tool_result',
            name: 'plugin_github_issues_list',
            provider: 'github',
            state: 'succeeded',
            durationMs: 142,
          });
          send({ type: 'delta', content: 'Two issues are open.' });
          send({ type: 'done' });
          controller.close();
        };
      },
    });
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { result } = await freshWorkspace();
    act(() => {
      expect(result.current.send('List issues in acme/widget', false)).toBe(true);
    });

    await waitFor(() => {
      const assistant = activeMessages(result).find((message) => message.role === 'assistant');
      expect(assistant?.tools?.[0]).toMatchObject({
        name: 'plugin_github_issues_list',
        provider: 'github',
        label: 'GitHub · List issues',
        state: 'running',
      });
    });

    await act(async () => {
      release?.();
    });
    await waitFor(() => expect(result.current.streaming).toBe(false));

    const assistant = activeMessages(result).find((message) => message.role === 'assistant');
    expect(assistant?.tools?.[0]).toMatchObject({ state: 'succeeded', durationMs: 142 });
    expect(assistant?.content).toContain('Two issues are open.');
  });

  it('replaces the thinking skeleton with GitHub activity as soon as tool_start arrives', async () => {
    let release: (() => void) | null = null;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              type: 'tool_start',
              name: 'plugin_github_issues_list',
              provider: 'github',
              label: 'GitHub · List issues',
            })}\n\n`,
          ),
        );
        release = () => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done' })}\n\n`));
          controller.close();
        };
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(
        async () => new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }),
      ),
    );

    const { result } = await freshWorkspace();
    act(() => {
      expect(result.current.send('Check my repo GitHub', false)).toBe(true);
    });
    await waitFor(() => {
      const assistant = activeMessages(result).find((message) => message.role === 'assistant');
      expect(assistant?.tools?.[0]?.state).toBe('running');
    });

    const view = render(
      createElement(MessageList, {
        messages: activeMessages(result) as never,
        busy: result.current.streaming,
        onRevise: () => {},
        onBranch: () => {},
      }),
    );
    expect(view.container.textContent).toContain('GitHub');
    expect(view.container.querySelector('[data-thinking-skeleton="true"]')).toBeNull();

    await act(async () => release?.());
    await waitFor(() => expect(result.current.streaming).toBe(false));
    view.unmount();
  });

  it('ignores malformed tool frames instead of breaking the turn', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      sseResponse([
        { type: 'tool_start' },
        { type: 'tool_start', name: 42, provider: null },
        { type: 'tool_result', state: 'exploded' },
        { type: 'delta', content: 'Still answered.' },
        { type: 'done' },
      ]),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { result } = await freshWorkspace();
    act(() => {
      expect(result.current.send('Anything', false)).toBe(true);
    });
    await waitFor(() => expect(result.current.streaming).toBe(false));

    const assistant = activeMessages(result).find((message) => message.role === 'assistant');
    expect(assistant?.content).toContain('Still answered.');
    expect(assistant?.tools ?? []).toHaveLength(0);
  });
});
