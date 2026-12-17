// @vitest-environment node
/**
 * Timeout hardening for a normal chat message.
 *
 * Three guarantees are pinned here:
 * - The first-chunk window has no 60-second step-timeout floor, so a hung lane
 *   surfaces at the tier's real budget and the engine can fail over instead of
 *   stalling the message (both the provider lane and the built-in free lane).
 * - A lane that has produced no chunk within 2.5s is hedged by the next lane,
 *   and the first lane to emit a chunk wins while the slower lane is aborted
 *   with its own AbortController.
 * - Pleasantries use the live provider when one is available.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatStream } from '@/lib/ai/engine';
import {
  BUILT_IN_LIVE_MODELS_ENDPOINT,
  resetBuiltInLiveModelCache,
  streamBuiltInFreeProvider,
  streamProvider,
} from '@/lib/ai/provider-client';

const sseResponse = (frames: unknown[]) =>
  new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
const textFrame = (content: string) => ({ choices: [{ delta: { content } }] });

async function drain(stream: ReadableStream<Uint8Array>): Promise<Array<Record<string, unknown>>> {
  return (await new Response(stream).text())
    .split(/\r?\n\r?\n/)
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice(6)) as Record<string, unknown>);
}
const textOf = (events: Array<Record<string, unknown>>) =>
  events
    .filter((event) => event.type === 'delta')
    .map((event) => String(event.content))
    .join('');

/** A stream that stays open and silent until the watchdog fires. */
function silentStream(init: RequestInit | undefined, capture: { signal?: AbortSignal }) {
  capture.signal = init?.signal ?? undefined;
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        init?.signal?.addEventListener(
          'abort',
          () => {
            try {
              controller.error(init.signal?.reason ?? new Error('aborted'));
            } catch {
              // Already closed.
            }
          },
          { once: true },
        );
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetBuiltInLiveModelCache();
});

describe('first-chunk window has no 60-second floor', () => {
  it('aborts a silent non-thinking provider stream at the requested first-chunk window', async () => {
    vi.useFakeTimers();
    const capture: { signal?: AbortSignal } = {};
    const upstream = vi.fn<typeof fetch>(async (_input, init) => silentStream(init, capture));
    vi.stubGlobal('fetch', upstream);

    const consumed = (async () => {
      for await (const chunk of streamProvider(
        { provider: 'openai', apiKey: 'sk-no-floor-test-0001', model: 'gpt-4o-mini' },
        [{ role: 'user', content: 'Summarize the report.' }],
        undefined,
        { fetchImpl: upstream, firstChunkMs: 5_000, noRetry: true },
      )) {
        void chunk;
        // A silent upstream yields nothing.
      }
    })().catch(() => undefined);

    await vi.advanceTimersByTimeAsync(4_000);
    expect(capture.signal?.aborted).toBe(false);
    // The old floor held this window open for STREAM_STEP_TIMEOUT_MS (60s).
    await vi.advanceTimersByTimeAsync(1_100);
    expect(capture.signal?.aborted).toBe(true);
    await consumed;
  });

  it('aborts a silent built-in free stream at the requested first-chunk window', async () => {
    vi.useFakeTimers();
    const capture: { signal?: AbortSignal } = {};
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      if (String(input) === BUILT_IN_LIVE_MODELS_ENDPOINT) {
        return Response.json({
          object: 'list',
          data: [
            {
              id: 'catalog/ordinary-model',
              object: 'model',
              category: 'text',
              output_modalities: ['text'],
              supported_endpoints: ['/v1/chat/completions'],
              supported_parameters: ['stream'],
              capabilities: [],
              paid_only: false,
              community: false,
              health: { status: 'healthy' },
            },
          ],
        });
      }
      return silentStream(init, capture);
    });

    const consumed = (async () => {
      for await (const chunk of streamBuiltInFreeProvider(
        [{ role: 'user', content: 'Summarize the report.' }],
        'You are Kavora.',
        undefined,
        { fetchImpl: fetchMock, firstChunkMs: 5_000 },
      )) {
        void chunk;
        // A silent upstream yields nothing.
      }
    })().catch(() => undefined);

    await vi.advanceTimersByTimeAsync(4_000);
    expect(capture.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(capture.signal?.aborted).toBe(true);
    await consumed;
  });
});

