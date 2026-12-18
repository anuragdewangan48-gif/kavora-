// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChatStream, resolveProviderChain } from '@/lib/ai/engine';
import { decideTurn } from '@/lib/ai/kir/runtime';
import type { KirTurnInput } from '@/lib/ai/kir/contracts';
import { findModelCapability } from '@/lib/ai/kir/registry';
import { routePrompt } from '@/lib/ai/model-router';
import { planSpeed } from '@/lib/ai/speed-router';
import { providers, type Provider } from '@/lib/ai/provider-client';
import type { ModelId } from '@/lib/ai/types';
import { validateChatRequest, type ValidatedChatRequest } from '@/lib/ai/validation';
import { MODELS } from '@/lib/models';

const MODEL_CASES = [
  ['glm-5.3', 'openrouter', 'z-ai/glm-5.3:free'],
  ['nemotron-3-ultra', 'openrouter', 'nvidia/nemotron-3-ultra-550b-a55b:free'],
  ['gpt-oss-120b', 'groq', 'openai/gpt-oss-120b'],
  ['gemini-3.8-flash', 'gemini', 'gemini-3.8-flash'],
  ['nemotron-3.5-super-vl', 'openrouter', 'nvidia/nemotron-3.5-super-vl:free'],
  ['gpt-oss-20b', 'groq', 'openai/gpt-oss-20b'],
  ['gemini-3.6-flash', 'gemini', 'gemini-3.6-flash'],
  ['gemini-3.5-flash-lite', 'gemini', 'gemini-3.5-flash-lite'],
  ['nemotron-3.5-lightning', 'openrouter', 'nvidia/nemotron-3.5-lightning:free'],
  ['qwen-3.8-27b', 'groq', 'qwen/qwen3.8-27b'],
  ['flint-1.1', 'openrouter', 'recursive/flint-v1.1:free'],
  ['gemma-4-31b', 'openrouter', 'google/gemma-4-31b-it:free'],
  ['llama-3.3-70b', 'groq', 'llama-3.3-70b-versatile'],
  ['openrouter-auto-free', 'openrouter', 'openrouter/free'],
] as const satisfies readonly (readonly [ModelId, Provider, string])[];

type PinnedRequest = ValidatedChatRequest & { pinSelectedModel?: boolean };

function pinnedRequest(modelId: ModelId): PinnedRequest {
  return {
    messages: [{ role: 'user', content: 'Hello there.' }],
    modelId,
    extendedThinking: false,
    pinSelectedModel: true,
  };
}

function speedPlan(request: PinnedRequest) {
  return planSpeed({
    messages: request.messages,
    extendedThinking: request.extendedThinking,
    modelId: request.modelId,
    webSearch: Boolean(request.webSearch),
    hasAttachments: Boolean(request.attachments?.length),
  });
}

async function drain(stream: ReadableStream<Uint8Array>) {
  const raw = await new Response(stream).text();
  return raw
    .split(/\r?\n\r?\n/)
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice(6)) as Record<string, unknown>);
}

