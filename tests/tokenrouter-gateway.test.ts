// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getEngineMode, resolveProviderChain } from '@/lib/ai/engine';
import {
  preferredServerProvider,
  providers,
  streamProvider,
  supportsDocumentedReasoning,
  supportsDocumentedVision,
} from '@/lib/ai/provider-client';
import { planSpeed } from '@/lib/ai/speed-router';
import { MODELS } from '@/lib/models';
import type { ValidatedChatRequest } from '@/lib/ai/validation';

/** The gateway contract the deployment configures: base URL, key env, model id. */
const GATEWAY_BASE = 'https://api.tokenrouter.com/v1';
const GATEWAY_MODEL = 'z-ai/glm-5.3';

const GATEWAY_MODELS = MODELS.filter((model) => model.provider === 'tokenrouter');

beforeEach(() => {
  for (const provider of Object.values(providers)) {
    vi.stubEnv(provider.env, '');
    for (let index = 2; index <= 5; index += 1) vi.stubEnv(`${provider.env}_${index}`, '');
  }
  vi.stubEnv('KAVORA_SERVER_PROVIDERS', 'on');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Token Router gateway registration', () => {
  it('is an OpenAI-compatible provider with a server-only key variable', () => {
    expect(providers.tokenrouter.base).toBe(GATEWAY_BASE);
    expect(providers.tokenrouter.env).toBe('TOKENROUTER_API_KEY');
    expect(providers.tokenrouter.models).toContain(GATEWAY_MODEL);
  });

  it('serves the flagship catalogue models with their published gateway ids', () => {
    const byId = new Map(GATEWAY_MODELS.map((model) => [model.id, model.apiModelId]));
    expect(byId.get('glm-5.3')).toBe(GATEWAY_MODEL);
    expect(byId.get('nemotron-3-ultra')).toBe('nvidia/nemotron-3-ultra-550b-a55b');
    expect(byId.get('nemotron-3.5-super-vl')).toBe('nvidia/nemotron-3.5-super-vl');
    expect(byId.get('nemotron-3.5-lightning')).toBe('nvidia/nemotron-3.5-lightning');
    // No `:free` route suffix is ever sent to the gateway.
    for (const model of GATEWAY_MODELS) expect(model.apiModelId).not.toContain(':free');
  });

  it('declares documented reasoning and vision only for the models that support them', () => {
    expect(supportsDocumentedReasoning('tokenrouter', GATEWAY_MODEL)).toBe(true);
    expect(supportsDocumentedVision('tokenrouter', 'nvidia/nemotron-3.5-super-vl')).toBe(true);
    expect(supportsDocumentedVision('tokenrouter', 'nvidia/nemotron-3.5-lightning')).toBe(false);
    expect(supportsDocumentedReasoning('tokenrouter', 'recursive/flint-v1.1')).toBe(false);
  });
});

