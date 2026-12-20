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
 *
 * A pinned GLM turn whose paid lane cannot answer — out of credits (402), a
 * startup stall, or any non-auth, non-capacity failure — additionally answers
 * from the same family's free tier (`z-ai/glm-5.3-flash-free`, $0) exactly
 * once — the user asked for a smooth GLM answer to every question even with an
 * empty wallet. Auth failures stay terminal (see explicit-model-pinning);
 * capacity (429) stays a wait-out condition (see capacity-retry).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChatStream } from '@/lib/ai/engine';
import { providers } from '@/lib/ai/provider-client';
import type { ValidatedChatRequest } from '@/lib/ai/validation';

type PinnedRequest = ValidatedChatRequest & { pinSelectedModel?: boolean };

function pinnedRequest(modelId: 'glm-5.3' | 'gpt-5.1'): PinnedRequest {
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

function sseStream(bodies: string[]) {
  return new Response(bodies.map((body) => `data: ${body}\n\n`).join(''), { status: 200 });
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
  it('answers from the same-family free tier when the paid GLM is out of credits', async () => {
    const bodies: Array<{ model?: string }> = [];
    const upstream = vi.fn<typeof fetch>(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as { model?: string });
      if (bodies.length === 1) {
        return envelope(402, {
          message: 'The workspace is out of credits.',
          type: 'orcarouter_api_error',
          code: 'insufficient_user_quota',
        });
      }
      return sseStream([
        JSON.stringify({ choices: [{ delta: { content: 'A free-tier answer.' } }] }),
        '[DONE]',
      ]);
    });
    const events = await runPinnedGlm(upstream);

    // Same-family fallback: the retry is the free GLM twin, not another vendor.
    expect(bodies.map((body) => body.model)).toEqual([
      'z-ai/glm-5.3',
      'z-ai/glm-5.3-flash-free',
    ]);
    expect(events.some((event) => event.type === 'error')).toBe(false);
    // The downgrade is disclosed in the reasoning stream before the answer.
    expect(events).toContainEqual({
      type: 'reasoning',
      notice: true,
      step: 'GLM 5.3 has no credits left on OrcaRouter right now, so this answer comes from GLM 5.3 Flash (free tier).',
    });
    const delta = events.find((event) => event.type === 'delta') as
      | { content?: string }
      | undefined;
    expect(delta?.content).toBe('A free-tier answer.');
    expect(events.at(-1)).toEqual({ type: 'done' });
  });

  it('falls back to the free tier when the paid model stalls at startup', async () => {
    let call = 0;
    const upstream = vi.fn<typeof fetch>(async () => {
      call += 1;
      if (call === 1) {
        // A startup stall surfaces as a TimeoutError from the stream watchdog.
        throw new DOMException(
          'The selected model did not start answering in time.',
          'TimeoutError',
        );
      }
      return sseStream([
        JSON.stringify({ choices: [{ delta: { content: 'Recovered on the free tier.' } }] }),
        '[DONE]',
      ]);
    });
    const events = await runPinnedGlm(upstream);

    expect(upstream.mock.calls.length).toBe(2);
    expect(events.some((event) => event.type === 'error')).toBe(false);
    expect(events).toContainEqual({
      type: 'reasoning',
      notice: true,
      step: 'GLM 5.3 is not answering in time on OrcaRouter right now, so this answer comes from GLM 5.3 Flash (free tier).',
    });
    const delta = events.find((event) => event.type === 'delta') as
      | { content?: string }
      | undefined;
    expect(delta?.content).toBe('Recovered on the free tier.');
    expect(events.at(-1)).toEqual({ type: 'done' });
  });

  it('keeps Deep Reasoning on the free-tier fallback round', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const upstream = vi.fn<typeof fetch>(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      if (bodies.length === 1) {
        return envelope(402, {
          message: 'The workspace is out of credits.',
          type: 'orcarouter_api_error',
          code: 'insufficient_user_quota',
        });
      }
      return sseStream([
        JSON.stringify({ choices: [{ delta: { content: 'Thought it through.' } }] }),
        '[DONE]',
      ]);
    });
    const events = await drain(
      createChatStream(
        {
          messages: [{ role: 'user', content: 'Hello there.' }],
          modelId: 'glm-5.3',
          extendedThinking: true,
          pinSelectedModel: true,
        },
        {
          fetchImpl: upstream,
          headers: new Headers({ 'x-kavora-default-live': 'true' }),
          intelligenceRuntime: true,
        },
      ),
    );

    expect(bodies.map((body) => body.model)).toEqual([
      'z-ai/glm-5.3',
      'z-ai/glm-5.3-flash-free',
    ]);
    // The free GLM twin documents the same reasoning contract, so the fallback
    // round keeps Deep Reasoning instead of rejecting the turn.
    expect(bodies[1]?.reasoning_effort).toBe('high');
    expect(bodies[1]?.include_reasoning).toBe(false);
    expect(events.some((event) => event.type === 'error')).toBe(false);
    const delta = events.find((event) => event.type === 'delta') as
      | { content?: string }
      | undefined;
    expect(delta?.content).toBe('Thought it through.');
    expect(events.at(-1)).toEqual({ type: 'done' });
  });

  it('reports the credits card only when even the free tier is out', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      envelope(402, {
        message: 'The workspace is out of credits.',
        type: 'orcarouter_api_error',
        code: 'insufficient_user_quota',
      }),
    );
    const events = await runPinnedGlm(upstream);
    // Paid attempt + exactly one free-tier attempt; never a retry loop.
    expect(upstream.mock.calls.length).toBe(2);
    expect(events).toContainEqual({
      type: 'error',
      code: 'provider_quota',
      message:
        "GLM 5.3 can't answer right now: OrcaRouter has no credits left for this request. Choose a free model, or add credits.",
    });
    expect(events.at(-1)).toEqual({ type: 'done' });
  });

  it('names the free-tier prompt cap when the free tier rejects the turn', async () => {
    let call = 0;
    const upstream = vi.fn<typeof fetch>(async () => {
      call += 1;
      if (call === 1) {
        return envelope(402, {
          message: 'The workspace is out of credits.',
          type: 'orcarouter_api_error',
          code: 'insufficient_user_quota',
        });
      }
      return envelope(400, {
        message: 'Free prompt is too long',
        type: 'free_rate_limited',
        code: 'free_rate_limited',
        metadata: { reason: 'err_free_prompt_cap' },
      });
    });
    const events = await runPinnedGlm(upstream);
    expect(events).toContainEqual({
      type: 'error',
      code: 'provider_quota',
      message:
        "This question is too long for OrcaRouter's free tier. Shorten it and try again, or add credits.",
    });
    expect(upstream.mock.calls.length).toBe(2);
  });

  it('keeps the free-tier card generic when the gateway gives no typed reason', async () => {
    let call = 0;
    const upstream = vi.fn<typeof fetch>(async () => {
      call += 1;
      if (call === 1) {
        return envelope(402, {
          message: 'The workspace is out of credits.',
          type: 'orcarouter_api_error',
          code: 'insufficient_user_quota',
        });
      }
      return envelope(400, {
        message: 'Free tier rate limited',
        type: 'free_rate_limited',
        code: 'free_rate_limited',
      });
    });
    const events = await runPinnedGlm(upstream);
    expect(events).toContainEqual({
      type: 'error',
      code: 'provider_quota',
      message:
        "OrcaRouter's free tier is busy right now. Try again in a moment, or add credits.",
    });
    expect(upstream.mock.calls.length).toBe(2);
  });

  it('keeps the credits card for pinned models with no free-tier twin', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      envelope(402, {
        message: 'The workspace is out of credits.',
        type: 'orcarouter_api_error',
        code: 'insufficient_user_quota',
      }),
    );
    const events = await drain(
      createChatStream(pinnedRequest('gpt-5.1'), {
        fetchImpl: upstream,
        headers: new Headers({ 'x-kavora-default-live': 'true' }),
        intelligenceRuntime: true,
      }),
    );
    // No free tier to fall back to — the failure stays terminal and singular.
    expect(upstream.mock.calls.length).toBe(1);
    expect(events).toContainEqual({
      type: 'error',
      code: 'provider_quota',
      message:
        "GPT-5.1 can't answer right now: OrcaRouter has no credits left for this request. Choose a free model, or add credits.",
    });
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
    // The free tier is tried first; the card surfaces only when it also fails,
    // and it names the model that actually failed (the free twin).
    expect(upstream.mock.calls.length).toBe(2);
    expect(events).toContainEqual({
      type: 'error',
      code: 'provider_model',
      message: 'The model z-ai/glm-5.3-flash-free is not available for this account.',
    });
    expect(events.at(-1)).toEqual({ type: 'done' });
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
    expect(upstream.mock.calls.length).toBe(2);
    expect(events).toContainEqual({
      type: 'error',
      code: 'provider_model',
      message: 'GLM 5.3 is not live yet on OrcaRouter. Choose another model and try again.',
    });
    expect(events.at(-1)).toEqual({ type: 'done' });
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
    expect(upstream.mock.calls.length).toBe(2);
    expect(events).toContainEqual({
      type: 'error',
      code: 'provider_model',
      message: 'GLM 5.3 is not available for this account on OrcaRouter. Choose another model.',
    });
    expect(events.at(-1)).toEqual({ type: 'done' });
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
    expect(events).toContainEqual({
      type: 'error',
      code: 'provider_unavailable',
      message: 'OrcaRouter is temporarily unavailable. Try again shortly.',
    });
    expect(events.at(-1)).toEqual({ type: 'done' });
    // The free tier is tried before the failure surfaces; it fails the same
    // way here, so both upstream calls are accounted for.
    expect(upstream.mock.calls.length).toBe(2);
  });

  it('keeps a bare 503 without a typed code on the transient outage card', async () => {
    const upstream = vi.fn<typeof fetch>(
      async () => new Response('upstream is restarting', { status: 503 }),
    );
    const events = await runPinnedGlm(upstream);
    expect(events).toContainEqual({
      type: 'error',
      code: 'provider_unavailable',
      message: 'OrcaRouter is temporarily unavailable. Try again shortly.',
    });
    expect(events.at(-1)).toEqual({ type: 'done' });
    expect(upstream.mock.calls.length).toBe(2);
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
