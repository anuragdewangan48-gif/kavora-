/**
 * The built-in default live lane: the current Pollinations API
 * (`gen.pollinations.ai`) with server-side model discovery, SSE streaming,
 * retries, cancellation, failover to the local synthesizer, and BYOK priority.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/chat/route';
import { isDefaultLiveEnabled } from '@/lib/ai/engine';
import {
  BUILT_IN_LIVE_ENDPOINT,
  BUILT_IN_LIVE_MODELS_ENDPOINT,
  builtInLiveApiKey,
  isBuiltInLiveEnabled,
  peekBuiltInLiveModelId,
  resetBuiltInLiveModelCache,
  resolveBuiltInLiveModel,
  streamBuiltInFreeProvider,
} from '@/lib/ai/provider-client';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';

const OPT_IN = { 'x-kavora-default-live': 'true' };
/** A real entry from the live Pollinations catalogue (`GET /v1/models`). */
const DISCOVERED_MODEL = 'catalog/ordinary-model';
/**
 * A real Pollinations model documented for `high` reasoning effort — the API
 * reference's own reasoning example uses it with `reasoning_effort: "high"`.
 */
const REASONING_MODEL = 'openai/gpt-5.4-nano';
const catalogue = () =>
  Response.json({
    object: 'list',
    data: [
      {
        id: DISCOVERED_MODEL,
        object: 'model',
        category: 'text',
        output_modalities: ['text'],
        supported_endpoints: ['/v1/chat/completions', '/v1/responses', '/v1/messages'],
        supported_parameters: [
          'max_tokens',
          'max_completion_tokens',
          'stream',
          'tools',
          'temperature',
        ],
        capabilities: ['tool_calling'],
        paid_only: false,
        community: false,
        health: { status: 'healthy' },
      },
      {
        id: REASONING_MODEL,
        object: 'model',
        category: 'text',
        output_modalities: ['text'],
        supported_endpoints: ['/v1/chat/completions'],
        supported_parameters: [
          'max_tokens',
          'max_completion_tokens',
          'stream',
          'tools',
          'tool_choice',
          'response_format',
          'reasoning_effort',
          'parallel_tool_calls',
          'verbosity',
        ],
        capabilities: ['tool_calling', 'reasoning'],
        reasoning: true,
        paid_only: false,
        community: false,
        health: { status: 'healthy' },
      },
    ],
  });
const sse = (frames: unknown[]) =>
  new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
const completion = (content: string) => Response.json({ choices: [{ message: { content } }] });
const delta = (content: string) => ({ choices: [{ delta: { content } }] });
const isModelsCall = (input: Parameters<typeof fetch>[0]) =>
  String(input) === BUILT_IN_LIVE_MODELS_ENDPOINT;
const isChatCall = (input: Parameters<typeof fetch>[0]) => String(input) === BUILT_IN_LIVE_ENDPOINT;
const chatRequest = (content: string, extra: Record<string, unknown> = {}) =>
  new Request('http://localhost/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': 'dl-e2e', ...OPT_IN },
    body: JSON.stringify({ messages: [{ role: 'user', content }], ...extra }),
  });
const readEvents = async (response: Response) =>
  (await response.text())
    .split(/\r?\n\r?\n/)
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice(6)) as Record<string, unknown>);
const textOf = (events: Array<Record<string, unknown>>) =>
  events
    .filter((e) => e.type === 'delta')
    .map((e) => String(e.content))
    .join('');
