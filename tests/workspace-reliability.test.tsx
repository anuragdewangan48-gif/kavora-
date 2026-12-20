import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useWorkspace, type WorkspaceError } from '@/hooks/use-workspace';
import { streamProvider } from '@/lib/ai/provider-client';
import { createRateLimiter } from '@/lib/ai/rate-limit';
import {
  clearLiveIntelligenceCache,
  fetchLiveIntelligence,
} from '@/server/tools/live-intelligence';
import type { ProcessedAttachment } from '@/features/attachments/contracts';

const PDF_ATTACHMENT: ProcessedAttachment = {
  id: 'pdf-watchdog-test',
  name: 'textbook.pdf',
  mimeType: 'application/pdf',
  size: 16,
  kind: 'pdf',
  sha256: 'a'.repeat(64),
  pdfBase64: Buffer.from('%PDF-1.4').toString('base64'),
  provenance: [],
};

function createSseStream(chunks: string[], delayMs = 0) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe('Network & runtime reliability hardening', () => {
  it.each(['gpt-oss-120b', 'gemini-3.6-flash'])('does not silently resubmit a terminal failure for %s', async (modelId) => {
    const errors: WorkspaceError[] = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(createSseStream([
        'data: {"type":"error","code":"timeout","message":"The selected model did not start answering in time."}\n\n',
        'data: {"type":"done"}\n\n',
      ]), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    );
    const { result } = renderHook(() => useWorkspace({ transport: 'sse', sync: false, onError: (error) => errors.push(error) }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => { result.current.setState((state) => ({ ...state, modelId })); });
    await act(async () => { expect(result.current.send('Hello', false)).toBe(true); });
    await waitFor(() => expect(result.current.streaming).toBe(false));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(errors).toHaveLength(1);
    const last = result.current.state.conversations[result.current.state.activeId!]?.at(-1);
    expect(last?.status).toBe('error');
    expect(last?.error?.code).toBe('timeout');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    clearLiveIntelligenceCache();
    localStorage.clear();
  });

  it('surfaces 429 rate limits via onError without fabricating a fake reply and respects Retry-After', async () => {
    const errors: WorkspaceError[] = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'Too many requests' }), {
        status: 429,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': '12',
        },
      }),
    );

    const { result } = renderHook(() =>
      useWorkspace({
        transport: 'sse',
        onError: (err) => errors.push(err),
      }),
    );

    await waitFor(() => expect(result.current.ready).toBe(true));

    act(() => {
      result.current.newThread();
    });

    await act(async () => {
      const sent = result.current.send('Check live status', false);
      expect(sent).toBe(true);
    });
    await waitFor(() => expect(result.current.streaming).toBe(false));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.status).toBe(429);
    expect(errors[0]?.retryAfterSec).toBe(12);
    expect(result.current.lastError?.status).toBe(429);
    const activeId = result.current.state.activeId!;
    const activeMessages = result.current.state.conversations[activeId] ?? [];
    // Must not contain any fabricated fallback assistant message.
    expect(activeMessages).toHaveLength(1);
    expect(activeMessages[0]?.role).toBe('user');
    expect(activeMessages[0]?.content).toBe('Check live status');
  });

  it('prevents duplicate submissions while streaming and prevents stale or deleted-thread overwrites', async () => {
    let resolveFirstFetch: ((value: Response) => void) | undefined;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFirstFetch = resolve;
        }),
    );

    const { result } = renderHook(() => useWorkspace({ transport: 'sse' }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    act(() => {
      const firstSent = result.current.send('First prompt', false);
      expect(firstSent).toBe(true);
    });

    const originalThreadId = result.current.state.activeId!;
    expect(originalThreadId).toBeTruthy();

    // Duplicate send while busy must be blocked immediately.
    act(() => {
      const duplicateSent = result.current.send('Duplicate prompt', false);
      expect(duplicateSent).toBe(false);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Deleting the active thread aborts & invalidates the in-flight response.
    act(() => {
      result.current.stop();
      result.current.setState((s) => {
        const rest = { ...s.conversations };
        delete rest[originalThreadId];
        const threads = s.threads.filter((t) => t.id !== originalThreadId);
        return {
          ...s,
          threads,
          conversations: rest,
          activeId: threads[0]?.id ?? null,
        };
      });
    });
    expect(result.current.streaming).toBe(false);

    // Even if a late SSE response resolves afterwards, deleted thread must stay deleted.
    await act(async () => {
      resolveFirstFetch?.(
        new Response(createSseStream(['data: {"type":"delta","content":"late chunk"}\n\n']), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      );
      await Promise.resolve();
    });

    expect(result.current.state.threads.some((t) => t.id === originalThreadId)).toBe(false);
    expect(result.current.state.conversations[originalThreadId]).toBeUndefined();
  });

  it('preserves partial streamed progress when cancelled mid-stream', async () => {
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            controller.enqueue(
              encoder.encode('data: {"type":"delta","content":"Partial verified answer"}\n\n'),
            );
          },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        },
      ),
    );

    const { result } = renderHook(() => useWorkspace({ transport: 'sse' }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    act(() => {
      expect(result.current.send('Stream then stop', false)).toBe(true);
    });

    await waitFor(() => {
      const id = result.current.state.activeId;
      const msgs = id ? result.current.state.conversations[id] : undefined;
      expect(msgs?.at(-1)?.content).toContain('Partial verified answer');
    });

    act(() => {
      result.current.stop();
      try {
        streamController?.close();
      } catch {
        /* already closed */
      }
    });

    expect(result.current.streaming).toBe(false);
    const activeId = result.current.state.activeId!;
    const assistant = result.current.state.conversations[activeId]?.at(-1);
    expect(assistant?.role).toBe('assistant');
    expect(assistant?.content).toContain('Partial verified answer');
    expect(assistant?.status).toBe('stopped');
  });

  it('aborts upstream retries cleanly when signal aborts during backoff and skips huge Retry-After', async () => {
    // The transient path (this test's subject) skips a huge Retry-After instead
    // of sleeping on it. Waiting out capacity on Retry-After is a separate,
    // budgeted policy pinned in tests/capacity-retry.test.ts; disable it here
    // so this fail-fast contract stays deterministic.
    vi.stubEnv('KAVORA_CAPACITY_RETRY_BUDGET_MS', '0');
    const hugeRetryFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'slow down' }), {
        status: 429,
        headers: { 'Retry-After': '60' },
      }),
    );

    await expect(async () => {
      for await (const chunk of streamProvider(
        { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-test' },
        [{ role: 'user', content: 'hi' }],
      )) {
        void chunk;
      }
    }).rejects.toThrow(/429/);
    // Must not retry or wait 60s when Retry-After exceeds MAX_RETRY_AFTER_MS.
    expect(hugeRetryFetch).toHaveBeenCalledTimes(1);

    hugeRetryFetch.mockRestore();

    const controller = new AbortController();
    const retryableFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      setTimeout(() => controller.abort(new DOMException('Cancelled', 'AbortError')), 10);
      return new Response('transient', {
        status: 503,
        headers: { 'Retry-After': '2' },
      });
    });

    await expect(async () => {
      for await (const chunk of streamProvider(
        { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-test' },
        [{ role: 'user', content: 'hi' }],
        controller.signal,
      )) {
        void chunk;
      }
    }).rejects.toThrow();
    // Aborting during backoff must prevent the second upstream call.
    expect(retryableFetch).toHaveBeenCalledTimes(1);
  });

  it('bounds rate-limiter client map growth via maxClients eviction', () => {
    let now = 1000;
    const limiter = createRateLimiter({
      limit: 5,
      windowMs: 60_000,
      maxClients: 2,
      now: () => now,
    });

    expect(limiter.check('client-a').allowed).toBe(true);
    now += 10;
    expect(limiter.check('client-b').allowed).toBe(true);
    now += 10;
    expect(limiter.check('client-c').allowed).toBe(true);

    // Exhaust client-c (5 calls total)
    for (let i = 0; i < 4; i++) limiter.check('client-c');
    expect(limiter.check('client-c').allowed).toBe(false);

    // client-a was evicted as oldest so its quota resets cleanly.
    const aResult = limiter.check('client-a');
    expect(aResult.allowed).toBe(true);
    expect(aResult.remaining).toBe(4);
  });

  it('caches successful live-public-api intelligence responses within TTL and skips caching failures', async () => {
    const okFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            title: 'Raft',
            description: 'Consensus algorithm',
            extract: 'Raft is a consensus algorithm designed as an alternative to Paxos.',
            content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Raft_(algorithm)' } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );

    const first = await fetchLiveIntelligence('What is Raft consensus', {
      fetchImpl: okFetch,
      useCache: true,
    });
    const second = await fetchLiveIntelligence('Explain Raft consensus', {
      fetchImpl: okFetch,
      useCache: true,
    });

    expect(first.mode).toBe('live-public-api');
    expect(second.mode).toBe('live-public-api');
    expect(okFetch).toHaveBeenCalledTimes(1);

    clearLiveIntelligenceCache();

    const failFetch = vi.fn<typeof fetch>(async () => new Response('down', { status: 503 }));
    const fallback = await fetchLiveIntelligence('What is Raft consensus', {
      fetchImpl: failFetch,
      useCache: true,
    });
    expect(fallback.mode).toBe('offline-fallback');

    await fetchLiveIntelligence('What is Raft consensus', {
      fetchImpl: okFetch,
      useCache: true,
    });
    expect(okFetch).toHaveBeenCalledTimes(2);
  });

  it('handles SSE error events cleanly, sets message.status and message.error, and stops streaming', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        createSseStream([
          'data: {"type":"delta","content":"Partial text"}\n\n',
          'data: {"type":"error","code":"provider_error","message":"Upstream model timed out."}\n\n',
          'data: {"type":"delta","content":"Ignored trailing chunk"}\n\n',
        ]),
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        },
      ),
    );

    const { result } = renderHook(() => useWorkspace({ transport: 'sse', sync: false }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      expect(result.current.send('Trigger upstream error', false)).toBe(true);
    });
    await waitFor(() => expect(result.current.streaming).toBe(false));

    const activeId = result.current.state.activeId!;
    const assistant = result.current.state.conversations[activeId]?.at(-1);
    expect(assistant?.role).toBe('assistant');
    expect(assistant?.content).toBe('Partial text');
    expect(assistant?.status).toBe('error');
    expect(assistant?.error).toEqual({
      code: 'provider_error',
      message: 'Upstream model timed out.',
    });
  });

  it('sets a network error in browser mode instead of falling back to local streaming', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', '');
    const originalOnLine = navigator.onLine;
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });

    try {
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new TypeError('Failed to fetch'));

      const { result } = renderHook(() => useWorkspace({ sync: false }));
      await waitFor(() => expect(result.current.ready).toBe(true));

      await act(async () => {
        expect(result.current.send('Reach the server', false)).toBe(true);
      });
      await waitFor(() => expect(result.current.streaming).toBe(false));

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const activeId = result.current.state.activeId!;
      const assistant = result.current.state.conversations[activeId]?.at(-1);
      expect(assistant?.role).toBe('assistant');
      expect(assistant?.content).toBe('');
      expect(assistant?.status).toBe('error');
      expect(assistant?.error).toEqual({
        code: 'network',
        message: 'Could not reach the server.',
      });
    } finally {
      Object.defineProperty(navigator, 'onLine', { value: originalOnLine, configurable: true });
    }
  });

  it('retries once after a transient network failure instead of reporting an unreachable server', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', '');
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(
        new Response(
          createSseStream([
            'data: {"type":"delta","content":"Recovered reply."}\n\n',
            'data: {"type":"done"}\n\n',
          ]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ),
      );

    const { result } = renderHook(() => useWorkspace({ sync: false }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      expect(result.current.send('Retry the request', false)).toBe(true);
    });
    await waitFor(() => expect(result.current.streaming).toBe(false), { timeout: 3_000 });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const activeId = result.current.state.activeId!;
    const assistant = result.current.state.conversations[activeId]?.at(-1);
    expect(assistant?.status).toBe('complete');
    expect(assistant?.content).toBe('Recovered reply.');
  });

  it('waits up to 240 seconds for Gemini to read a PDF and reports the typed timeout', async () => {
    const encoder = new TextEncoder();
    const requestSignal: { current: AbortSignal | null } = { current: null };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      requestSignal.current = init?.signal ?? null;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(': ready\n\n'));
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    });

    const { result } = renderHook(() => useWorkspace({ transport: 'sse', sync: false }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    vi.useFakeTimers();

    await act(async () => {
      expect(
        result.current.send('Summarize this textbook', false, false, undefined, false, [
          PDF_ATTACHMENT,
        ]),
      ).toBe(true);
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(requestSignal.current?.aborted).toBe(false);

    const assistant = () => {
      const activeId = result.current.state.activeId!;
      return result.current.state.conversations[activeId]?.at(-1);
    };
    expect(assistant()?.pdfReading).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(35_000);
    });
    expect(result.current.streaming).toBe(true);
    expect(requestSignal.current?.aborted).toBe(false);
    expect(assistant()?.pdfReading).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(240_000 - 35_000 - 1);
    });
    expect(result.current.streaming).toBe(true);
    expect(requestSignal.current?.aborted).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
    });
    expect(result.current.streaming).toBe(false);
    expect(requestSignal.current?.aborted).toBe(true);
    expect(assistant()?.status).toBe('error');
    expect(assistant()?.pdfReading).toBe(false);
    expect(assistant()?.error).toEqual({
      code: 'gemini_pdf_timeout',
      message: 'Gemini took too long to read the PDF.',
    });
  });

  it('aborts non-search turns after 50s without a first SSE frame and transitions to 30s idle timeout afterwards', async () => {
    const encoder = new TextEncoder();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream<Uint8Array>({
            start() {
              // Deliberately send zero SSE frames to exercise the 50s first-byte watchdog.
            },
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode('data: {"type":"delta","content":"Initial answer"}\n\n'),
              );
              // Leave stream open without further chunks to exercise the 30s idle watchdog.
            },
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          },
        ),
      );

    const { result } = renderHook(() => useWorkspace({ transport: 'sse', sync: false }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    vi.useFakeTimers();

    act(() => {
      expect(result.current.send('First slow turn', false)).toBe(true);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(49_000);
    });
    expect(result.current.streaming).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(result.current.streaming).toBe(false);
    const activeId = result.current.state.activeId!;
    const firstAssistant = result.current.state.conversations[activeId]?.at(-1);
    expect(firstAssistant?.status).toBe('error');
    expect(firstAssistant?.error).toEqual({
      code: 'timeout',
      message: 'The server took too long to respond.',
    });

    // Second turn receives a first frame right away, then stalls past 25s (< 30s) and times out at 30s.
    act(() => {
      expect(result.current.send('Second stalling turn', false)).toBe(true);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });
    expect(result.current.streaming).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_100);
    });
    expect(result.current.streaming).toBe(false);
    const secondAssistant = result.current.state.conversations[activeId]?.at(-1);
    expect(secondAssistant?.content).toBe('Initial answer');
    expect(secondAssistant?.status).toBe('stopped');
  });
});
