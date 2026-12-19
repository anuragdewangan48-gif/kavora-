// @vitest-environment node
/**
 * Capacity resilience (HTTP 429) on the selected model.
 *
 * The failure this pins: a flagship picker model under load answered every
 * message with "is at capacity right now" — the lane surfaced the provider's
 * 429 after a single retry, and the fast tier (pleasantries) after none at
 * all. Capacity is now waited out on the same lane and model, with
 * Retry-After-aware jittered backoff, up to a bounded budget; only a spent
 * budget (or an explicit `KAVORA_CAPACITY_RETRY_BUDGET_MS=0`) surfaces the
 * busy response.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChatStream } from '@/lib/ai/engine';
import {
  DEFAULT_CAPACITY_RETRY_BUDGET_MS,
  capacityRetryBudgetMs,
  providers,
  streamProvider,
} from '@/lib/ai/provider-client';
import type { ValidatedChatRequest } from '@/lib/ai/validation';

const sseResponse = (frames: unknown[]) =>
  new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
const textFrame = (content: string) => ({ choices: [{ delta: { content } }] });
const busy = (headers?: Record<string, string>) =>
  new Response('busy', { status: 429, ...(headers ? { headers } : {}) });

async function drain(stream: ReadableStream<Uint8Array>) {
  return (await new Response(stream).text())
    .split(/\r?\n\r?\n/)
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice(6)) as Record<string, unknown>);
}
const textOf = (events: Record<string, unknown>[]) =>
  events
    .filter((event) => event.type === 'delta')
    .map((event) => String(event.content))
    .join('');

const CONNECTION = {
  provider: 'tokenrouter' as const,
  apiKey: 'tokenrouter-capacity-test-0001',
  model: 'z-ai/glm-5.3',
};

function pinnedGlmRequest(): ValidatedChatRequest & { pinSelectedModel: boolean } {
  return {
    // The screenshot scenario: a pleasantries turn ("Hii") runs on the fast
    // tier, which is exactly where `noRetry` used to disable the only retry.
    messages: [{ role: 'user', content: 'Hii' }],
    modelId: 'glm-5.3',
    extendedThinking: false,
    pinSelectedModel: true,
  };
}

beforeEach(() => {
  for (const provider of Object.values(providers)) vi.stubEnv(provider.env, '');
  vi.stubEnv('KAVORA_SERVER_PROVIDERS', 'on');
  vi.stubEnv('KAVORA_CAPACITY_RETRY_BUDGET_MS', '30000');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('capacity budget resolution', () => {
  it('defaults to 60s, honors the env override, and rejects garbage', () => {
    expect(capacityRetryBudgetMs({})).toBe(DEFAULT_CAPACITY_RETRY_BUDGET_MS);
    expect(DEFAULT_CAPACITY_RETRY_BUDGET_MS).toBeGreaterThanOrEqual(30_000);
    expect(capacityRetryBudgetMs({ KAVORA_CAPACITY_RETRY_BUDGET_MS: '90000' })).toBe(90_000);
    expect(capacityRetryBudgetMs({ KAVORA_CAPACITY_RETRY_BUDGET_MS: '0' })).toBe(0);
    expect(capacityRetryBudgetMs({ KAVORA_CAPACITY_RETRY_BUDGET_MS: 'soon' })).toBe(
      DEFAULT_CAPACITY_RETRY_BUDGET_MS,
    );
    expect(capacityRetryBudgetMs({ KAVORA_CAPACITY_RETRY_BUDGET_MS: '-5' })).toBe(
      DEFAULT_CAPACITY_RETRY_BUDGET_MS,
    );
  });
});

describe('a busy model is waited out, not surfaced', () => {
  it('retries the same lane through repeated 429s and streams the answer', async () => {
    vi.useFakeTimers();
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(busy())
      .mockResolvedValueOnce(busy())
      .mockImplementation(async () => sseResponse([textFrame('Waited it out.')]));

    const consumed = (async () => {
      const chunks: string[] = [];
      for await (const chunk of streamProvider(
        CONNECTION,
        [{ role: 'user', content: 'Hello there.' }],
        undefined,
        { fetchImpl: upstream, firstChunkMs: 9_000 },
      )) {
        chunks.push(chunk);
      }
      return chunks.join('');
    })();

    await vi.advanceTimersByTimeAsync(12_000);
    expect(await consumed).toBe('Waited it out.');
    expect(upstream).toHaveBeenCalledTimes(3);
    // The wait must never read as a dead lane: the stream watchdog is poked
    // before each backoff so capacity time counts against the capacity budget.
    expect(upstream.mock.calls.every(([, init]) => init?.signal !== undefined)).toBe(true);
  });

  it('honors the upstream Retry-After instead of hammering a busy endpoint', async () => {
    vi.useFakeTimers();
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(busy({ 'retry-after': '5' }))
      .mockImplementation(async () => sseResponse([textFrame('After the window.')]));

    const consumed = (async () => {
      const chunks: string[] = [];
      for await (const chunk of streamProvider(
        CONNECTION,
        [{ role: 'user', content: 'Hello there.' }],
        undefined,
        { fetchImpl: upstream, firstChunkMs: 9_000 },
      )) {
        chunks.push(chunk);
      }
      return chunks.join('');
    })();

    await vi.advanceTimersByTimeAsync(4_900);
    expect(upstream).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(await consumed).toBe('After the window.');
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('caps an oversized Retry-After at the per-wait ceiling instead of sleeping it out', async () => {
    vi.useFakeTimers();
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(busy({ 'retry-after': '60' }))
      .mockImplementation(async () => sseResponse([textFrame('Capped wait.')]));

    const consumed = (async () => {
      const chunks: string[] = [];
      for await (const chunk of streamProvider(
        CONNECTION,
        [{ role: 'user', content: 'Hello there.' }],
        undefined,
        { fetchImpl: upstream, firstChunkMs: 9_000 },
      )) {
        chunks.push(chunk);
      }
      return chunks.join('');
    })();

    // The 60 s header is clamped to the 30 s per-wait ceiling (the beforeEach
    // budget), so the lane retries at 30 s — never a full minute of silence.
    await vi.advanceTimersByTimeAsync(29_900);
    expect(upstream).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(await consumed).toBe('Capped wait.');
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('answers a flagship picker model through a 429 burst with no error frame', async () => {
    vi.useFakeTimers();
    vi.stubEnv('TOKENROUTER_API_KEY', 'tokenrouter-capacity-key-0001');
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(busy())
      .mockResolvedValueOnce(busy())
      .mockImplementation(async () => sseResponse([textFrame('Hey! What can I help with today?')]));

    const draining = drain(
      createChatStream(pinnedGlmRequest(), {
        fetchImpl: upstream,
        headers: new Headers({ 'x-kavora-default-live': 'true' }),
      }),
    );
    await vi.advanceTimersByTimeAsync(12_000);
    const events = await draining;

    expect(events.some((event) => event.type === 'error')).toBe(false);
    expect(textOf(events)).toContain('Hey! What can I help with today?');
    expect(upstream).toHaveBeenCalledTimes(3);
    // The selected model never changes: every attempt hits the same upstream.
    expect(upstream.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.tokenrouter.com/v1/chat/completions',
      'https://api.tokenrouter.com/v1/chat/completions',
      'https://api.tokenrouter.com/v1/chat/completions',
    ]);
    expect(JSON.parse(String(upstream.mock.calls[2]?.[1]?.body))).toMatchObject({
      model: 'z-ai/glm-5.3',
    });
    expect(events.at(-1)?.type).toBe('done');
  });

  it('surfaces the capacity error only when the budget is explicitly disabled', async () => {
    vi.stubEnv('KAVORA_CAPACITY_RETRY_BUDGET_MS', '0');
    vi.stubEnv('TOKENROUTER_API_KEY', 'tokenrouter-capacity-key-0001');
    const upstream = vi.fn<typeof fetch>(async () => busy());

    const events = await drain(
      createChatStream(pinnedGlmRequest(), { fetchImpl: upstream }),
    );

    // Pinned models do not replay the whole chain after a terminal 429.
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'error', code: 'provider_quota' }),
    );
    expect(events.at(-1)?.type).toBe('done');
  });

  it('keeps fail-fast callers fast: noRetry defaults to no capacity waiting', async () => {
    const upstream = vi.fn<typeof fetch>(async () => busy());

    await expect(
      (async () => {
        for await (const chunk of streamProvider(
          CONNECTION,
          [{ role: 'user', content: 'Hello there.' }],
          undefined,
          { fetchImpl: upstream, noRetry: true },
        )) {
          void chunk;
          // The busy response is surfaced instead of being waited out.
        }
      })(),
    ).rejects.toThrow(/HTTP 429/);
    expect(upstream).toHaveBeenCalledTimes(1);
  });
});
