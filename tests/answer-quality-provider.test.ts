import { describe, expect, it, vi } from 'vitest';
import {
  createProviderAnswerGenerator,
  ProviderNotConfiguredError,
} from '@/lib/ai/answer-quality/provider';
import type { AnswerQualityModelTarget } from '@/lib/ai/answer-quality/types';

const MODEL: AnswerQualityModelTarget = {
  id: 'openai:gpt-4.1-mini',
  provider: 'openai',
  model: 'gpt-4.1-mini',
  supportsTemperature: true,
};

function sse(frames: readonly unknown[]): Response {
  return new Response(
    frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

describe('answer-quality provider adapter', () => {
  it('streams one exact model and preserves safe usage metadata', async () => {
    const upstream = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body.model).toBe('gpt-4.1-mini');
      expect(body.stream).toBe(true);
      expect(body.max_tokens).toBe(128);
      expect(body.temperature).toBe(0.2);
      return sse([
        { choices: [{ delta: { content: 'Hello' } }] },
        {
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        },
      ]);
    });
    const generate = createProviderAnswerGenerator({
      env: { OPENAI_API_KEY: 'synthetic-test-key' },
      fetchImpl: upstream,
    });
    const result = await generate({
      model: MODEL,
      messages: [
        { role: 'system', content: 'Test persona' },
        { role: 'user', content: 'Say hello' },
      ],
      maxOutputTokens: 128,
      temperature: 0.2,
    });
    expect(result.text).toBe('Hello');
    expect(result.finishReason).toBe('stop');
    expect(result.usage?.promptTokens).toBe(3);
    expect(result.usage?.completionTokens).toBe(1);
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('omits temperature for a model that rejects sampling parameters', async () => {
    const target: AnswerQualityModelTarget = {
      id: 'groq:openai/gpt-oss-120b',
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      supportsTemperature: false,
    };
    const upstream = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).not.toHaveProperty('temperature');
      return sse([{ choices: [{ delta: { content: 'ok' } }] }]);
    });
    const generate = createProviderAnswerGenerator({
      env: { GROQ_API_KEY: 'synthetic-test-key' },
      fetchImpl: upstream,
    });
    await generate({
      model: target,
      messages: [{ role: 'user', content: 'Test' }],
      maxOutputTokens: 64,
      temperature: undefined,
    });
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('fails closed when the selected provider has no key', async () => {
    const generate = createProviderAnswerGenerator({ env: {} });
    await expect(
      generate({
        model: MODEL,
        messages: [{ role: 'user', content: 'Test' }],
        maxOutputTokens: 64,
      }),
    ).rejects.toBeInstanceOf(ProviderNotConfiguredError);
  });
});
