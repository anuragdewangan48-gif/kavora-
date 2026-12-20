import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  extractFinishReason,
  extractProviderUsage,
  ProviderHttpError,
  ReasoningUnavailableError,
  streamProvider,
  providers,
} from '@/lib/ai/provider-client';

const sse = (frames: unknown[]) =>
  new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n');
const collect = async (stream: AsyncGenerator<string>) => {
  const out: string[] = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
};
const bodyOf = (mock: ReturnType<typeof vi.fn>, index = 0) =>
  JSON.parse(String(mock.mock.calls[index]?.[1]?.body ?? '{}')) as Record<string, unknown>;

afterEach(() => vi.unstubAllGlobals());

describe('provider usage and stop-reason extraction', () => {
  it('reads OpenAI-compatible usage only when the provider reports it', () => {
    expect(
      extractProviderUsage('openai', {
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      }),
    ).toEqual({ promptTokens: 10, completionTokens: 4, totalTokens: 14 });
    expect(
      extractProviderUsage('openai', { choices: [{ delta: { content: 'x' } }] }),
    ).toBeUndefined();
    expect(extractProviderUsage('openai', { usage: { prompt_tokens: -1 } })).toBeUndefined();
  });

  it('reads Anthropic usage from message_start and message_delta', () => {
    expect(
      extractProviderUsage('anthropic', {
        type: 'message_start',
        message: { usage: { input_tokens: 99 } },
      }),
    ).toEqual({ promptTokens: 99 });
    expect(
      extractProviderUsage('anthropic', { type: 'message_delta', usage: { output_tokens: 21 } }),
    ).toEqual({ completionTokens: 21 });
  });

  it('reads Gemini usageMetadata', () => {
    expect(
      extractProviderUsage('gemini', {
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 6, totalTokenCount: 11 },
      }),
    ).toEqual({ promptTokens: 5, completionTokens: 6, totalTokens: 11 });
  });

  it('normalizes stop reasons, flagging output-cap stops as length', () => {
    expect(extractFinishReason('openai', { choices: [{ finish_reason: 'length' }] })).toBe(
      'length',
    );
    expect(extractFinishReason('openai', { choices: [{ finish_reason: 'stop' }] })).toBe('stop');
    expect(
      extractFinishReason('anthropic', {
        type: 'message_delta',
        delta: { stop_reason: 'max_tokens' },
      }),
    ).toBe('length');
    expect(extractFinishReason('gemini', { candidates: [{ finishReason: 'MAX_TOKENS' }] })).toBe(
      'length',
    );
    expect(
      extractFinishReason('openai', { choices: [{ delta: { content: 'x' } }] }),
    ).toBeUndefined();
  });
});

