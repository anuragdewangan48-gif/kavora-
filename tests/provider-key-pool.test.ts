// @vitest-environment node
/**
 * Provider key pools.
 *
 * The failure this pins: a single free-tier key hitting HTTP 429 ended the
 * turn with "quota reached" even when the deployment held another key for the
 * same provider. Extra keys now become extra lanes, in order, without ever
 * changing the model the user selected.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveProviderChain } from '@/lib/ai/engine';
import { providerApiKeys, providers, type Provider } from '@/lib/ai/provider-client';
import { planSpeed } from '@/lib/ai/speed-router';
import type { ModelId } from '@/lib/ai/types';
import type { ValidatedChatRequest } from '@/lib/ai/validation';

type Request = ValidatedChatRequest & { pinSelectedModel?: boolean };

function request(modelId: ModelId, pinSelectedModel: boolean): Request {
  return {
    messages: [{ role: 'user', content: 'Hello there.' }],
    modelId,
    extendedThinking: false,
    pinSelectedModel,
  };
}

function speedPlan(input: Request) {
  return planSpeed({
    messages: input.messages,
    extendedThinking: input.extendedThinking,
    modelId: input.modelId,
    webSearch: Boolean(input.webSearch),
    hasAttachments: Boolean(input.attachments?.length),
  });
}

beforeEach(() => {
  for (const provider of Object.values(providers)) vi.stubEnv(provider.env, '');
  vi.stubEnv('KAVORA_SERVER_PROVIDERS', 'on');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('providerApiKeys', () => {
  it('reads a comma/space separated pool plus numbered aliases, deduplicated in order', () => {
    vi.stubEnv('OPENROUTER_API_KEY', ' key-a, key-b  key-c ');
    vi.stubEnv('OPENROUTER_API_KEY_2', 'key-d');
    vi.stubEnv('OPENROUTER_API_KEY_3', 'key-a');
    expect(providerApiKeys('OPENROUTER_API_KEY')).toEqual(['key-a', 'key-b', 'key-c', 'key-d']);
  });

  it('returns an empty list when the provider has no configured key', () => {
    expect(providerApiKeys('GEMINI_API_KEY')).toEqual([]);
  });
});

describe('key pools as failover lanes', () => {
  it('keeps the pinned model and rotates only the credential', () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'openrouter-key-a');
    vi.stubEnv('OPENROUTER_API_KEY_2', 'openrouter-key-b');
    const input = request('glm-5.3', true);

    expect(resolveProviderChain(input, speedPlan(input), true)).toEqual([
      { provider: 'openrouter', apiKey: 'openrouter-key-a', model: 'z-ai/glm-5.3:free' },
      { provider: 'openrouter', apiKey: 'openrouter-key-b', model: 'z-ai/glm-5.3:free' },
    ]);
  });

  it('gives every key of an automatic chain its own lane', () => {
    vi.stubEnv('GROQ_API_KEY', 'groq-key-a,groq-key-b');
    vi.stubEnv('GEMINI_API_KEY', 'gemini-key-a');
    const input = request('kavora', false);

    const chain = resolveProviderChain(input, speedPlan(input), true);
    expect(chain).toHaveLength(3);
    expect(chain.filter((lane) => lane.provider === 'groq').map((lane) => lane.apiKey)).toEqual([
      'groq-key-a',
      'groq-key-b',
    ]);
    expect(chain.filter((lane) => lane.provider === 'gemini')).toHaveLength(1);
  });

  it('never invents a lane for an unconfigured provider', () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'openrouter-key-a');
    vi.stubEnv('GEMINI_API_KEY', '');
    const input = request('kavora-light', false);

    const chain: Provider[] = resolveProviderChain(input, speedPlan(input), true).map(
      (lane) => lane.provider,
    );
    expect(chain).not.toContain('gemini');
  });
});
