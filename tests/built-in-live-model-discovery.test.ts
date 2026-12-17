// @vitest-environment node
/**
 * Server-side model discovery + authentication for the built-in live lane.
 *
 * The current Pollinations API (gen.pollinations.ai) requires model IDs to be
 * discovered from `GET /v1/models` — never hardcoded — and authenticates with
 * `Authorization: Bearer <POLLINATIONS_API_KEY>` (server-only). These tests pin
 * the discovery contract, the safe-error behavior for empty/unusable
 * catalogues, the cache, and the exact authentication header construction.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILT_IN_LIVE_ENDPOINT,
  BUILT_IN_LIVE_MODEL_CACHE_TTL_MS,
  BUILT_IN_LIVE_MODEL_ERROR_TTL_MS,
  BUILT_IN_LIVE_MODELS_ENDPOINT,
  BUILT_IN_LIVE_MODELS_UNAVAILABLE_MESSAGE,
  BUILT_IN_LIVE_MODEL_UNAVAILABLE_MESSAGE,
  builtInLiveApiKey,
  builtInLiveAuthHeaders,
  parseBuiltInLiveModel,
  peekBuiltInLiveModelId,
  resetBuiltInLiveModelCache,
  resolveBuiltInLiveModelId,
  selectBuiltInLiveModel,
  streamBuiltInFreeProvider,
  ReasoningUnavailableError,
  supportsDocumentedHighReasoningEffort,
} from '@/lib/ai/provider-client';

/** A realistic catalogue entry shaped like the live `GET /v1/models` response. */
const entry = (overrides: Record<string, unknown> = {}) => ({
  id: 'openai/gpt-5.4-nano',
  object: 'model',
  category: 'text',
  output_modalities: ['text'],
  supported_endpoints: ['/v1/chat/completions', '/v1/responses', '/v1/messages'],
  // OpenAI-compatible chat controls as Pollinations lists them for its default
  // text model (shared/registry CHAT_PARAMETERS.azureGpt). `supports_streaming`
  // is omitted by Pollinations when the model streams.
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
  health: { status: 'healthy', success_rate: 99, requests: 100 },
  ...overrides,
});

const catalogue = (models: unknown[]) => Response.json({ object: 'list', data: models });

/**
 * A real Pollinations model whose `high` reasoning effort is documented by the
 * provider (see `DOCUMENTED_HIGH_EFFORT_MODELS`): the API reference's own
 * reasoning example uses it with `reasoning_effort: "high"`.
 */
const DOCUMENTED_REASONING_MODEL = 'openai/gpt-5.4-nano';