describe('streamProvider request parameters and errors', () => {
  it('sends the profile output cap and temperature to OpenAI-compatible providers', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      sse([{ choices: [{ delta: { content: 'ok' } }] }]),
    );
    await collect(
      streamProvider(
        { provider: 'openai', apiKey: 'sk-test-0000000001', model: 'gpt-4.1-mini' },
        [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'hi' },
        ],
        undefined,
        { maxOutputTokens: 2048, temperature: 0.3, fetchImpl: upstream },
      ),
    );
    expect(bodyOf(upstream)).toMatchObject({ max_tokens: 2048, temperature: 0.3, stream: true });
  });

  it('uses the profile cap for Anthropic and falls back to 4096 when none is given', async () => {
    const upstream = vi.fn<typeof fetch>(async () => sse([{ type: 'message_stop' }]));
    const connection = {
      provider: 'anthropic' as const,
      apiKey: 'sk-ant-test-0001',
      model: 'claude-haiku-4-5',
    };
    await collect(
      streamProvider(connection, [{ role: 'user', content: 'hi' }], undefined, {
        fetchImpl: upstream,
        maxOutputTokens: 8192,
      }),
    );
    await collect(
      streamProvider(connection, [{ role: 'user', content: 'hi' }], undefined, {
        fetchImpl: upstream,
      }),
    );
    expect(bodyOf(upstream, 0).max_tokens).toBe(8192);
    expect(bodyOf(upstream, 1).max_tokens).toBe(4096);
  });

  it('sends generationConfig to Gemini', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      sse([{ candidates: [{ content: { parts: [{ text: 'a' }] } }] }]),
    );
    await collect(
      streamProvider(
        { provider: 'gemini', apiKey: 'gemini-test-key-0001', model: 'gemini-3.8-flash' },
        [{ role: 'user', content: 'hi' }],
        undefined,
        { maxOutputTokens: 1024, temperature: 0.2, modelId: 'kavora', fetchImpl: upstream },
      ),
    );
    // A `low` thinking level caps Gemini's output at 2048 (only `high` gets 8192).
    expect(bodyOf(upstream).generationConfig).toEqual({
      maxOutputTokens: 2048,
      thinkingConfig: { thinkingLevel: 'low' },
    });
  });

  it('uses the stable Gemini model IDs for the three Kavora tiers', () => {
    expect(providers.gemini.models).toEqual([
      'gemini-3.8-flash',
      'gemini-3.8-flash-lite',
      'gemini-3.5-flash-lite',
    ]);
  });

  it('retries Gemini once without thinkingConfig after a 400 response', async () => {
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('invalid thinking config', { status: 400 }))
      .mockResolvedValueOnce(
        sse([{ candidates: [{ content: { parts: [{ text: 'fallback' }] } }] }]),
      );
    await collect(
      streamProvider(
        { provider: 'gemini', apiKey: 'gemini-test-key-0002', model: 'gemini-3.8-flash' },
        [{ role: 'user', content: 'hi' }],
        undefined,
        { maxOutputTokens: 2048, temperature: 0.2, modelId: 'kavora-pro', fetchImpl: upstream },
      ),
    );
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(bodyOf(upstream, 0).generationConfig).toEqual({
      maxOutputTokens: 8192,
      thinkingConfig: { thinkingLevel: 'high' },
    });
    expect(bodyOf(upstream, 1).generationConfig).toEqual({ maxOutputTokens: 8192 });
    expect(JSON.stringify(bodyOf(upstream, 0))).not.toMatch(/temperature|topP|topK/i);
  });

  it('raises a typed error carrying only the status, never the upstream body', async () => {
    const upstream = vi.fn<typeof fetch>(
      async () => new Response('secret upstream detail', { status: 413 }),
    );
    let caught: unknown;
    try {
      await collect(
        streamProvider(
          { provider: 'openai', apiKey: 'sk-test-0000000002', model: 'gpt-4.1' },
          [{ role: 'user', content: 'hi' }],
          undefined,
          { fetchImpl: upstream },
        ),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderHttpError);
    expect((caught as ProviderHttpError).status).toBe(413);
    expect(String((caught as Error).message)).not.toContain('secret upstream detail');
  });

  it('reports provider usage and stop reasons through callbacks while streaming text', async () => {
    const usage: unknown[] = [];
    const finishes: string[] = [];
    const upstream = vi.fn<typeof fetch>(async () =>
      sse([
        { choices: [{ delta: { content: 'Hel' } }] },
        { choices: [{ delta: { content: 'lo' }, finish_reason: 'length' }] },
        { choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } },
      ]),
    );
    const text = await collect(
      streamProvider(
        { provider: 'openai', apiKey: 'sk-test-0000000003', model: 'gpt-4.1' },
        [{ role: 'user', content: 'hi' }],
        undefined,
        {
          fetchImpl: upstream,
          onUsage: (u) => usage.push(u),
          onFinish: (r) => finishes.push(r),
        },
      ),
    );
    expect(text.join('')).toBe('Hello');
    expect(usage).toEqual([{ promptTokens: 7, completionTokens: 2 }]);
    expect(finishes).toEqual(['length']);
  });
});

