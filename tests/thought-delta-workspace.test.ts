/**
 * Raw chain-of-thought frames in the workspace stream.
 *
 * `thought_delta` accumulates into `message.thought` (never into the answer),
 * `text_delta` is answer text exactly like `delta`, and `thought_end` seals the
 * block with a measured `thoughtMs` so the UI can collapse it to a summary.
 * A turn that dies mid-thought keeps its transcript on the error message.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useWorkspace, type WorkspaceError } from '@/hooks/use-workspace';

function createSseStream(chunks: string[]) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function sseResponse(chunks: string[]) {
  return new Response(createSseStream(chunks), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('thought streaming into the workspace state', () => {
  it('accumulates thought_delta into message.thought and text_delta into the answer', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      sseResponse([
        'data: {"type":"thought_delta","content":"First check the edge cases."}\n\n',
        'data: {"type":"thought_delta","content":" Then decide."}\n\n',
        'data: {"type":"thought_end"}\n\n',
        'data: {"type":"text_delta","content":"The answer is "}\n\n',
        'data: {"type":"delta","content":"42."}\n\n',
        'data: {"type":"meta","usage":{"promptTokens":5,"completionTokens":9,"totalTokens":14,"latencyMs":12,"mode":"synthesizer"}}\n\n',
        'data: {"type":"done"}\n\n',
      ]),
    );

    const { result } = renderHook(() => useWorkspace({ transport: 'sse' }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => result.current.newThread());
    await act(async () => {
      expect(result.current.send('Compare the trade-offs.', true)).toBe(true);
    });
    await waitFor(() => expect(result.current.streaming).toBe(false));

    const activeId = result.current.state.activeId!;
    const messages = result.current.state.conversations[activeId] ?? [];
    const assistant = messages.find((message) => message.role === 'assistant');

    expect(assistant).toBeDefined();
    expect(assistant!.status).toBe('complete');
    expect(assistant!.thought).toBe('First check the edge cases. Then decide.');
    expect(assistant!.content).toBe('The answer is 42.');
    // Thought text never leaks into the answer.
    expect(assistant!.content).not.toContain('edge cases');
    // The measured duration seals the block for the collapsed summary.
    expect(typeof assistant!.thoughtMs).toBe('number');
    expect(assistant!.thoughtMs!).toBeGreaterThanOrEqual(0);
    expect(assistant!.thoughtMs!).toBeLessThan(60_000);
  });

  it('keeps the transcript on the message when the turn ends mid-thought', async () => {
    const errors: WorkspaceError[] = [];
    // A fresh Response per call: the error card's silent auto-retry streams the
    // same empty answer again on its second attempt.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      sseResponse([
        'data: {"type":"thought_delta","content":"Still weighing options"}\n\n',
        'data: {"type":"thought_end"}\n\n',
        'data: {"type":"meta","usage":{"promptTokens":5,"completionTokens":3,"totalTokens":8,"latencyMs":9,"mode":"synthesizer"}}\n\n',
        'data: {"type":"done"}\n\n',
      ]),
    );

    const { result } = renderHook(() =>
      useWorkspace({ transport: 'sse', onError: (error) => errors.push(error) }),
    );
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => result.current.newThread());
    await act(async () => {
      expect(result.current.send('Compare the trade-offs.', true)).toBe(true);
    });
    await waitFor(() => expect(result.current.streaming).toBe(false));

    const activeId = result.current.state.activeId!;
    const assistant = (result.current.state.conversations[activeId] ?? []).find(
      (message) => message.role === 'assistant',
    );
    expect(assistant?.status).toBe('error');
    expect(assistant?.thought).toBe('Still weighing options');
    expect(typeof assistant?.thoughtMs).toBe('number');
    expect(errors[0]?.code).toBe('empty_response');
  });

  it('ignores legacy thought frames in ordinary chat', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      sseResponse([
        'data: {"type":"thought_delta","content":"Legacy private thought"}\n\n',
        'data: {"type":"thought_end"}\n\n',
        'data: {"type":"delta","content":"Just an answer."}\n\n',
        'data: {"type":"done"}\n\n',
      ]),
    );

    const { result } = renderHook(() => useWorkspace({ transport: 'sse' }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => result.current.newThread());
    await act(async () => {
      expect(result.current.send('What color is the sky?', false)).toBe(true);
    });
    await waitFor(() => expect(result.current.streaming).toBe(false));

    const activeId = result.current.state.activeId!;
    const assistant = (result.current.state.conversations[activeId] ?? []).find(
      (message) => message.role === 'assistant',
    );
    expect(assistant?.content).toBe('Just an answer.');
    expect(assistant?.thought).toBeUndefined();
    expect(assistant?.thoughtMs).toBeUndefined();
    expect(assistant?.status).toBe('complete');
  });
});