describe('Token Router leads automatic routing', () => {
  it('is the preferred server provider when its key is configured', () => {
    vi.stubEnv('GROQ_API_KEY', 'groq-key');
    vi.stubEnv('TOKENROUTER_API_KEY', 'tokenrouter-key');
    expect(preferredServerProvider()).toBe('tokenrouter');
  });

  it('never claims a configured primary that has no key', () => {
    vi.stubEnv('KAVORA_PRIMARY_PROVIDER', 'anthropic');
    vi.stubEnv('TOKENROUTER_API_KEY', 'tokenrouter-key');
    expect(preferredServerProvider()).toBe('tokenrouter');
    expect(preferredServerProvider({ KAVORA_PRIMARY_PROVIDER: 'anthropic' })).toBeUndefined();
  });

  it('honours an explicit KAVORA_PRIMARY_PROVIDER override', () => {
    vi.stubEnv('KAVORA_PRIMARY_PROVIDER', 'groq');
    vi.stubEnv('GROQ_API_KEY', 'groq-key');
    vi.stubEnv('TOKENROUTER_API_KEY', 'tokenrouter-key');
    expect(preferredServerProvider()).toBe('groq');
  });

  it('reports a live engine from the gateway key alone', () => {
    vi.stubEnv('TOKENROUTER_API_KEY', 'tokenrouter-key');
    expect(getEngineMode()).toBe('live');
  });

  const FAST_PROMPT = 'Hello there.';
  const DEEP_PROMPT =
    'Analyze the trade-offs and design of a distributed caching layer, then explain the step-by-step reasoning behind the architectural decision in detail.';

  function chainFor(modelId: 'kavora' | 'kavora-pro' | 'kavora-light', content: string) {
    const request = { messages: [{ role: 'user', content }], modelId } as ValidatedChatRequest;
    const plan = planSpeed({
      messages: request.messages,
      extendedThinking: false,
      modelId,
      webSearch: false,
      hasAttachments: false,
    });
    return resolveProviderChain(request, plan, true);
  }

  it('answers every automatic profile from the gateway before any vendor lane', () => {
    vi.stubEnv('TOKENROUTER_API_KEY', 'tokenrouter-key');
    vi.stubEnv('GROQ_API_KEY', 'groq-key');
    vi.stubEnv('GEMINI_API_KEY', 'gemini-key');

    for (const modelId of ['kavora', 'kavora-pro', 'kavora-light'] as const) {
      for (const content of [FAST_PROMPT, DEEP_PROMPT]) {
        const chain = chainFor(modelId, content);
        expect(chain[0]).toMatchObject({ provider: 'tokenrouter', apiKey: 'tokenrouter-key' });
        expect(chain.filter((lane) => lane.provider === 'tokenrouter')).toHaveLength(1);
      }
    }
  });

  it('uses the flagship reasoner for quality turns and the low-latency lane for quick ones', () => {
    vi.stubEnv('TOKENROUTER_API_KEY', 'tokenrouter-key');

    expect(chainFor('kavora', DEEP_PROMPT)[0]?.model).toBe(GATEWAY_MODEL);
    expect(chainFor('kavora-pro', DEEP_PROMPT)[0]?.model).toBe(GATEWAY_MODEL);
    expect(chainFor('kavora', FAST_PROMPT)[0]?.model).toBe('nvidia/nemotron-3.5-lightning');
    expect(chainFor('kavora-light', DEEP_PROMPT)[0]?.model).toBe(
      'nvidia/nemotron-3.5-lightning',
    );
  });
});

describe('Token Router wire requests', () => {
  const sse = (frames: string[]) =>
    new Response(frames.map((frame) => `data: ${frame}\n\n`).join(''), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });

  it('streams from the gateway with a bearer key and the published model id', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      sse(['{"choices":[{"delta":{"content":"Hi"}}]}', '[DONE]']),
    );

    let text = '';
    for await (const chunk of streamProvider(
      { provider: 'tokenrouter', apiKey: 'tokenrouter-key', model: GATEWAY_MODEL },
      [{ role: 'user', content: 'Hello there.' }],
      undefined,
      { fetchImpl: upstream },
    )) {
      text += chunk;
    }

    expect(text).toBe('Hi');
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe(`${GATEWAY_BASE}/chat/completions`);
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      'Bearer tokenrouter-key',
    );
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: GATEWAY_MODEL,
      stream: true,
    });
  });

  it('asks for high reasoning only on the documented reasoning families', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      sse(['{"choices":[{"delta":{"content":"ok"}}]}', '[DONE]']),
    );

    for await (const chunk of streamProvider(
      { provider: 'tokenrouter', apiKey: 'tokenrouter-key', model: GATEWAY_MODEL },
      [{ role: 'user', content: 'Prove it.' }],
      undefined,
      { fetchImpl: upstream, extendedThinking: true },
    )) {
      void chunk; // Drain the stream; the request body is what this test checks.
    }

    expect(JSON.parse(String(upstream.mock.calls[0]?.[1]?.body))).toMatchObject({
      reasoning: { effort: 'high', exclude: true },
    });
  });
});
