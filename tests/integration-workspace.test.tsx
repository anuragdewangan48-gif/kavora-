import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceShell } from '@/components/layout/WorkspaceShell';
import { useWorkspace } from '@/hooks/use-workspace';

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

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function sseResponse(events: readonly unknown[]): Response {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}

const streamEvents = [
  { type: 'reasoning', step: 'Reading the request and the recent thread context.' },
  { type: 'delta', content: 'Here is ' },
  { type: 'delta', content: 'the typed plan.' },
  {
    type: 'meta',
    usage: {
      promptTokens: 120,
      completionTokens: 40,
      totalTokens: 160,
      latencyMs: 321,
      mode: 'synthesizer',
    },
  },
  { type: 'done' },
];

describe('workspace integration', () => {
  it('streams a live /api/chat response through the hook and updates telemetry', async () => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        expect(String(input)).toBe('/api/chat');
        expect(init?.method).toBe('POST');
        return sseResponse(streamEvents);
      },
    );
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useWorkspace({ transport: 'sse' }));

    act(() => {
      result.current.updateSettings({ systemInstructions: 'Always be concise.' });
    });
    act(() => {
      expect(result.current.send('Write a typed launch plan', true)).toBe(true);
    });
    expect(result.current.streaming).toBe(true);

    await waitFor(() => expect(result.current.streaming).toBe(false));

    const threadId = result.current.state.activeId ?? '';
    const messages = result.current.state.conversations[threadId] ?? [];
    expect(messages).toHaveLength(6); // 4 history messages + prompt + reply
    expect(messages[messages.length - 2].content).toBe('Write a typed launch plan');
    const reply = messages[messages.length - 1];
    expect(reply.role).toBe('assistant');
    expect(reply.content).toBe('Here is the typed plan.');
    expect(reply.thoughts).toContain('Reading the request and the recent thread context.');
    expect(reply.status).toBe('complete');

    // Real token usage + latency telemetry from the `meta` event.
    expect(result.current.telemetry).toMatchObject({
      promptTokens: 120,
      completionTokens: 40,
      totalTokens: 160,
      latencyMs: 321,
      mode: 'synthesizer',
    });

    // The request carries history, model, extended thinking, and instructions.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('/api/chat');
    const body = JSON.parse(String(init?.body)) as {
      messages: Array<{ role: string; content: string }>;
      modelId: string;
      extendedThinking: boolean;
    };
    expect(body.modelId).toBe('kavora');
    expect(body.extendedThinking).toBe(true);
    expect(body.messages[0]).toEqual({ role: 'system', content: 'Always be concise.' });
    expect(body.messages[body.messages.length - 1]).toEqual({
      role: 'user',
      content: 'Write a typed launch plan',
    });
    expect(body.messages.filter((message) => message.role === 'assistant')).toHaveLength(2);
  });

  it('ignores a retired Artifact stream event and keeps the ordinary answer intact', async () => {
    // Old proxies and replayed streams can still emit `{ type: 'artifact' }`.
    // It must be ignored — not thrown, not rendered, and never persisted.
    const fetchMock = vi.fn(async (): Promise<Response> =>
      sseResponse([
        { type: 'delta', content: 'Plain ' },
        {
          type: 'artifact',
          artifact: { title: 'legacy.ts', language: 'typescript', code: 'export {}' },
        },
        { type: 'delta', content: 'answer.' },
        { type: 'done' },
      ]),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useWorkspace({ transport: 'sse' }));

    act(() => {
      result.current.send('Give me a plain answer', false);
    });
    await waitFor(() => expect(result.current.streaming).toBe(false));

    const threadId = result.current.state.activeId ?? '';
    const messages = result.current.state.conversations[threadId] ?? [];
    const reply = messages[messages.length - 1];
    expect(reply.role).toBe('assistant');
    expect(reply.content).toBe('Plain answer.');
    expect(reply.status).toBe('complete');
    expect(JSON.stringify(messages)).not.toContain('legacy.ts');
  });

  it('wires the Stop button abort signal into the live stream', async () => {
    const signals: AbortSignal[] = [];
    const hangingStream = new ReadableStream<Uint8Array>({
      start() {
        /* never emits or closes until aborted */
      },
    });
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Response(hangingStream, {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useWorkspace({ transport: 'sse' }));

    act(() => {
      result.current.send('Start a long answer', false);
    });
    expect(result.current.streaming).toBe(true);
    expect(signals).toHaveLength(1);

    act(() => {
      result.current.stop();
    });
    expect(signals[0].aborted).toBe(true);
    expect(result.current.streaming).toBe(false);
    const messages = result.current.state.conversations[result.current.state.activeId ?? ''] ?? [];
    expect(messages[messages.length - 1].status).toBe('stopped');
  });

  it('keeps shortcut hints and global handlers out of the workspace', async () => {
    const { container } = render(<WorkspaceShell />);
    for (const event of [
      { key: 'k', metaKey: true },
      { key: 'b', ctrlKey: true },
      { key: '/', ctrlKey: true },
      { key: 'ArrowDown', altKey: true },
      { key: 'E', ctrlKey: true, shiftKey: true },
      { key: 'Backspace', ctrlKey: true, shiftKey: true },
    ]) {
      expect(fireEvent.keyDown(window, event)).toBe(true);
    }
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open quick search' }));
    const dialog = await screen.findByRole('dialog');
    expect(
      dialog.querySelector('kbd, [aria-keyshortcuts], [data-slot="command-shortcut"]'),
    ).toBeNull();
    expect(dialog).not.toHaveTextContent(/keyboard shortcuts|[⌘⌥⇧]/i);
    expect(container.querySelector('[aria-keyshortcuts]')).toBeNull();
    expect(screen.getByRole('option', { name: 'Settings' })).toBeInTheDocument();
  });
});
