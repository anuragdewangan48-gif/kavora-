// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getEngineMode, resolveProviderChain } from '@/lib/ai/engine';
import {
  preferredServerProvider,
  providers,
  ReasoningUnavailableError,
  streamProvider,
  supportsDocumentedReasoning,
  supportsDocumentedVision,
} from '@/lib/ai/provider-client';
import { planSpeed } from '@/lib/ai/speed-router';
import { MODELS } from '@/lib/models';
import type { ValidatedChatRequest } from '@/lib/ai/validation';

/** The gateway contract the deployment configures: base URL, key env, model id. */
const GATEWAY_BASE = 'https://api.orcarouter.ai/v1';
const GATEWAY_MODEL = 'z-ai/glm-5.3';
const GATEWAY_VISION_MODEL = 'z-ai/glm-5.4';
const GATEWAY_FAST_MODEL = 'deepseek/deepseek-v4.1-flash-1017';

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

describe('OrcaRouter gateway registration', () => {
  it('is an OpenAI-compatible provider with a server-only key variable', () => {
    expect(providers.tokenrouter.base).toBe(GATEWAY_BASE);
    expect(providers.tokenrouter.env).toBe('TOKENROUTER_API_KEY');
    expect(providers.tokenrouter.models).toContain(GATEWAY_MODEL);
  });

  it('leads with the gateway model ids that OrcaRouter actually serves', () => {
    expect(providers.tokenrouter.models.slice(0, 3)).toEqual([
      GATEWAY_MODEL,
      GATEWAY_VISION_MODEL,
      GATEWAY_FAST_MODEL,
    ]);
    const byId = new Map(GATEWAY_MODELS.map((model) => [model.id, model.apiModelId]));
    expect(byId.get('glm-5.3')).toBe(GATEWAY_MODEL);
    // Every gateway picker entry must name a model OrcaRouter serves, so a
    // selection can never 404 on an unknown id.
    const servedByOrcaRouter = new Set([
      'z-ai/glm-5.3',
      'z-ai/glm-5.4',
      'openai/gpt-5.1',
      'openai/gpt-5-nano',
      'qwen/qwen3.8-max',
      'google/gemma-4-26b-a4b-it',
      'orcarouter/free',
    ]);
    for (const model of GATEWAY_MODELS) {
      expect(servedByOrcaRouter.has(model.apiModelId)).toBe(true);
      // No OpenRouter `:free` route suffix is ever sent to the gateway.
      expect(model.apiModelId).not.toContain(':free');
    }
  });

  it('declares documented reasoning and vision only for the models that support them', () => {
    expect(supportsDocumentedReasoning('tokenrouter', GATEWAY_MODEL)).toBe(true);
    expect(supportsDocumentedVision('tokenrouter', GATEWAY_VISION_MODEL)).toBe(true);
    // GLM 5.3 is text-only, and the DeepSeek/auto lanes document neither.
    expect(supportsDocumentedVision('tokenrouter', GATEWAY_MODEL)).toBe(false);
    expect(supportsDocumentedReasoning('tokenrouter', GATEWAY_FAST_MODEL)).toBe(false);
    expect(supportsDocumentedVision('tokenrouter', GATEWAY_FAST_MODEL)).toBe(false);
    expect(supportsDocumentedReasoning('tokenrouter', 'orcarouter/auto')).toBe(false);
  });
});

describe('The gateway leads automatic routing', () => {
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
    expect(chainFor('kavora', FAST_PROMPT)[0]?.model).toBe(GATEWAY_FAST_MODEL);
    expect(chainFor('kavora-light', DEEP_PROMPT)[0]?.model).toBe(GATEWAY_FAST_MODEL);
  });
});

describe('Gateway wire requests', () => {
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

  it('asks for high reasoning with the gateway’s documented fields on GLM 5.3 only', async () => {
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

    const body = JSON.parse(String(upstream.mock.calls[0]?.[1]?.body));
    expect(body).toMatchObject({ reasoning_effort: 'high', include_reasoning: false });
    // The OpenRouter-style `reasoning` object is not OrcaRouter's shape.
    expect(body).not.toHaveProperty('reasoning');
  });

  it('never forwards GLM 5.3 reasoning fields to another gateway model', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      sse(['{"choices":[{"delta":{"content":"ok"}}]}', '[DONE]']),
    );

    // A non-GLM gateway model has no documented reasoning contract, so Deep
    // Reasoning fails closed instead of inheriting GLM 5.3's fields — and
    // nothing is sent upstream.
    const drain = async () => {
      for await (const chunk of streamProvider(
        { provider: 'tokenrouter', apiKey: 'tokenrouter-key', model: GATEWAY_FAST_MODEL },
        [{ role: 'user', content: 'Prove it.' }],
        undefined,
        { fetchImpl: upstream, extendedThinking: true },
      )) {
        void chunk;
      }
    };

    await expect(drain()).rejects.toBeInstanceOf(ReasoningUnavailableError);
    expect(upstream).not.toHaveBeenCalled();
  });
});