describe('documented Deep Reasoning configurations', () => {
  it.each([
    {
      provider: 'gemini' as const,
      model: 'gemini-3.8-flash',
      frames: [{ candidates: [{ content: { parts: [{ text: 'Reasoned.' }] } }] }],
      check: (body: Record<string, unknown>) => {
        expect(body.generationConfig).toMatchObject({ thinkingConfig: { thinkingLevel: 'high' } });
      },
    },
    {
      provider: 'anthropic' as const,
      model: 'claude-sonnet-4-6',
      frames: [{ type: 'content_block_delta', delta: { text: 'Reasoned.' } }],
      check: (body: Record<string, unknown>) => {
        expect(body).toMatchObject({
          thinking: { type: 'adaptive' },
          output_config: { effort: 'high' },
        });
        expect(body).not.toHaveProperty('temperature');
      },
    },
    {
      provider: 'groq' as const,
      model: 'openai/gpt-oss-120b',
      frames: [{ choices: [{ delta: { content: 'Reasoned.' } }] }],
      check: (body: Record<string, unknown>) => {
        expect(body).toMatchObject({ reasoning_effort: 'high', include_reasoning: false });
        // `reasoning_format` is unsupported for GPT-OSS on Groq and cannot be
        // combined with `include_reasoning`; neither may ever be forwarded.
        expect(body).not.toHaveProperty('reasoning_format');
        expect(body).not.toHaveProperty('reasoning');
      },
    },
    {
      provider: 'openrouter' as const,
      model: 'anthropic/claude-sonnet-4.6',
      frames: [{ choices: [{ delta: { content: 'Reasoned.' } }] }],
      check: (body: Record<string, unknown>) => {
        expect(body.reasoning).toEqual({ effort: 'high', exclude: true });
      },
    },
    {
      // OrcaRouter's gateway documents `reasoning_effort` + `include_reasoning`
      // for GLM 5.3; it does not accept OpenRouter's `reasoning` object.
      provider: 'tokenrouter' as const,
      model: 'z-ai/glm-5.3',
      frames: [{ choices: [{ delta: { content: 'Reasoned.' } }] }],
      check: (body: Record<string, unknown>) => {
        expect(body).toMatchObject({ reasoning_effort: 'high', include_reasoning: false });
        expect(body).not.toHaveProperty('reasoning');
        expect(body).not.toHaveProperty('reasoning_format');
      },
    },
  ])(
    '$provider sends only its documented reasoning configuration',
    async ({ provider, model, frames, check }) => {
      const upstream = vi.fn<typeof fetch>(async (input) => {
        if (provider === 'openrouter' && String(input).endsWith('/models')) {
          return Response.json({
            data: [{ id: model, reasoning: { supported_efforts: ['high', 'medium', 'low'] } }],
          });
        }
        return sse(frames);
      });
      await collect(
        streamProvider(
          { provider, apiKey: 'provider-test-key-0001', model },
          [{ role: 'user', content: 'Analyze this carefully.' }],
          undefined,
          { extendedThinking: true, maxOutputTokens: 16_000, fetchImpl: upstream },
        ),
      );
      check(bodyOf(upstream, provider === 'openrouter' ? 1 : 0));
    },
  );

  it.each([
    ['openai', 'gpt-4.1'],
    ['anthropic', 'claude-haiku-4-5'],
    ['gemini', 'gemini-3.8-flash-lite'],
    ['groq', 'llama-3.3-70b-versatile'],
    ['openrouter', 'openai/gpt-4.1-mini'],
  ] as const)(
    'rejects an unverified %s model before sending a request',
    async (provider, model) => {
      const upstream = vi.fn<typeof fetch>();
      await expect(
        collect(
          streamProvider(
            { provider, apiKey: 'provider-test-key-0002', model },
            [{ role: 'user', content: 'Think deeply.' }],
            undefined,
            { extendedThinking: true, fetchImpl: upstream },
          ),
        ),
      ).rejects.toBeInstanceOf(ReasoningUnavailableError);
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  it('sends exactly reasoning_effort + include_reasoning for Groq GPT-OSS 120B and no unsupported reasoning field', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      sse([{ choices: [{ delta: { content: 'OK' } }] }]),
    );
    await collect(
      streamProvider(
        { provider: 'groq', apiKey: 'groq-test-key-0003', model: 'openai/gpt-oss-120b' },
        [{ role: 'user', content: 'Prove sqrt(2) is irrational.' }],
        undefined,
        { extendedThinking: true, maxOutputTokens: 2048, fetchImpl: upstream },
      ),
    );
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe('https://api.groq.com/openai/v1/chat/completions');
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    // Groq documents `reasoning_format` as unsupported for GPT-OSS; the
    // reasoning channel is suppressed with `include_reasoning: false` instead.
    expect(
      Object.keys(body)
        .filter((key) => /reason/i.test(key))
        .sort(),
    ).toEqual(['include_reasoning', 'reasoning_effort']);
    expect(body.reasoning_effort).toBe('high');
    expect(body.include_reasoning).toBe(false);
    expect(body).not.toHaveProperty('reasoning_format');
    expect(body).not.toHaveProperty('reasoning');
  });
});

describe('OpenRouter reasoning model metadata', () => {
  it('fails closed when the live model catalogue does not verify high reasoning effort', async () => {
    const upstream = vi.fn<typeof fetch>(async (input) => {
      if (String(input).endsWith('/models')) {
        return Response.json({
          data: [{ id: 'anthropic/claude-sonnet-4.6', reasoning: { supported_efforts: ['low'] } }],
        });
      }
      return sse([{ choices: [{ delta: { content: 'Not allowed.' } }] }]);
    });
    await expect(
      collect(
        streamProvider(
          {
            provider: 'openrouter',
            apiKey: 'openrouter-test-key-0003',
            model: 'anthropic/claude-sonnet-4.6',
          },
          [{ role: 'user', content: 'Think deeply.' }],
          undefined,
          { extendedThinking: true, fetchImpl: upstream },
        ),
      ),
    ).rejects.toBeInstanceOf(ReasoningUnavailableError);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(String(upstream.mock.calls[0]?.[0])).toContain('/models');
  });
});