beforeEach(() => {
  for (const provider of Object.values(providers)) vi.stubEnv(provider.env, '');
  vi.stubEnv('KAVORA_SERVER_PROVIDERS', 'on');
  vi.stubEnv('KAVORA_KIR', 'on');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('visible model selections are exact and real-provider only', () => {
  it('marks a picker model as pinned only when the request explicitly names it', () => {
    const explicit = validateChatRequest({
      messages: [{ role: 'user', content: 'Hello' }],
      modelId: 'glm-5.3',
    });
    const omitted = validateChatRequest({ messages: [{ role: 'user', content: 'Hello' }] });

    expect(explicit).toMatchObject({
      success: true,
      data: { modelId: 'glm-5.3', pinSelectedModel: true },
    });
    expect(omitted).toMatchObject({
      success: true,
      data: { pinSelectedModel: false },
    });
  });

  it.each(MODEL_CASES)('resolves %s to only its displayed upstream model', (id, provider, apiModelId) => {
    for (const name of Object.keys(providers) as Provider[]) {
      vi.stubEnv(providers[name].env, `${name}-test-key-0001`);
    }
    const request = pinnedRequest(id);

    expect(resolveProviderChain(request, speedPlan(request), true)).toEqual([
      { provider, apiKey: `${provider}-test-key-0001`, model: apiModelId },
    ]);
  });

  it('rejects deprecated or unknown explicit models instead of substituting the default', () => {
    for (const modelId of ['gemini-3.5-flash', 'not-a-real-model']) {
      const result = validateChatRequest({
        messages: [{ role: 'user', content: 'Hello' }],
        modelId,
      });
      expect(result).toMatchObject({
        success: false,
        errors: [expect.objectContaining({ path: 'modelId', code: 'invalid_model' })],
      });
    }
    expect(MODELS.map((model) => model.id as string)).not.toContain('gemini-3.5-flash');
  });

  it('does not substitute another configured provider when the GLM key is absent', () => {
    vi.stubEnv('GROQ_API_KEY', 'groq-test-key-0001');
    vi.stubEnv('GEMINI_API_KEY', 'gemini-test-key-0001');
    const request = pinnedRequest('glm-5.3');

    expect(resolveProviderChain(request, speedPlan(request), true)).toEqual([]);
  });

  it('rejects a conflicting provider hint instead of using the selected server key', () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'openrouter-test-key-0001');
    vi.stubEnv('GEMINI_API_KEY', 'gemini-test-key-0001');
    const request: PinnedRequest = {
      ...pinnedRequest('glm-5.3'),
      providerConfig: { provider: 'gemini' },
    };

    expect(resolveProviderChain(request, speedPlan(request), true)).toEqual([]);
  });

  it.each(['kavora', 'kavora-pro', 'kavora-light'] as const)(
    'keeps %s on an automatic multi-provider failover chain',
    (modelId) => {
      vi.stubEnv('GROQ_API_KEY', 'groq-test-key-0001');
      vi.stubEnv('GEMINI_API_KEY', 'gemini-test-key-0001');
      const request: PinnedRequest = { ...pinnedRequest(modelId), pinSelectedModel: false };

      const chain = resolveProviderChain(request, speedPlan(request), true);
      expect(chain).toHaveLength(2);
      expect(new Set(chain.map((lane) => lane.provider))).toEqual(new Set(['groq', 'gemini']));
    },
  );

  it('checks BYOK vision per upstream model instead of banning Groq wholesale', () => {
    const base: PinnedRequest = {
      ...pinnedRequest('kavora'),
      pinSelectedModel: false,
      attachments: [
        {
          id: 'image-1',
          name: 'pixel.png',
          mimeType: 'image/png',
          size: 8,
          kind: 'image',
          imageDataUrl: 'data:image/png;base64,aGVsbG8=',
          provenance: [],
        },
      ],
    };
    const qwen: PinnedRequest = {
      ...base,
      providerConfig: {
        provider: 'groq',
        apiKey: 'groq-test-key-0001',
        upstreamModel: 'qwen/qwen3.8-27b',
      },
    };
    expect(resolveProviderChain(qwen, speedPlan(qwen), false)).toEqual([
      {
        provider: 'groq',
        apiKey: 'groq-test-key-0001',
        model: 'qwen/qwen3.8-27b',
      },
    ]);

    const textOnly: PinnedRequest = {
      ...base,
      providerConfig: {
        provider: 'groq',
        apiKey: 'groq-test-key-0001',
        upstreamModel: 'llama-3.3-70b-versatile',
      },
    };
    expect(resolveProviderChain(textOnly, speedPlan(textOnly), false)).toEqual([]);
  });

  it('exposes every picker model to KIR under its real provider/model id', () => {
    for (const [, provider, apiModelId] of MODEL_CASES) {
      expect(findModelCapability(provider, apiModelId)).toMatchObject({
        provider,
        model: apiModelId,
      });
    }
  });

  it('pins the KIR decision and its fallback telemetry to GLM', () => {
    for (const name of Object.keys(providers) as Provider[]) {
      vi.stubEnv(providers[name].env, `${name}-test-key-0001`);
    }
    const input = {
      messages: [{ role: 'user', content: 'Hello there.' }],
      modelId: 'glm-5.3',
      extendedThinking: false,
      webSearch: false,
      hasAttachments: false,
      hasImages: false,
      hasPdf: false,
      hasConnectedAppTurn: false,
      latestUserText: 'Hello there.',
      env: (key: string) => process.env[key],
      allowServerProviders: true,
      searchConfigured: false,
      pinSelectedModel: true,
    } as KirTurnInput & { pinSelectedModel: boolean };

    const decision = decideTurn(input);
    expect(decision.route.lanes).toHaveLength(1);
    expect(decision.route.lanes[0]).toMatchObject({
      provider: 'openrouter',
      model: 'z-ai/glm-5.3:free',
    });
    expect(decision.route.allowBuiltInLane).toBe(false);
    expect(decision.telemetry.route.fallbacks).toBe(0);
  });

  it('pins speculative routing to GLM instead of using the prompt-tier router', () => {
    const env = Object.fromEntries(
      (Object.keys(providers) as Provider[]).map((name) => [
        providers[name].env,
        `${name}-test-key-0001`,
      ]),
    );

    const { decision, lanes } = routePrompt({
      prompt: 'Hello there.',
      modelId: 'glm-5.3',
      env,
    });
    expect(decision.targets).toHaveLength(1);
    expect(decision.primary).toMatchObject({
      provider: 'openrouter',
      model: 'z-ai/glm-5.3:free',
    });
    expect(lanes).toEqual([
      {
        provider: 'openrouter',
        apiKey: 'openrouter-test-key-0001',
        model: 'z-ai/glm-5.3:free',
      },
    ]);
  });
});

