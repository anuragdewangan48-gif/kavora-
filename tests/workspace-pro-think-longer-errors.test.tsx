/**
 * Client-side contract for the reported "Kavora Pro" + "Think longer" failure.
 *
 * The backend answers a chat turn with SSE, so a failing turn can end in three
 * shapes: a non-2xx JSON error, a gateway timeout with an empty/HTML body, or a
 * typed SSE `error` frame. For a think-longer turn all three used to collapse
 * into either a bare "HTTP 500" sentence or the generic
 * "Could not reach the server.", which told the user nothing about what went
 * wrong. A timeout now has to say so, and name the option that caused it.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useWorkspace } from '@/hooks/use-workspace';

const THINK_TIMEOUT_MESSAGE =
  'The model took too long to think. Please try again, or turn off Think longer.';

function sseStream(frames: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
}

/**
 * The composer runs in the browser runtime; the unit-test runtime deliberately
 * takes the local-synthesis path instead of showing an error turn.
 */
function renderBrowserWorkspace() {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('VITEST', '');
  return renderHook(() => useWorkspace({ sync: false }));
}

async function sendThinkTurn(prompt: string) {
  const workspace = renderBrowserWorkspace();
  await waitFor(() => expect(workspace.result.current.ready).toBe(true));
  // "Kavora Pro" is the relationship between the picker id and the send payload
  // this bug report is about.
  act(() => {
    workspace.result.current.setState((state) => ({ ...state, modelId: 'kavora-pro' }));
  });
  await act(async () => {
    expect(workspace.result.current.send(prompt, true)).toBe(true);
  });
  await waitFor(() => expect(workspace.result.current.streaming).toBe(false), { timeout: 5_000 });
  const activeId = workspace.result.current.state.activeId!;
  const assistant = workspace.result.current.state.conversations[activeId]?.at(-1);
  return assistant;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('think-longer turn failures', () => {
  it('shows the model took too long when the server reports a model timeout', async () => {
    // A fresh Response per call: the error card's silent auto-retry reads the
    // body again on its second attempt.
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(
        JSON.stringify({
          error: { code: 'model_timeout', message: 'The model took too long to think.' },
        }),
        { status: 500, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const assistant = await sendThinkTurn('Design a multi-region payment system.');

    expect(fetchMock).toHaveBeenCalled();
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ modelId: 'kavora-pro', extendedThinking: true });
    expect(assistant?.status).toBe('error');
    expect(assistant?.error).toEqual({ code: 'model_timeout', message: THINK_TIMEOUT_MESSAGE });
    expect(assistant?.error?.message).not.toBe('Could not reach the server.');
  });

  it('maps a bare 504 gateway timeout to the same specific message', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response('', { status: 504, headers: { 'Content-Type': 'text/html' } }),
    );

    const assistant = await sendThinkTurn('Explain the CAP theorem trade-offs.');

    expect(assistant?.status).toBe('error');
    expect(assistant?.error?.message).toBe(THINK_TIMEOUT_MESSAGE);
  });

  it('maps a streamed model_timeout frame to the same specific message', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          sseStream([
            'data: {"type":"error","code":"model_timeout","message":"The model took too long to think."}\n\n',
            'data: {"type":"done"}\n\n',
          ]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ),
    );

    const assistant = await sendThinkTurn('Compare two replication strategies.');

    expect(assistant?.status).toBe('error');
    expect(assistant?.error?.message).toBe(THINK_TIMEOUT_MESSAGE);
  });

  it('keeps the honest status message for a 500 that is not a timeout', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response('<html>Internal Server Error</html>', {
          status: 500,
          headers: { 'Content-Type': 'text/html' },
        }),
    );

    const assistant = await sendThinkTurn('Summarize this architecture.');

    expect(assistant?.status).toBe('error');
    expect(assistant?.error?.message).toBe(
      'The chat service is temporarily unavailable (HTTP 500). Please try again.',
    );
    expect(assistant?.error?.message).not.toBe('Could not reach the server.');
  });
});
