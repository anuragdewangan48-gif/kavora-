// @vitest-environment node
/**
 * Gateway failures that a retry can never fix must not render as the
 * dead-end "temporarily unavailable. Try again shortly." card.
 *
 * OrcaRouter's documented error catalogue (docs.orcarouter.ai/operations/errors)
 * distinguishes out-of-credits (402), announced-but-not-live (425), and
 * account-scoped model access (`model_not_found` as 503, `model_price_error`
 * as 400) from a genuinely transient outage (502/503). This pins the mapping
 * from those documented conditions to the precise, actionable cards.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChatStream } from '@/lib/ai/engine';
import { providers } from '@/lib/ai/provider-client';
import type { ValidatedChatRequest } from '@/lib/ai/validation';

type PinnedRequest = ValidatedChatRequest & { pinSelectedModel?: boolean };

function pinnedRequest(modelId: 'glm-5.3'): PinnedRequest {
  return {
    messages: [{ role: 'user', content: 'Hello there.' }],
    modelId,
    extendedThinking: false,
    pinSelectedModel: true,
  };
}

async function drain(stream: ReadableStream<Uint8Array>) {
  const raw = await new Response(stream).text();
  return raw
    .split(/\r?\n\r?\n/)
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice(6)) as Record<string, unknown>);
}

function envelope(status: number, error: Record<string, unknown>) {
  return new Response(JSON.stringify({ error }), { status });
}

beforeEach(() => {
  for (const provider of Object.values(providers)) vi.stubEnv(provider.env, '');
  vi.stubEnv('TOKENROUTER_API_KEY', 'sk-orca-test-key-0001');
  vi.stubEnv('KAVORA_SERVER_PROVIDERS', 'on');
  vi.stubEnv('KAVORA_KIR', 'on');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function runPinnedGlm(upstream: typeof fetch) {
  return drain(
    createChatStream(pinnedRequest('glm-5.3'), {
      fetchImpl: upstream,
      headers: new Headers({ 'x-kavora-default-live': 'true' }),
      intelligenceRuntime: true,
    }),
  );
}

describe('documented gateway failures are surfaced as actionable cards', () => {
  it('maps 402 out-of-credits to a credits card, never "temporarily unavailable"', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      envelope(402, {
        message: 'The workspace is out of credits.',
        type: 'orcarouter_api_error',
        code: 'insufficient_user_quota',
      }),
    );
    const events = await runPinnedGlm(upstream);
    expect(events).toEqual([
      {
        type: 'error',
        code: 'provider_quota',
        message:
          "GLM 5.3 can't answer right now: OrcaRouter has no credits left for this request. Choose a free model, or add credits.",
      },
      { type: 'done' },
    ]);
  });

  it('maps 503 model_not_found to the model card, not the outage card', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      envelope(503, {
        message: 'This model is not available for your account.',
        type: 'orcarouter_api_error',
        code: 'model_not_found',
      }),
    );
    const events = await runPinnedGlm(upstream);
    expect(events).toEqual([
      {
        type: 'error',
        code: 'provider_model',
        message: 'The model z-ai/glm-5.3 is not available for this account.',
      },
      { type: 'done' },
    ]);
  });

  it('maps 425 announced-but-not-live to the model card with the fix in the copy', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      envelope(425, {
        message: 'The model is announced but not live yet.',
        type: 'orcarouter_api_error',
        code: 'model_not_yet_available',
      }),
    );
    const events = await runPinnedGlm(upstream);
    expect(events).toEqual([
      {
        type: 'error',
        code: 'provider_model',
        message: 'GLM 5.3 is not live yet on OrcaRouter. Choose another model and try again.',
      },
      { type: 'done' },
    ]);
  });

  it('maps 400 model_price_error to the model card', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      envelope(400, {
        message: 'Pricing for this model is not set up.',
        type: 'orcarouter_api_error',
        code: 'model_price_error',
      }),
    );
    const events = await runPinnedGlm(upstream);
    expect(events).toEqual([
      {
        type: 'error',
        code: 'provider_model',
        message: 'GLM 5.3 is not available for this account on OrcaRouter. Choose another model.',
      },
      { type: 'done' },
    ]);
  });

  it('keeps the transient outage card for a plain 502 upstream failure', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      envelope(502, {
        message: 'All upstream providers failed.',
        type: 'upstream_error',
        code: '',
      }),
    );
    const events = await runPinnedGlm(upstream);
    expect(events).toEqual([
      {
        type: 'error',
        code: 'provider_unavailable',
        message: 'OrcaRouter is temporarily unavailable. Try again shortly.',
      },
      { type: 'done' },
    ]);
    // A fast-tier turn passes `noRetry`, so the typed failure surfaces without
    // a second upstream call.
    expect(upstream.mock.calls.length).toBe(1);
  });

  it('keeps a bare 503 without a typed code on the transient outage card', async () => {
    const upstream = vi.fn<typeof fetch>(
      async () => new Response('upstream is restarting', { status: 503 }),
    );
    const events = await runPinnedGlm(upstream);
    expect(events).toEqual([
      {
        type: 'error',
        code: 'provider_unavailable',
        message: 'OrcaRouter is temporarily unavailable. Try again shortly.',
      },
      { type: 'done' },
    ]);
  });

  it('never lets the upstream message or body leak into the surfaced error', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      envelope(402, {
        message: 'secret upstream detail',
        type: 'orcarouter_api_error',
        code: 'insufficient_user_quota',
      }),
    );
    const events = await runPinnedGlm(upstream);
    const failure = events.find((event) => event.type === 'error');
    expect(String(failure?.message)).not.toContain('secret upstream detail');
  });
});