const collect = async (stream: AsyncGenerator<string>) => {
  const chunks: string[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
};

beforeEach(() => {
  resetBuiltInLiveModelCache();
  vi.stubEnv('POLLINATIONS_API_KEY', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('built-in live model discovery', () => {
  it('returns a usable model from the live catalogue (no hardcoded model id)', async () => {
    // The catalogue names the model; the discovered id must come from it verbatim.
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(catalogue([entry({ id: 'acme/verified-chat-2' })]));
    await expect(resolveBuiltInLiveModelId({ fetchImpl })).resolves.toBe('acme/verified-chat-2');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(BUILT_IN_LIVE_MODELS_ENDPOINT);
    expect(init?.method).toBe('GET');
  });

  it('selects the free, healthy, official model and validates chat + streaming support', () => {
    const payload = {
      object: 'list',
      data: [
        entry({ id: 'paid/first', paid_only: true }),
        entry({ id: 'community/free', community: true }),
        entry({ id: 'official/free-healthy' }),
        entry({ id: 'official/free-sick', health: { status: 'degraded' } }),
      ],
    };
    const model = selectBuiltInLiveModel(payload);
    expect(model?.id).toBe('official/free-healthy');
    // Entries that cannot serve the required path are rejected outright.
    expect(
      parseBuiltInLiveModel(
        entry({ id: 'img/flux', category: 'image', output_modalities: ['image'] }),
      ),
    ).toBeNull();
    expect(
      parseBuiltInLiveModel(entry({ id: 'text/no-chat', supported_endpoints: ['/v1/responses'] })),
    ).toBeNull();
    // Streaming is a dedicated catalogue field, not a `supported_parameters` entry.
    expect(
      parseBuiltInLiveModel(entry({ id: 'text/no-streaming', supports_streaming: false })),
    ).toBeNull();
    expect(
      parseBuiltInLiveModel(entry({ id: 'text/streaming', supports_streaming: true })),
    ).not.toBeNull();
    expect(parseBuiltInLiveModel(entry({ id: 'text/stream-omitted' }))).not.toBeNull();
    expect(
      parseBuiltInLiveModel(entry({ id: 'text/bad-streaming', supports_streaming: 'yes' })),
    ).toBeNull();
    expect(parseBuiltInLiveModel(entry({ id: 'not a model id!' }))).toBeNull();
    expect(parseBuiltInLiveModel({ id: 'mystery/model' })).toBeNull();
    expect(selectBuiltInLiveModel({ object: 'list', data: [] })).toBeNull();
    expect(selectBuiltInLiveModel('<html>not json</html>')).toBeNull();
  });

  it('prefers a catalogue-verified reasoning-capable general model when requested', () => {
    const payload = {
      object: 'list',
      data: [
        entry({
          id: 'ordinary/first',
          reasoning: false,
          capabilities: [],
          supported_parameters: ['max_tokens', 'stream'],
        }),
        entry({
          id: DOCUMENTED_REASONING_MODEL,
          reasoning: true,
          capabilities: ['reasoning'],
          supported_parameters: ['max_tokens', 'reasoning_effort', 'stream'],
        }),
      ],
    };

    // The default policy preserves catalogue order; the quality preference
    // promotes a verified reasoning-capable model without requiring Think mode.
    expect(selectBuiltInLiveModel(payload)?.id).toBe('ordinary/first');
    expect(selectBuiltInLiveModel(payload, { preferReasoning: true })?.id).toBe(
      DOCUMENTED_REASONING_MODEL,
    );
    // Requiring reasoning remains stricter than preferring it.
    expect(selectBuiltInLiveModel(payload, { requireReasoning: true })?.id).toBe(
      DOCUMENTED_REASONING_MODEL,
    );
  });

  it('produces a safe error for an empty catalogue', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(catalogue([]));
    await expect(resolveBuiltInLiveModelId({ fetchImpl })).rejects.toThrow(
      BUILT_IN_LIVE_MODEL_UNAVAILABLE_MESSAGE,
    );
    expect(peekBuiltInLiveModelId()).toBeNull();
  });

  it('produces a safe error for HTTP failures and non-catalogue bodies', async () => {
    const httpError = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('maintenance', { status: 503 }));
    await expect(resolveBuiltInLiveModelId({ fetchImpl: httpError })).rejects.toThrow(
      BUILT_IN_LIVE_MODELS_UNAVAILABLE_MESSAGE,
    );
    resetBuiltInLiveModelCache();
    const htmlPage = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('<html>quota notice</html>'));
    await expect(resolveBuiltInLiveModelId({ fetchImpl: htmlPage })).rejects.toThrow(
      BUILT_IN_LIVE_MODELS_UNAVAILABLE_MESSAGE,
    );
  });

  it('never silently uses an unsupported model', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      catalogue([
        entry({
          id: 'black-forest-labs/flux.1-schnell',
          category: 'image',
          supported_endpoints: ['/v1/images/generations'],
        }),
        entry({ id: 'text/no-chat-endpoint', supported_endpoints: ['/v1/messages'] }),
        entry({ id: 'text/buffered', supports_streaming: false }),
      ]),
    );
    await expect(resolveBuiltInLiveModelId({ fetchImpl })).rejects.toThrow(
      BUILT_IN_LIVE_MODEL_UNAVAILABLE_MESSAGE,
    );
    // The chat streamer must fail the same safe way and never POST upstream.
    resetBuiltInLiveModelCache();
    const streamFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        catalogue([entry({ id: 'image-only', category: 'image', output_modalities: ['image'] })]),
      );
    await expect(
      collect(
        streamBuiltInFreeProvider([{ role: 'user', content: 'Hi' }], '', undefined, {
          fetchImpl: streamFetch,
        }),
      ),
    ).rejects.toThrow(BUILT_IN_LIVE_MODEL_UNAVAILABLE_MESSAGE);
    expect(streamFetch.mock.calls.some(([url]) => String(url) === BUILT_IN_LIVE_ENDPOINT)).toBe(
      false,
    );
  });

  it('caches discovery instead of fetching the catalogue for every message', async () => {
    let clock = 1_000_000;
    const now = () => clock;
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => catalogue([entry({ id: 'cached/model-1' })]));
    await expect(resolveBuiltInLiveModelId({ fetchImpl, now })).resolves.toBe('cached/model-1');
    await expect(resolveBuiltInLiveModelId({ fetchImpl, now })).resolves.toBe('cached/model-1');
    await expect(resolveBuiltInLiveModelId({ fetchImpl, now })).resolves.toBe('cached/model-1');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // After the TTL the catalogue is refreshed once more.
    clock += BUILT_IN_LIVE_MODEL_CACHE_TTL_MS + 1;
    await expect(resolveBuiltInLiveModelId({ fetchImpl, now })).resolves.toBe('cached/model-1');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('shares one in-flight catalogue request across concurrent callers', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(catalogue([entry({ id: 'shared/model-1' })]));
    const results = await Promise.all([
      resolveBuiltInLiveModelId({ fetchImpl }),
      resolveBuiltInLiveModelId({ fetchImpl }),
      resolveBuiltInLiveModelId({ fetchImpl }),
    ]);
    expect(results).toEqual(['shared/model-1', 'shared/model-1', 'shared/model-1']);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('remembers a failed discovery briefly, then retries', async () => {
    let clock = 2_000_000;
    const now = () => clock;
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('outage', { status: 500 }))
      .mockResolvedValueOnce(catalogue([entry({ id: 'recovered/model-1' })]));
    await expect(resolveBuiltInLiveModelId({ fetchImpl, now })).rejects.toThrow(
      BUILT_IN_LIVE_MODELS_UNAVAILABLE_MESSAGE,
    );
    await expect(resolveBuiltInLiveModelId({ fetchImpl, now })).rejects.toThrow(
      BUILT_IN_LIVE_MODELS_UNAVAILABLE_MESSAGE,
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1); // negative cache: no immediate hammering
    clock += BUILT_IN_LIVE_MODEL_ERROR_TTL_MS + 1;
    await expect(resolveBuiltInLiveModelId({ fetchImpl, now })).resolves.toBe('recovered/model-1');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('resetBuiltInLiveModelCache drops the cached selection', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => catalogue([entry({ id: 'fresh/model-1' })]));
    await resolveBuiltInLiveModelId({ fetchImpl });
    resetBuiltInLiveModelCache();
    expect(peekBuiltInLiveModelId()).toBeNull();
    await resolveBuiltInLiveModelId({ fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(peekBuiltInLiveModelId()).toBe('fresh/model-1');
  });
  it('selects only a verified reasoning model when Deep Reasoning is required', () => {
    const picked = selectBuiltInLiveModel(
      {
        data: [
          entry({ id: 'ordinary/best-ranked' }),
          entry({
            id: DOCUMENTED_REASONING_MODEL,
            reasoning: true,
            supported_parameters: ['reasoning_effort'],
          }),
        ],
      },
      { requireReasoning: true },
    );
    expect(picked?.id).toBe(DOCUMENTED_REASONING_MODEL);
    // Parameter presence alone never verifies `high`: an otherwise eligible
    // model without documented effort levels is not a reasoning lane.
    expect(
      selectBuiltInLiveModel(
        {
          data: [
            entry({
              id: 'param-only/reasoning',
              reasoning: true,
              supported_parameters: ['reasoning_effort'],
            }),
          ],
        },
        { requireReasoning: true },
      ),
    ).toBeNull();
    expect(
      selectBuiltInLiveModel(
        {
          data: [
            entry({
              id: DOCUMENTED_REASONING_MODEL,
              supported_endpoints: undefined,
              reasoning: true,
              supported_parameters: ['reasoning_effort'],
            }),
          ],
        },
        { requireReasoning: true },
      ),
    ).toBeNull();
    expect(
      selectBuiltInLiveModel(
        {
          data: [
            entry({
              id: DOCUMENTED_REASONING_MODEL,
              reasoning: true,
              supported_parameters: ['reasoning_effort'],
              health: { status: 'unhealthy' },
            }),
          ],
        },
        { requireReasoning: true },
      ),
    ).toBeNull();
  });

  it('uses the preferred reasoning-capable model for ordinary quality chat without enabling Think', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      if (String(input) === BUILT_IN_LIVE_MODELS_ENDPOINT) {
        return catalogue([
          entry({
            id: 'ordinary/first',
            reasoning: false,
            capabilities: [],
            supported_parameters: ['max_tokens', 'stream'],
          }),
          entry({
            id: DOCUMENTED_REASONING_MODEL,
            reasoning: true,
            capabilities: ['reasoning'],
            supported_parameters: ['max_tokens', 'reasoning_effort', 'stream'],
          }),
        ]);
      }
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    await collect(
      streamBuiltInFreeProvider([{ role: 'user', content: 'What is momentum?' }], '', undefined, {
        fetchImpl,
        preferReasoning: true,
      }),
    );
    const chat = fetchImpl.mock.calls.find(([url]) => String(url) === BUILT_IN_LIVE_ENDPOINT)!;
    const body = JSON.parse(String(chat[1]?.body ?? '{}')) as Record<string, unknown>;
    expect(body.model).toBe(DOCUMENTED_REASONING_MODEL);
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('refuses high effort for a model that only advertises the parameter', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      if (String(input) === BUILT_IN_LIVE_MODELS_ENDPOINT) {
        return catalogue([
          entry({
            id: 'undocumented/reasoning',
            reasoning: true,
            supported_parameters: ['reasoning_effort'],
            health: { status: 'healthy' },
          }),
        ]);
      }
      return Response.json({ choices: [{ message: { content: 'must not be used' } }] });
    });
    await expect(
      collect(
        streamBuiltInFreeProvider([{ role: 'user', content: 'Prove this.' }], '', undefined, {
          fetchImpl,
          reasoningEffort: 'high',
        }),
      ),
    ).rejects.toBeInstanceOf(ReasoningUnavailableError);
    expect(fetchImpl.mock.calls.some(([url]) => String(url) === BUILT_IN_LIVE_ENDPOINT)).toBe(
      false,
    );
  });

  it('fails closed without calling an ordinary model if no reasoning model exists', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      catalogue([
        entry({
          id: 'catalog/ordinary-only',
          supported_parameters: ['max_tokens', 'stream', 'temperature'],
          capabilities: ['tool_calling'],
          reasoning: false,
        }),
      ]),
    );
    await expect(
      resolveBuiltInLiveModelId({ fetchImpl, requireReasoning: true }),
    ).rejects.toBeInstanceOf(ReasoningUnavailableError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls.some(([url]) => String(url) === BUILT_IN_LIVE_ENDPOINT)).toBe(
      false,
    );
  });

  it('isolates normal discovery from reasoning discovery in either cache order', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
      catalogue([
        entry({ id: 'normal/cache-model' }),
        entry({
          id: DOCUMENTED_REASONING_MODEL,
          reasoning: true,
          supported_parameters: ['reasoning_effort'],
        }),
      ]),
    );
    await expect(resolveBuiltInLiveModelId({ fetchImpl })).resolves.toBe('normal/cache-model');
    await expect(resolveBuiltInLiveModelId({ fetchImpl, requireReasoning: true })).resolves.toBe(
      DOCUMENTED_REASONING_MODEL,
    );
    await expect(resolveBuiltInLiveModelId({ fetchImpl, requireReasoning: true })).resolves.toBe(
      DOCUMENTED_REASONING_MODEL,
    );
    await expect(resolveBuiltInLiveModelId({ fetchImpl })).resolves.toBe('normal/cache-model');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('keeps reasoning-first cache entries from changing normal discovery', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
      catalogue([
        entry({ id: 'normal/reverse-order' }),
        entry({
          id: DOCUMENTED_REASONING_MODEL,
          reasoning: true,
          supported_parameters: ['reasoning_effort'],
        }),
      ]),
    );
    await expect(resolveBuiltInLiveModelId({ fetchImpl, requireReasoning: true })).resolves.toBe(
      DOCUMENTED_REASONING_MODEL,
    );
    await expect(resolveBuiltInLiveModelId({ fetchImpl })).resolves.toBe('normal/reverse-order');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('keeps concurrent normal and reasoning discoveries capability-isolated', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
      catalogue([
        entry({ id: 'normal/concurrent' }),
        entry({
          id: DOCUMENTED_REASONING_MODEL,
          reasoning: true,
          supported_parameters: ['reasoning_effort'],
        }),
      ]),
    );
    const [normal, reasoning] = await Promise.all([
      resolveBuiltInLiveModelId({ fetchImpl }),
      resolveBuiltInLiveModelId({ fetchImpl, requireReasoning: true }),
    ]);
    expect(normal).toBe('normal/concurrent');
    expect(reasoning).toBe(DOCUMENTED_REASONING_MODEL);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not let a cached reasoning discovery failure block normal discovery', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(catalogue([entry({ id: 'ordinary/only' })]))
      .mockResolvedValueOnce(catalogue([entry({ id: 'ordinary/only' })]));
    await expect(
      resolveBuiltInLiveModelId({ fetchImpl, requireReasoning: true }),
    ).rejects.toBeInstanceOf(ReasoningUnavailableError);
    await expect(resolveBuiltInLiveModelId({ fetchImpl })).resolves.toBe('ordinary/only');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('reads streaming from the dedicated supports_streaming field, not supported_parameters', () => {
    // Realistic Pollinations catalogue entries: `supported_parameters` is
    // omitted for community models and only lists honored controls, while
    // `supports_streaming` is the authoritative streaming flag.
    const streaming = parseBuiltInLiveModel(
      entry({ id: 'pollinations/openai', supports_streaming: true }),
    );
    expect(streaming).not.toBeNull();
    expect(streaming?.supportsStreaming).toBe(true);

    // `['temperature']` with `supports_streaming: true` is a valid streaming
    // model even though `stream` never appears in `supported_parameters`.
    const temperatureOnly = parseBuiltInLiveModel(
      entry({
        id: 'community/acme-chat',
        supported_parameters: ['temperature'],
        supports_streaming: true,
      }),
    );
    expect(temperatureOnly).not.toBeNull();
    expect(temperatureOnly?.supportsStreaming).toBe(true);

    // `false` means the whole answer is buffered: unusable for token streaming.
    expect(
      parseBuiltInLiveModel(
        entry({
          id: 'ovhcloud/qwen3guard-8b',
          supported_parameters: ['temperature'],
          supports_streaming: false,
        }),
      ),
    ).toBeNull();

    // Omitted means the model streams (Pollinations documents the field as
    // omitted when streaming works).
    const omitted = entry({ id: 'pollinations/streams-by-default' });
    delete (omitted as Record<string, unknown>).supports_streaming;
    const parsed = parseBuiltInLiveModel(omitted);
    expect(parsed).not.toBeNull();
    expect(parsed?.supportsStreaming).toBe(true);
  });

  it('requires documented high effort plus verified health, not just the reasoning_effort parameter', () => {
    const eligible = (overrides: Record<string, unknown> = {}) =>
      entry({
        id: DOCUMENTED_REASONING_MODEL,
        capabilities: ['tool_calling', 'reasoning'],
        reasoning: true,
        supported_parameters: ['reasoning_effort'],
        health: { status: 'healthy' },
        ...overrides,
      });

    // Valid reasoning metadata: documented model, healthy, streams.
    expect(
      selectBuiltInLiveModel({ data: [eligible()] }, { requireReasoning: true }),
    ).not.toBeNull();

    // Unknown health metadata is not confirmed health.
    expect(
      selectBuiltInLiveModel(
        { data: [eligible({ health: undefined })] },
        { requireReasoning: true },
      ),
    ).toBeNull();
    // ...and it stays unknown rather than being reported as healthy.
    const unverified = parseBuiltInLiveModel(eligible({ health: undefined }));
    expect(unverified?.healthStatus).toBe('unknown');
    expect(unverified?.healthVerified).toBe(false);
    expect(unverified?.healthy).toBe(true);

    // An undocumented model never gets a reasoning lane from parameter presence.
    expect(
      selectBuiltInLiveModel(
        { data: [eligible({ id: 'unknown/vendor-model' })] },
        { requireReasoning: true },
      ),
    ).toBeNull();

    // Missing reasoning advertising or the parameter itself also fails closed.
    expect(
      selectBuiltInLiveModel(
        { data: [eligible({ capabilities: ['tool_calling'], reasoning: undefined })] },
        { requireReasoning: true },
      ),
    ).toBeNull();
    expect(
      selectBuiltInLiveModel(
        { data: [eligible({ supported_parameters: ['temperature'] })] },
        { requireReasoning: true },
      ),
    ).toBeNull();
    // A buffered model is never eligible for a streamed reasoning lane.
    expect(
      selectBuiltInLiveModel(
        { data: [eligible({ supports_streaming: false })] },
        { requireReasoning: true },
      ),
    ).toBeNull();
  });

  it('only treats the documented model list as verified for high effort', () => {
    expect(supportsDocumentedHighReasoningEffort('openai/gpt-5.4-nano')).toBe(true);
    expect(supportsDocumentedHighReasoningEffort('openai/gpt-oss-20b')).toBe(true);
    expect(supportsDocumentedHighReasoningEffort('anthropic/claude-sonnet-4.6')).toBe(false);
    expect(supportsDocumentedHighReasoningEffort('')).toBe(false);
  });

  it('sends reasoning_effort high only for a verified catalogue model', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      if (String(input) === BUILT_IN_LIVE_MODELS_ENDPOINT) {
        return catalogue([
          entry({ id: 'ordinary/first' }),
          entry({
            id: DOCUMENTED_REASONING_MODEL,
            reasoning: true,
            supported_parameters: ['reasoning_effort'],
          }),
        ]);
      }
      return Response.json({ choices: [{ message: { content: 'ok' } }] });
    });
    await collect(
      streamBuiltInFreeProvider([{ role: 'user', content: 'Prove this.' }], '', undefined, {
        fetchImpl,
        reasoningEffort: 'high',
      }),
    );
    const chat = fetchImpl.mock.calls.find(([url]) => String(url) === BUILT_IN_LIVE_ENDPOINT)!;
    expect(JSON.parse(String(chat[1]?.body))).toMatchObject({
      model: DOCUMENTED_REASONING_MODEL,
      reasoning_effort: 'high',
    });
  });
});