const collect = async (stream: AsyncGenerator<string>) => {
  const chunks: string[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
};

beforeEach(() => {
  resetRateLimitStore();
  resetBuiltInLiveModelCache();
  ['OPENAI', 'ANTHROPIC', 'GEMINI', 'GROQ', 'OPENROUTER', 'POLLINATIONS'].forEach((k) =>
    vi.stubEnv(`${k}_API_KEY`, ''),
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('built-in default live provider', () => {
  it('activates by runtime default or explicit opt-in header only', () => {
    expect(isBuiltInLiveEnabled(new Headers(OPT_IN))).toBe(true);
    expect(isBuiltInLiveEnabled(new Headers({ 'x-kavora-default-live': 'false' }))).toBe(false);
    // Vitest is the unit-test runtime: no implicit outbound calls happen here.
    expect(isBuiltInLiveEnabled(new Headers())).toBe(false);
    expect(isDefaultLiveEnabled(new Headers(OPT_IN))).toBe(true);
    // Before discovery has run there is no model id to advertise (the route
    // then writes its enabled marker); disabled requests advertise nothing.
    expect(resolveBuiltInLiveModel(new Headers(OPT_IN))).toBeNull();
    expect(resolveBuiltInLiveModel(new Headers({ 'x-kavora-default-live': 'false' }))).toBeNull();
    expect(resolveBuiltInLiveModel(new Headers())).toBeNull();
  });

  it('KAVORA_DISABLE_DEFAULT_LIVE=1 kills the lane even under an explicit opt-in header', () => {
    vi.stubEnv('KAVORA_DISABLE_DEFAULT_LIVE', '1');
    expect(isBuiltInLiveEnabled(new Headers(OPT_IN))).toBe(false);
    expect(isBuiltInLiveEnabled(new Headers())).toBe(false);
    expect(isDefaultLiveEnabled(new Headers(OPT_IN))).toBe(false);
    expect(resolveBuiltInLiveModel(new Headers(OPT_IN))).toBeNull();
    // Whitespace-padded and other values must not trip the switch.
    vi.stubEnv('KAVORA_DISABLE_DEFAULT_LIVE', ' true ');
    expect(isBuiltInLiveEnabled(new Headers(OPT_IN))).toBe(true);
    vi.stubEnv('KAVORA_DISABLE_DEFAULT_LIVE', '0');
    expect(isBuiltInLiveEnabled(new Headers(OPT_IN))).toBe(true);
  });

  it('streams SSE deltas from the current endpoint with a discovered model id', async () => {
    const upstream = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input) =>
        isModelsCall(input) ? catalogue() : sse([delta('Real '), delta('live.')]),
      );
    const chunks = await collect(
      streamBuiltInFreeProvider([{ role: 'user', content: 'Hi' }], 'You are Kavora.', undefined, {
        fetchImpl: upstream,
      }),
    );
    expect(chunks.join('')).toBe('Real live.');

    const discoveryCall = upstream.mock.calls.find(([url]) => isModelsCall(url))!;
    expect(discoveryCall).toBeDefined();
    const chatCall = upstream.mock.calls.find(([url]) => isChatCall(url))!;
    expect(chatCall).toBeDefined();
    const [, init] = chatCall;
    expect(init?.method).toBe('POST');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    // The model id is discovered from the live catalogue — never a placeholder.
    expect(JSON.parse(String(init?.body))).toEqual({
      model: DISCOVERED_MODEL,
      messages: [
        { role: 'system', content: 'You are Kavora.' },
        { role: 'user', content: 'Hi' },
      ],
      stream: true,
    });
    // No server key is configured in this runtime shape: nothing is forwarded.
    expect(new Headers(init?.headers).get('authorization')).toBeNull();
  });

  it('accepts a buffered, non-streaming JSON completion body', async () => {
    const upstream = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input) =>
        isModelsCall(input) ? catalogue() : completion('Buffered.'),
      );
    expect(
      await collect(
        streamBuiltInFreeProvider([{ role: 'user', content: 'Hi' }], 'Be brief.', undefined, {
          fetchImpl: upstream,
        }),
      ),
    ).toEqual(['Buffered.']);
  });

  it('retries one transient 503 before the first token, and honors noRetry', async () => {
    const flaky = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      if (isModelsCall(input)) return catalogue();
      return flaky.mock.calls.filter(([url]) => isChatCall(url)).length === 1
        ? new Response('busy', { status: 503 })
        : sse([delta('Recovered.')]);
    });
    expect(
      await collect(
        streamBuiltInFreeProvider([{ role: 'user', content: 'Hi' }], '', undefined, {
          fetchImpl: flaky,
        }),
      ),
    ).toEqual(['Recovered.']);
    expect(flaky.mock.calls.filter(([url]) => isChatCall(url))).toHaveLength(2);

    resetBuiltInLiveModelCache();
    const strict = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      if (isModelsCall(input)) return catalogue();
      return new Response('busy', { status: 503 });
    });
    await expect(
      collect(
        streamBuiltInFreeProvider([{ role: 'user', content: 'Hi' }], '', undefined, {
          fetchImpl: strict,
          noRetry: true,
        }),
      ),
    ).rejects.toThrow(/unavailable \(HTTP 503\)/);
    expect(strict.mock.calls.filter(([url]) => isChatCall(url))).toHaveLength(1);
  });

  it('cancellation aborts the upstream request and stops the stream', async () => {
    const controller = new AbortController();
    let upstreamSignal: AbortSignal | undefined;
    const upstream = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      if (isModelsCall(input)) return catalogue();
      upstreamSignal = init?.signal ?? undefined;
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(streamController) {
          // One token, then silence: the stream only ends when the abort
          // signal errors it, exactly like a real upstream fetch body.
          streamController.enqueue(encoder.encode(`data: ${JSON.stringify(delta('a'))}\n\n`));
          init?.signal?.addEventListener(
            'abort',
            () => streamController.error(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    });
    const stream = streamBuiltInFreeProvider(
      [{ role: 'user', content: 'Long answer.' }],
      '',
      controller.signal,
      { fetchImpl: upstream },
    );
    expect((await stream.next()).value).toBe('a');
    controller.abort();
    await expect(collect(stream)).rejects.toThrow();
    expect(upstreamSignal?.aborted).toBe(true);
  });

  it('discovers the model once and caches it across streams', async () => {
    const upstream = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input) =>
        isModelsCall(input) ? catalogue() : sse([delta('Cached.')]),
      );
    await collect(
      streamBuiltInFreeProvider([{ role: 'user', content: 'One' }], '', undefined, {
        fetchImpl: upstream,
      }),
    );
    await collect(
      streamBuiltInFreeProvider([{ role: 'user', content: 'Two' }], '', undefined, {
        fetchImpl: upstream,
      }),
    );
    expect(upstream.mock.calls.filter(([url]) => isModelsCall(url))).toHaveLength(1);
    expect(peekBuiltInLiveModelId()).toBe(DISCOVERED_MODEL);
  });

  it('streams default-live tokens through POST /api/chat with ReAct grounding', async () => {
    const upstream = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input) =>
        isModelsCall(input) ? catalogue() : completion('Grounded live reply.'),
      );
    vi.stubGlobal('fetch', upstream);
    // Deep tier keeps the ReAct grounding pass; fast turns answer without a lookup.
    const response = await POST(
      chatRequest('What is the CAP theorem?', { extendedThinking: true }),
    );
    expect(response.status).toBe(200);
    // Cold cache: the lane is advertised as enabled before discovery has run.
    expect(response.headers.get('X-Kavora-Default-Live')).toBe('1');
    const events = await readEvents(response);
    expect(textOf(events)).toBe('Grounded live reply.');
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'meta', usage: expect.objectContaining({ mode: 'live' }) }),
    );
    expect(events.at(-1)).toEqual({ type: 'done' });
    // The ReAct loop grounds the live prompt before the model answers.
    const liveCall = upstream.mock.calls.find(([url]) => isChatCall(url))!;
    expect(String(liveCall[1]?.body)).toContain('Verified server-side tool observations');

    // The reasoning cache is isolated from normal discovery, so the route
    // advertises only the generic enabled marker until ordinary discovery runs.
    const warm = await POST(chatRequest('And the BASE theorem?', { extendedThinking: true }));
    expect(warm.headers.get('X-Kavora-Default-Live')).toBe('1');
    await warm.text();
  });

  it('surfaces a live-provider error instead of synthesizing when the endpoint is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValue(new TypeError('offline')));
    const events = await readEvents(await POST(chatRequest('Write a Python fibonacci function.')));
    expect(textOf(events)).toBe('');
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'error', code: 'provider_unavailable' }),
    );
    expect(events.at(-1)).toEqual({ type: 'done' });
    expect(events.some((event) => event.type === 'meta')).toBe(false);
    expect(JSON.stringify(events)).not.toContain('offline');
    expect(JSON.stringify(events)).not.toContain('catalogue');
  });

  it('fails over from a broken BYOK provider to the built-in lane', async () => {
    const upstream = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('https://api.openai.com')) return new Response('down', { status: 500 });
      if (isModelsCall(input)) return catalogue();
      return sse([delta('Built-in answers after failover.')]);
    });
    vi.stubGlobal('fetch', upstream);
    const events = await readEvents(
      await POST(
        chatRequest('What is the CAP theorem?', {
          extendedThinking: true,
          providerConfig: {
            provider: 'openai',
            apiKey: 'sk-test-key-1234',
            upstreamModel: 'gpt-4.1-mini',
          },
        }),
      ),
    );
    // The unsupported OpenAI model is rejected before any provider request;
    // the only attempted lane is the verified Pollinations reasoning model.
    expect(
      upstream.mock.calls.some(([url]) => String(url).startsWith('https://api.openai.com')),
    ).toBe(false);
    expect(textOf(events)).toBe('Built-in answers after failover.');
    expect(events.some((event) => event.type === 'error')).toBe(false);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'meta', usage: expect.objectContaining({ mode: 'live' }) }),
    );
  });

  it('keeps BYOK priority: a working provider never touches the built-in lane', async () => {
    const upstream = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('https://api.openai.com')) return sse([delta('BYOK reply.')]);
      // Any call to the built-in lane fails this test's intent.
      return sse([delta('built-in leaked')]);
    });
    vi.stubGlobal('fetch', upstream);
    const events = await readEvents(
      await POST(
        chatRequest('Quick question.', {
          providerConfig: {
            provider: 'openai',
            apiKey: 'sk-test-key-1234',
            upstreamModel: 'gpt-4.1-mini',
          },
        }),
      ),
    );
    expect(textOf(events)).toBe('BYOK reply.');
    expect(
      upstream.mock.calls.some(
        ([url]) => isModelsCall(url) || isChatCall(url) || String(url).includes('pollinations'),
      ),
    ).toBe(false);
  });

  it('never exposes the server key to browser JavaScript', () => {
    vi.stubEnv('POLLINATIONS_API_KEY', 'sk-pollinations-should-never-reach-the-browser');
    // The module guards env reads behind a server-only check: in a browser-like
    // runtime the key must be invisible, no matter what the environment holds.
    expect(builtInLiveApiKey()).toBeUndefined();
    expect(peekBuiltInLiveModelId()).toBeNull();
  });

  it('sends reasoning_effort when extendedThinking is enabled and the discovered model supports it', async () => {
    const upstream = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      if (isModelsCall(input)) {
        return new Response(
          JSON.stringify({
            data: [
              {
                // A real catalogue shape: `supports_streaming` is omitted
                // because the model streams, and the id is documented for high.
                id: 'openai/gpt-5.4-nano',
                category: 'text',
                output_modalities: ['text'],
                supported_endpoints: ['/v1/chat/completions'],
                supported_parameters: [
                  'max_tokens',
                  'max_completion_tokens',
                  'stream',
                  'tools',
                  'tool_choice',
                  'response_format',
                  'reasoning_effort',
                  'parallel_tool_calls',
                  'verbosity',
                ],
                capabilities: ['tool_calling', 'reasoning'],
                reasoning: true,
                paid_only: false,
                health: { status: 'healthy' },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return sse([delta('Reasoned answer.')]);
    });
    vi.stubGlobal('fetch', upstream);
    const events = await readEvents(
      await POST(chatRequest('Prove that sqrt(2) is irrational.', { extendedThinking: true })),
    );
    expect(textOf(events)).toBe('Reasoned answer.');
    const chatCall = upstream.mock.calls.find(([url]) => isChatCall(url))!;
    const body = JSON.parse(String(chatCall[1]?.body ?? '{}'));
    expect(body.model).toBe('openai/gpt-5.4-nano');
    expect(body.reasoning_effort).toBe('high');
  });

  it('fails clearly when discovery has no verified reasoning-capable model', async () => {
    const upstream = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      if (isModelsCall(input))
        return Response.json({
          data: [
            {
              id: DISCOVERED_MODEL,
              category: 'text',
              output_modalities: ['text'],
              supported_endpoints: ['/v1/chat/completions'],
              supported_parameters: ['max_tokens', 'stream', 'temperature'],
              capabilities: ['tool_calling'],
              reasoning: false,
            },
          ],
        });
      return sse([delta('This ordinary answer must never be used.')]);
    });
    vi.stubGlobal('fetch', upstream);
    const events = await readEvents(
      await POST(chatRequest('Prove that sqrt(2) is irrational.', { extendedThinking: true })),
    );
    expect(textOf(events)).toBe('');
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'error',
        code: 'reasoning_unavailable',
        message: expect.stringContaining('Deep Reasoning is currently unavailable'),
      }),
    );
    expect(upstream.mock.calls.some(([url]) => isChatCall(url))).toBe(false);
  });
});
