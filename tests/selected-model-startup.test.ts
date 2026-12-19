// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChatStream, resolveProviderConnection } from '@/lib/ai/engine';
import { providers, streamProvider } from '@/lib/ai/provider-client';

const connection = { provider: 'tokenrouter' as const, model: 'z-ai/glm-5.3', apiKey: 'test-only' };
const messages = [{ role: 'user' as const, content: 'Hii' }];
const consume = async (options: Parameters<typeof streamProvider>[3]) => {
  let answer = '';
  for await (const chunk of streamProvider(connection, messages, undefined, options)) answer += chunk;
  return answer;
};

beforeEach(() => {
  vi.useFakeTimers();
  for (const provider of Object.values(providers)) {
    vi.stubEnv(provider.env, '');
    for (let index = 2; index <= 5; index += 1) vi.stubEnv(`${provider.env}_${index}`, '');
  }
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

function responseWithFrames(signal: AbortSignal, frames: { at: number; data: string }[], closeAt?: number) {
  const encoder = new TextEncoder();
  const timers: ReturnType<typeof setTimeout>[] = [];
  let detach = () => {};
  const cleanup = () => { timers.forEach(clearTimeout); detach(); };
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      const abort = () => { cleanup(); controller.error(signal.reason); };
      detach = () => signal.removeEventListener('abort', abort);
      if (signal.aborted) { abort(); return; }
      signal.addEventListener('abort', abort, { once: true });
      frames.forEach(({ at, data }) => timers.push(setTimeout(() => controller.enqueue(encoder.encode(data)), at)));
      if (closeAt !== undefined) timers.push(setTimeout(() => { cleanup(); controller.close(); }, closeAt));
    },
    cancel: cleanup,
  }), { headers: { 'Content-Type': 'text/event-stream' } });
}

describe('selected-model first visible answer deadline', () => {
  it('does not let hidden reasoning or heartbeat frames renew the startup budget', async () => {
    const upstream = vi.fn<typeof fetch>(async (_url, init) => responseWithFrames(init!.signal!, [
      { at: 50, data: ': ping\n\n' },
      { at: 150, data: 'data: {"choices":[{"delta":{"reasoning":"private"}}]}\n\n' },
      { at: 250, data: ': ping\n\n' },
    ]));
    const result = consume({ fetchImpl: upstream, firstVisibleDeadline: Date.now() + 300 }).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(301);
    expect(await result).toMatchObject({ name: 'TimeoutError' });
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('stops the startup timer once visible text arrives, allowing the answer to stream', async () => {
    const upstream = vi.fn<typeof fetch>(async (_url, init) => responseWithFrames(init!.signal!, [
      { at: 50, data: 'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n' },
      { at: 500, data: 'data: {"choices":[{"delta":{"content":" there"}}]}\n\ndata: [DONE]\n\n' },
    ], 600));
    const result = consume({ fetchImpl: upstream, firstVisibleDeadline: Date.now() + 300 });
    await vi.advanceTimersByTimeAsync(601);
    expect(await result).toBe('Hello there');
  });

  it('refuses to reset an expired shared deadline for another credential', async () => {
    const upstream = vi.fn<typeof fetch>();
    await expect(consume({ fetchImpl: upstream, firstVisibleDeadline: Date.now() - 1 })).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('bounds sustained GLM capacity retries without ever calling another model', async () => {
    vi.stubEnv('TOKENROUTER_API_KEY', 'test-tokenrouter-key');
    vi.stubEnv('GEMINI_API_KEY', 'test-gemini-key');
    vi.stubEnv('KAVORA_CAPACITY_RETRY_BUDGET_MS', '60000');
    const upstream = vi.fn<typeof fetch>(async () => new Response('busy', { status: 429, headers: { 'Retry-After': '5' } }));
    const result = new Response(createChatStream({ messages, modelId: 'glm-5.3', extendedThinking: false, pinSelectedModel: true }, { fetchImpl: upstream })).text();
    await vi.advanceTimersByTimeAsync(30_100);
    const events = await result;
    expect(events).toContain('"type":"error"');
    expect(events).toContain('"type":"done"');
    expect(events).not.toContain('"type":"delta"');
    const attempts = upstream.mock.calls.length;
    expect(attempts).toBeGreaterThan(0);
    expect(upstream.mock.calls.every(([url, init]) => String(url) === 'https://api.tokenrouter.com/v1/chat/completions' && JSON.parse(String(init?.body)).model === connection.model)).toBe(true);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(upstream).toHaveBeenCalledTimes(attempts);
  });

  it('resolves a numbered credential without changing the selected model', () => {
    vi.stubEnv('TOKENROUTER_API_KEY_2', 'numbered-test-key');
    expect(resolveProviderConnection('glm-5.3', undefined, true, true)).toEqual({ ...connection, apiKey: 'numbered-test-key' });
  });
});