describe('built-in live authentication', () => {
  it('constructs the Bearer header from the server-only POLLINATIONS_API_KEY', async () => {
    vi.stubEnv('POLLINATIONS_API_KEY', 'sk-pollinations-server-key-4242');
    expect(builtInLiveApiKey()).toBe('sk-pollinations-server-key-4242');
    expect(builtInLiveAuthHeaders()).toEqual({
      Authorization: 'Bearer sk-pollinations-server-key-4242',
    });

    const routingFetch = vi.fn<typeof fetch>(async (input) => {
      if (String(input) === BUILT_IN_LIVE_MODELS_ENDPOINT) {
        return catalogue([entry({ id: 'auth/model-1' })]);
      }
      return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    await collect(
      streamBuiltInFreeProvider([{ role: 'user', content: 'Hi' }], 'Be brief.', undefined, {
        fetchImpl: routingFetch,
      }),
    );
    const discoveryCall = routingFetch.mock.calls.find(
      ([url]) => String(url) === BUILT_IN_LIVE_MODELS_ENDPOINT,
    )!;
    const chatCall = routingFetch.mock.calls.find(
      ([url]) => String(url) === BUILT_IN_LIVE_ENDPOINT,
    )!;
    expect(new Headers(discoveryCall[1]?.headers).get('authorization')).toBe(
      'Bearer sk-pollinations-server-key-4242',
    );
    expect(new Headers(chatCall[1]?.headers).get('authorization')).toBe(
      'Bearer sk-pollinations-server-key-4242',
    );
  });

  it('sends no authorization header when the key is missing, without crashing', async () => {
    expect(builtInLiveApiKey()).toBeUndefined();
    expect(builtInLiveAuthHeaders()).toEqual({});
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(catalogue([entry({ id: 'anon/model-1' })]));
    await expect(resolveBuiltInLiveModelId({ fetchImpl })).resolves.toBe('anon/model-1');
    const headers = new Headers(fetchImpl.mock.calls[0]![1]?.headers);
    expect(headers.get('authorization')).toBeNull();
  });

  it('never forwards an inbound credential and never leaks the key upstream or into errors', async () => {
    vi.stubEnv('POLLINATIONS_API_KEY', 'sk-pollinations-server-key-9999');
    const routingFetch = vi.fn<typeof fetch>(async (input) => {
      if (String(input) === BUILT_IN_LIVE_MODELS_ENDPOINT) {
        return catalogue([entry({ id: 'safe/model-1' })]);
      }
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    // The stale inbound `Authorization`/`x-kavora-api-key` must be dropped and
    // replaced by exactly the server-side Bearer token.
    const staleHeaders = new Headers({
      authorization: 'Bearer sk-attacker-key',
      'x-kavora-api-key': 'sk-attacker-byok',
    });
    const chunks = await collect(
      streamBuiltInFreeProvider([{ role: 'user', content: 'Hi' }], '', undefined, {
        fetchImpl: routingFetch,
        headers: staleHeaders,
      }),
    );
    expect(chunks.join('')).toBe('ok');
    const chatCall = routingFetch.mock.calls.find(
      ([url]) => String(url) === BUILT_IN_LIVE_ENDPOINT,
    )!;
    const outbound = new Headers(chatCall[1]?.headers);
    expect(outbound.get('authorization')).toBe('Bearer sk-pollinations-server-key-9999');
    expect(String(chatCall[1]?.body ?? '')).not.toContain('sk-pollinations-server-key-9999');
    expect(outbound.get('x-kavora-api-key')).toBeNull();

    // A failed discovery reports a safe message that contains no secret material.
    resetBuiltInLiveModelCache();
    const failing = vi.fn<typeof fetch>().mockResolvedValue(new Response('nope', { status: 500 }));
    const error = await resolveBuiltInLiveModelId({ fetchImpl: failing }).catch((e: unknown) => e);
    expect(String(error)).not.toContain('sk-pollinations-server-key-9999');
    expect(String(error)).not.toContain('sk-attacker-key');
    expect(String(error)).toContain('temporarily unavailable');
  });

  it('prefers verified reasoning-capable models when preferReasoning is true', () => {
    const picked = selectBuiltInLiveModel(
      {
        data: [
          entry({ id: 'fast/no-reasoning', reasoning: false }),
          entry({
            id: DOCUMENTED_REASONING_MODEL,
            reasoning: true,
            supported_parameters: ['reasoning_effort'],
          }),
        ],
      },
      { preferReasoning: true },
    );
    expect(picked?.id).toBe(DOCUMENTED_REASONING_MODEL);
    expect(picked?.reasoning).toBe(true);
    expect(picked?.supportsReasoningEffort).toBe(true);
  });
});
