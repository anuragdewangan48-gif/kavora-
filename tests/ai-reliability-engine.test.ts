import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChatStream } from '@/lib/ai/engine';
import { resetReliabilityMetrics, getReliabilityMetricsSnapshot } from '@/lib/ai/reliability';
import type { ValidatedChatRequest } from '@/lib/ai/validation';

type Event = { type: string; [key: string]: unknown };

const sseResponse = (frames: unknown[]) =>
  new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
const textFrame = (content: string) => ({ choices: [{ delta: { content } }] });

const KEY = 'sk-reliability-test-0001';

function request(
  messages: ValidatedChatRequest['messages'],
  extra: Partial<ValidatedChatRequest> = {},
) {
  return {
    messages,
    modelId: 'kavora',
    extendedThinking: false,
    providerConfig: { provider: 'openai' as const, apiKey: KEY },
    ...extra,
  } satisfies ValidatedChatRequest;
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<Event[]> {
  return (await new Response(stream).text())
    .split(/\r?\n\r?\n/)
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice(6)) as Event);
}
const textOf = (events: Event[]) =>
  events
    .filter((e) => e.type === 'delta')
    .map((e) => String(e.content))
    .join('');

beforeEach(() => {
  resetReliabilityMetrics();
  vi.stubEnv('OPENAI_API_KEY', '');
  vi.stubEnv('NVIDIA_API_KEY', '');
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('GROQ_API_KEY', '');
  vi.stubEnv('OPENROUTER_API_KEY', '');
  vi.stubEnv('KAVORA_PRIMARY_PROVIDER', '');
  vi.stubEnv('KAVORA_INPUT_TOKEN_BUDGET', '');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('reliability engine integration', () => {
  it('keeps the fast path for simple greetings', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      sseResponse([textFrame('Hello! How can I help you today?')]),
    );
    vi.stubGlobal('fetch', upstream);

    const events = await drain(
      createChatStream(request([{ role: 'user', content: 'hi' }])),
    );

    expect(textOf(events)).toContain('Hello');
    expect(events.at(-1)?.type).toBe('done');
    const metrics = getReliabilityMetricsSnapshot();
    expect(metrics.fastPath).toBe(1);
    expect(metrics.strictPath).toBe(0);
  });

  it('deterministically removes fabricated links on strict turns (no LLM correction needed)', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      sseResponse([
        textFrame('Yes, Paris is the capital of France. '),
        textFrame('See [source](https://fake.example.com/paris).'),
      ]),
    );
    vi.stubGlobal('fetch', upstream);

    const events = await drain(
      createChatStream(
        request([{ role: 'user', content: 'Is it true that Paris is the capital of France?' }]),
      ),
    );

    const text = textOf(events);
    expect(text).toContain('Paris');
    expect(text).not.toContain('https://fake.example.com/paris');
    // The visible label may remain, but the fabricated URL must not.
    expect(events.at(-1)?.type).toBe('done');

    const metrics = getReliabilityMetricsSnapshot();
    expect(metrics.strictPath).toBe(1);
    expect(metrics.verifiedTurns).toBeGreaterThanOrEqual(1);
    expect(metrics.fabricatedUrlDetections).toBeGreaterThanOrEqual(1);
    expect(metrics.deterministicCorrections).toBeGreaterThanOrEqual(1);
  });

  it('falls back gracefully when an LLM correction pass fails', async () => {
    let calls = 0;
    const upstream = vi.fn<typeof fetch>(async () => {
      calls += 1;
      if (calls === 1) {
        return sseResponse([textFrame('The current inflation rate is 3.2% today.')]);
      }
      // Correction call fails.
      return new Response('upstream error', { status: 500 });
    });
    vi.stubGlobal('fetch', upstream);

    const events = await drain(
      createChatStream(
        request([{ role: 'user', content: 'What is the latest inflation rate in the US today?' }]),
      ),
    );

    const text = textOf(events);
    expect(text).toContain('3.2');
    // Deterministic safety should still add an uncertainty note.
    expect(text.toLowerCase()).toMatch(
      /could not verify|may have changed|could not confirm|verify important details|general information|qualified professional/,
    );
    expect(events.at(-1)?.type).toBe('done');
    // No unhandled crash; answer was still delivered.
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('does not break normal streaming for standard turns', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      sseResponse([textFrame('Use `Array.prototype.reduce` '), textFrame('to sum values.')]),
    );
    vi.stubGlobal('fetch', upstream);

    const events = await drain(
      createChatStream(
        request([{ role: 'user', content: 'How do I sum an array in JavaScript?' }]),
      ),
    );

    const deltas = events.filter((e) => e.type === 'delta');
    expect(deltas.length).toBeGreaterThanOrEqual(1);
    expect(textOf(events)).toContain('reduce');
    expect(events.at(-1)?.type).toBe('done');
    const metrics = getReliabilityMetricsSnapshot();
    expect(metrics.fastPath + metrics.standardPath).toBeGreaterThanOrEqual(1);
    expect(metrics.strictPath).toBe(0);
  });
});