describe('pinned model failures are terminal', () => {
  it('surfaces the selected OpenRouter auth error without calling another provider or built-in lane', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'openrouter-test-key-0001');
    vi.stubEnv('GEMINI_API_KEY', 'gemini-test-key-0001');
    vi.stubEnv('GROQ_API_KEY', 'groq-test-key-0001');
    const upstream = vi.fn<typeof fetch>(async () => new Response('denied', { status: 403 }));
    const request = pinnedRequest('glm-5.3');

    const events = await drain(
      createChatStream(request, {
        fetchImpl: upstream,
        headers: new Headers({ 'x-kavora-default-live': 'true' }),
        intelligenceRuntime: true,
      }),
    );

    expect(upstream).toHaveBeenCalledTimes(1);
    expect(String(upstream.mock.calls[0]?.[0])).toBe(
      'https://openrouter.ai/api/v1/chat/completions',
    );
    expect(JSON.parse(String(upstream.mock.calls[0]?.[1]?.body))).toMatchObject({
      model: 'z-ai/glm-5.3:free',
    });
    expect(events).toEqual([
      { type: 'error', code: 'provider_auth', message: 'OpenRouter rejected the API key.' },
      { type: 'done' },
    ]);
  });

  it('fails clearly when GLM is not configured instead of answering locally or through Groq', async () => {
    vi.stubEnv('GROQ_API_KEY', 'groq-test-key-0001');
    const upstream = vi.fn<typeof fetch>(async () =>
      new Response(
        'data: {"choices":[{"delta":{"content":"wrong model"}}]}\n\ndata: [DONE]\n\n',
        { status: 200 },
      ),
    );
    const request = pinnedRequest('glm-5.3');

    const events = await drain(
      createChatStream(request, {
        fetchImpl: upstream,
        headers: new Headers({ 'x-kavora-default-live': 'false' }),
      }),
    );

    expect(upstream).not.toHaveBeenCalled();
    expect(events).toEqual([
      {
        type: 'error',
        code: 'provider_unavailable',
        message: 'GLM 5.3 is unavailable through OpenRouter. Configure its provider key and try again; no fallback model was used.',
      },
      { type: 'done' },
    ]);
  });
});