describe('lane hedging', () => {
  it('hedges a silent lane and lets the first lane to emit a chunk win', async () => {
    vi.useFakeTimers();
    vi.stubEnv('GROQ_API_KEY', 'gsk-hedge-test-0001');
    vi.stubEnv('NVIDIA_API_KEY', 'nvapi-hedge-test-0001');
    vi.stubEnv('GEMINI_API_KEY', '');
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');
    const signals: Record<string, AbortSignal | undefined> = {};
    const upstream = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.startsWith('https://api.groq.com')) {
        signals.groq = init?.signal ?? undefined;
        // Slow lane: its first chunk lands only after three seconds.
        return await new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(sseResponse([textFrame('Too slow.')])), 3_000);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(init.signal?.reason ?? new Error('aborted'));
            },
            { once: true },
          );
        });
      }
      signals.nvidia = init?.signal ?? undefined;
      return sseResponse([textFrame('Faster lane answered.')]);
    });
    vi.stubGlobal('fetch', upstream);

    const draining = drain(
      createChatStream(
        {
          messages: [{ role: 'user', content: 'Explain why the sky is blue.' }],
          modelId: 'kavora-light',
          extendedThinking: false,
        },
        { fetchImpl: upstream },
      ),
    );

    // The hedge window is 2.5s: the next lane starts before the slow lane emits.
    await vi.advanceTimersByTimeAsync(2_600);
    const events = await draining;

    expect(textOf(events)).toBe('Faster lane answered.');
    expect(upstream.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.groq.com/openai/v1/chat/completions',
      'https://integrate.api.nvidia.com/v1/chat/completions',
    ]);
    // The first lane to emit a chunk wins; the slower lane is aborted with its
    // own AbortController so the turn keeps streaming.
    expect(signals.groq?.aborted).toBe(true);
    expect(signals.nvidia?.aborted).toBe(false);
    expect(events.at(-1)?.type).toBe('done');
  });
});

describe('greeting routing', () => {
  it.each([
    ['Hii', 'Hey!'],
    ['Thanks!', 'Anytime.'],
    ['Who are you?', 'I am Kavora.'],
    ['What can you do?', 'I can help with your writing.'],
  ])('lets the configured provider answer %j in context', async (content, answer) => {
    const upstream = vi.fn<typeof fetch>(async () => sseResponse([textFrame(answer)]));
    const messages = [
      { role: 'user' as const, content: 'Help me draft a note.' },
      { role: 'assistant' as const, content: 'Let’s draft one.' },
      { role: 'user' as const, content },
    ];
    const events = await drain(
      createChatStream(
        {
          messages,
          modelId: 'kavora',
          extendedThinking: false,
          providerConfig: { provider: 'groq', apiKey: 'gsk-greeting-test-0001' },
        },
        { fetchImpl: upstream },
      ),
    );
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(String(upstream.mock.calls[0]?.[1]?.body)).toContain('Help me draft a note.');
    expect(textOf(events)).toBe(answer);
    expect(events.some(({ type }) => String(type).startsWith('thought_'))).toBe(false);
    expect(events.at(-1)?.type).toBe('done');
  });

  const PHOTO = {
    id: 'photo-1',
    name: 'photo.png',
    mimeType: 'image/png',
    size: 1,
    kind: 'image' as const,
    imageDataUrl: 'data:image/png;base64,AA==',
    sha256: 'a'.repeat(64),
    provenance: [{ label: 'photo.png', kind: 'image' as const }],
  };

  it('keeps an attached image on the model path instead of treating its caption as a greeting', async () => {
    vi.stubEnv('GROQ_API_KEY', '');
    vi.stubEnv('GEMINI_API_KEY', '');
    vi.stubEnv('NVIDIA_API_KEY', '');
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai-photo-path-test-0001');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');

    const upstream = vi.fn<typeof fetch>(async () =>
      sseResponse([textFrame('Remote image answer.')]),
    );
    const events = await drain(
      createChatStream(
        {
          messages: [{ role: 'user', content: 'Hii' }],
          modelId: 'kavora',
          extendedThinking: false,
          attachments: [PHOTO],
        },
        { fetchImpl: upstream },
      ),
    );
    const sent = JSON.parse(String(upstream.mock.calls[0]?.[1]?.body)) as {
      max_tokens?: number;
      messages?: unknown;
    };

    // A caption-only "Hii" must not turn a photo turn into a pleasantry, and the
    // image must travel with the request instead of being answered from memory.
    expect(upstream).toHaveBeenCalledOnce();
    expect(sent.max_tokens).toBeGreaterThan(0);
    expect(JSON.stringify(sent.messages)).toContain('image_url');
    expect(textOf(events)).toBe('Remote image answer.');
    // No offline synthesizer answer may ever stand in for a photo.
    expect(events.some((event) => event.mode === 'synthesizer')).toBe(false);
  });

  it('fails closed instead of answering a photo on a text-only provider', async () => {
    vi.stubEnv('GROQ_API_KEY', '');
    vi.stubEnv('GEMINI_API_KEY', '');
    vi.stubEnv('NVIDIA_API_KEY', 'nvapi-instant-image-test-0001');
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');

    const upstream = vi.fn<typeof fetch>(async () =>
      sseResponse([textFrame('Remote image answer.')]),
    );
    const events = await drain(
      createChatStream(
        {
          messages: [{ role: 'user', content: 'Hii' }],
          modelId: 'kavora',
          extendedThinking: false,
          attachments: [PHOTO],
        },
        { fetchImpl: upstream },
      ),
    );

    // NIM's Kavora catalogue is text-only, so there is no lane that can carry
    // the photo: the turn must say so rather than answer blind.
    expect(upstream).not.toHaveBeenCalled();
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'error', code: 'provider_model' }),
    );
    expect(textOf(events)).toBe('');
    expect(events.some((event) => event.mode === 'synthesizer')).toBe(false);
    expect(events.at(-1)?.type).toBe('done');
  });
});
