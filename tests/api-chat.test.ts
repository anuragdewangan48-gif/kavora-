import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/chat/route';
import { GET } from '@/app/api/health/route';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';

function chatRequest(
  body: unknown,
  clientKey = 'test-client',
  extras: Record<string, string> = {},
): Request {
  return new Request('http://localhost/api/chat', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': clientKey,
      ...extras,
    },
    body: JSON.stringify(body),
  });
}

async function readEvents(response: Response): Promise<Array<Record<string, unknown>>> {
  const rawBody = await response.text();
  return rawBody
    .split(/\r?\n\r?\n/)
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice('data: '.length)) as Record<string, unknown>);
}

beforeEach(() => {
  resetRateLimitStore();
  vi.stubEnv('OPENAI_API_KEY', '');
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('GROQ_API_KEY', '');
  vi.stubEnv('OPENROUTER_API_KEY', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function mockOpenAIStream(text: string) {
  const upstream = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`,
      ),
    );
  vi.stubGlobal('fetch', upstream);
  return upstream;
}

describe('POST /api/chat', () => {
  it('writes the ready comment immediately before awaiting a slow or hanging upstream LLM provider', async () => {
    let releaseUpstream: (value: Response) => void = () => undefined;
    const upstreamCalled = vi.fn();
    const upstream = vi.fn<typeof fetch>(() => {
      upstreamCalled();
      return new Promise<Response>((resolve) => {
        releaseUpstream = resolve;
      });
    });
    vi.stubGlobal('fetch', upstream);

    const response = await POST(
      chatRequest(
        {
          messages: [{ role: 'user', content: 'Explain binary search.' }],
          providerConfig: {
            provider: 'groq',
            apiKey: 'groq-test-key-0001',
            upstreamModel: 'openai/gpt-oss-120b',
          },
        },
        'ready-comment-client',
      ),
    );
    const reader = response.body!.getReader();
    // Even while the upstream LLM provider promise has NOT resolved yet, the
    // initial SSE flush arrives immediately on the response stream.
    const first = await reader.read();
    const firstChunk = new TextDecoder().decode(first.value);
    // The ready comment is still the very first thing on the wire; the named
    // wait frame shares that flush or follows it immediately.
    expect(firstChunk.startsWith(': ready\n\n')).toBe(true);
    expect(upstreamCalled).toHaveBeenCalledTimes(1);

    releaseUpstream(
      new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: '<thought>Check.</thought>Done.' } }] })}\n\ndata: [DONE]\n\n`,
      ),
    );
    // The answer may arrive after the named-wait frame, so collect frames until
    // the text shows up instead of assuming it is the very next chunk.
    let delivered = firstChunk;
    for (let read = 0; read < 4 && !delivered.includes('Done.'); read += 1) {
      const { value, done } = await reader.read();
      if (done) break;
      delivered += new TextDecoder().decode(value);
    }
    expect(delivered).toContain('Done.');
    expect(delivered).not.toContain('Check.');
    expect(delivered).toContain('"phase":"waiting"');
    await reader.cancel();
  });

  it('returns a streamed SSE response with safe progress, deltas, usage, and completion events', async () => {
    mockOpenAIStream(
      '## Binary search\n\n```ts\nexport function search(items: number[], target: number): number {\n  let low = 0;\n  let high = items.length - 1;\n  while (low <= high) {\n    const mid = Math.floor((low + high) / 2);\n    if (items[mid] === target) return mid;\n    if (items[mid]! < target) low = mid + 1;\n    else high = mid - 1;\n  }\n  return -1;\n}\n```',
    );
    const response = await POST(
      chatRequest({
        messages: [{ role: 'user', content: 'Write a TypeScript binary search function.' }],
        modelId: 'kavora',
        extendedThinking: true,
        providerConfig: {
          provider: 'groq',
          apiKey: 'groq-test-key-0001',
          upstreamModel: 'openai/gpt-oss-120b',
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.headers.get('X-RateLimit-Limit')).toBe('30');

    const events = await readEvents(response);
    const eventTypes = events.map((event) => event.type);
    expect(eventTypes).toContain('delta');
    expect(eventTypes).not.toContain('artifact');
    expect(eventTypes).toContain('meta');
    expect(eventTypes.at(-1)).toBe('done');

    const meta = events.find((event) => event.type === 'meta');
    expect(meta?.usage).toMatchObject({ mode: 'live' });
    expect((meta?.usage as Record<string, number>).totalTokens).toBeGreaterThan(0);
  });

  it('returns a recoverable reasoning_unavailable SSE error instead of hanging or synthesizing', async () => {
    const upstream = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', upstream);
    const events = await readEvents(
      await POST(
        chatRequest(
          {
            messages: [{ role: 'user', content: 'Carefully analyze this problem.' }],
            extendedThinking: true,
          },
          'deep-unavailable',
          { 'x-kavora-default-live': 'false' },
        ),
      ),
    );
    // The turn names its wait before the engine rejects the lane; that progress
    // frame is the only addition — the failure contract itself is unchanged.
    expect(events.filter((event) => event.type === 'status')).toEqual([
      expect.objectContaining({ phase: 'waiting', type: 'status' }),
    ]);
    expect(events.filter((event) => event.type !== 'status')).toEqual([
      {
        type: 'error',
        code: 'reasoning_unavailable',
        message:
          'Deep Reasoning is currently unavailable for this model/provider. Choose a supported model or turn off Deep Reasoning to continue.',
      },
      { type: 'done' },
    ]);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('uses BYOK headers, forwards user preferences, and streams the live answer', async () => {
    const key = 'unit-test-runtime-key';
    const answer = '## Example\n\n- Use **exactly** `value`.\n\n> The indentation matters.\n\n---\n\n~~~ts\n  export const value = 42;\n~~~';
    const upstream = mockOpenAIStream(answer);
    vi.stubEnv('OPENAI_API_KEY', 'unused-server-key');
    const events = await readEvents(
      await POST(
        chatRequest(
          {
            messages: [{ role: 'user', content: 'Return an example.' }],
            systemInstructions: 'Use TypeScript.',
            extendedThinking: true,
          },
          'headers-test',
          {
            'x-kavora-provider': 'groq',
            'x-kavora-api-key': key,
            'x-kavora-model': 'openai/gpt-oss-120b',
          },
        ),
      ),
    );
    expect(upstream).toHaveBeenCalledOnce();
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${key}`);
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: 'openai/gpt-oss-120b',
      messages: [
        { role: 'system', content: expect.stringContaining('Use TypeScript.') },
        { role: 'user', content: 'Return an example.' },
      ],
    });
    expect(
      events
        .filter(({ type }) => type === 'delta')
        .map(({ content }) => content)
        .join(''),
    ).toBe(answer);
    expect(events.slice(-2).map(({ type }) => type)).toEqual(['meta', 'done']);
    expect(events.some(({ type }) => type === 'artifact')).toBe(false);
    expect(events.find(({ type }) => type === 'meta')?.usage).toMatchObject({
      mode: 'live',
    });
    expect(JSON.stringify(events)).not.toContain(key);
  });

  it.each(['payload', 'environment'] as const)('streams using %s configuration', async (source) => {
    const upstream = mockOpenAIStream('Live answer');
    const key = 'unit-test-router-key';
    if (source === 'environment') vi.stubEnv('OPENROUTER_API_KEY', key);
    const response = await POST(
      chatRequest({
        messages: [{ role: 'user', content: 'Quick question.' }],
        providerConfig: source === 'payload' ? { provider: 'openrouter', apiKey: key } : undefined,
      }),
    );
    expect(upstream).toHaveBeenCalledWith(
      'https://openrouter.ai/api/v1/chat/completions',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: `Bearer ${key}` }),
      }),
    );
    expect(await readEvents(response)).toContainEqual(
      expect.objectContaining({ type: 'meta', usage: expect.objectContaining({ mode: 'live' }) }),
    );
  });

  it('rejects conflicting provider selections without disclosing or forwarding a key', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const key = 'unit-test-private-key';
    const response = await POST(
      chatRequest(
        {
          messages: [{ role: 'user', content: 'Hello' }],
          providerConfig: { provider: 'openai', apiKey: key },
        },
        'conflicting',
        { 'x-kavora-provider': 'gemini' },
      ),
    );
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(key);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('synthesizes a follow-up using prior subject, current constraints, and requested language', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const events = await readEvents(
      await POST(
        chatRequest({
          messages: [
            { role: 'user', content: 'Implement a TypeScript binary search function.' },
            { role: 'assistant', content: 'This version assumes ascending order.' },
            {
              role: 'user',
              content:
                'Do that in Python instead, descending order, and return the last occurrence.',
            },
          ],
        }),
      ),
    );
    const text = events
      .filter(({ type }) => type === 'delta')
      .map(({ content }) => content)
      .join('');
    expect(text).toContain('Descending binary search');
    expect(text).toContain('Target 7 in [9, 7, 7, 3] returns 2');
    expect(events.some(({ type }) => type === 'artifact')).toBe(false);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'meta',
        usage: expect.objectContaining({ mode: 'synthesizer' }),
      }),
    );
    expect(upstream).not.toHaveBeenCalled();
  });

  it('returns structured 400 validation errors for an invalid payload', async () => {
    const response = await POST(
      chatRequest({
        messages: [{ role: 'tool', content: '  ' }],
        modelId: 42,
        extendedThinking: 'yes',
      }),
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as {
      error: { code: string; details: Array<{ path: string }> };
    };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details.map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        'messages[0].role',
        'messages[0].content',
        'modelId',
        'extendedThinking',
      ]),
    );
  });

  it('returns 429 with rate-limit headers when the client exceeds its quota', async () => {
    const payload = { messages: [{ role: 'user', content: 'Hello Kavora.' }] };

    for (let index = 0; index < 30; index += 1) {
      const response = await POST(chatRequest(payload, 'rate-limited-client'));
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    }

    const limitedResponse = await POST(chatRequest(payload, 'rate-limited-client'));
    expect(limitedResponse.status).toBe(429);
    expect(limitedResponse.headers.get('X-RateLimit-Limit')).toBe('30');
    expect(limitedResponse.headers.get('X-RateLimit-Remaining')).toBe('0');
    expect(Number(limitedResponse.headers.get('X-RateLimit-Reset'))).toBeGreaterThan(0);
    expect(Number(limitedResponse.headers.get('Retry-After'))).toBeGreaterThan(0);
  });
});

describe('GET /api/health', () => {
  it('returns the local engine status and all registered models', async () => {
    const response = GET();
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      status: string;
      mode: string;
      models: Array<{ id: string; contextWindow: number }>;
    };
    expect(body.status).toBe('ok');
    expect(body.mode).toBe('synthesizer');
    expect(body.models.map((model) => model.id)).toEqual([
      'glm-5.3', 'nemotron-3-ultra', 'gpt-oss-120b', 'gemini-3.8-flash', 'nemotron-3.5-super-vl',
      'gpt-oss-20b', 'gemini-3.6-flash', 'gemini-3.5-flash-lite',
      'nemotron-3.5-lightning', 'qwen-3.8-27b', 'flint-1.1', 'gemma-4-31b', 'llama-3.3-70b',
      'openrouter-auto-free',
    ]);
    expect(body.models.every((model) => model.contextWindow > 0)).toBe(true);
  });

  it('probes the active Gemini model only for an authenticated owner and never returns its key', async () => {
    const key = 'gemini-health-probe-key-0001';
    vi.stubEnv('GEMINI_API_KEY', key);
    vi.stubEnv('KAVORA_OWNER_SECRET', 'owner-health-secret-0001');
    const upstream = vi.fn<typeof fetch>(async () => new Response('missing', { status: 404 }));
    vi.stubGlobal('fetch', upstream);
    const response = await GET(
      new Request('http://localhost/api/health?probe=1', {
        headers: { 'x-kavora-owner': 'owner-health-secret-0001' },
      }),
    );
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      provider: 'gemini',
      model: 'gemini-3.8-flash',
      keyPresent: true,
      status: 'model_not_found',
    });
    expect(upstream).toHaveBeenCalledOnce();
    expect(JSON.stringify(body)).not.toContain(key);
  });
});
