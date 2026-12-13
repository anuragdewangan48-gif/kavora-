import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/chat/route';
import {
  buildVisualImageMarkdown,
  clearVisualCache,
  compactHistoricalContent,
  detectVisualIntent,
  ensureVisualMarkdownInAnswer,
  extractVisualTopic,
  hasVisualMarkdown,
  isVerifiedImageUrl,
  isVisualEnhancementEnabled,
  latestUserMessage,
  markdownImageUrl,
  prepareVisualContext,
  resolveVisualTopic,
  trimRedundantContext,
  visualCacheSize,
  VISUAL_LOOKUP_TIMEOUT_MS,
  withGuaranteedVisualStream,
  type ResolvedVisual,
} from '@/lib/ai/answer-enhancer';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';

const pageFetcher = vi.hoisted(() => ({
  fetchFullPage: vi.fn(),
}));

vi.mock('@/server/search/page-fetcher', () => ({
  fetchFullPage: pageFetcher.fetchFullPage,
}));

const WIKI = 'https://en.wikipedia.org/api/rest_v1/page/summary/';
const JUPITER_IMAGE =
  'https://upload.wikimedia.org/wikipedia/commons/2/2b/Jupiter_and_its_shrunken_Great_Red_Spot.jpg';

type StreamEvent = {
  type: string;
  content?: string;
  step?: string;
  usage?: { mode?: string };
};

const JUPITER_PAYLOAD = {
  type: 'standard',
  title: 'Jupiter',
  description: 'Fifth planet from the Sun',
  extract:
    'Jupiter is the fifth planet from the Sun and the largest in the Solar System. It is a gas giant with a mass more than 2.5 times that of all the other planets combined.',
  originalimage: {
    source: JUPITER_IMAGE,
    width: 1200,
    height: 1200,
  },
  thumbnail: {
    source:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/2/2b/Jupiter_and_its_shrunken_Great_Red_Spot.jpg/330px-Jupiter.jpg',
    width: 330,
  },
  content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Jupiter' } },
};

function chatRequest(
  body: unknown,
  clientKey = 'visual-client',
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

async function readEvents(response: Response): Promise<StreamEvent[]> {
  const raw = await response.text();
  return raw
    .split(/\r?\n\r?\n/)
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice('data: '.length)) as StreamEvent);
}

const answerText = (events: StreamEvent[]) =>
  events
    .filter((event) => event.type === 'delta')
    .map((event) => event.content ?? '')
    .join('');

/** Route upstream calls by host so tests prove which network hop was taken. */
function routeFetch(handlers: { wikipedia?: () => Response; provider?: () => Response }) {
  return vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    if (url.startsWith(WIKI)) {
      return handlers.wikipedia?.() ?? Response.json(JUPITER_PAYLOAD);
    }
    return handlers.provider?.() ?? new Response('unexpected upstream', { status: 500 });
  });
}

function sseProviderAnswer(text: string): Response {
  const frames = text
    .split(/(?<=\.)\s+/)
    .filter(Boolean)
    .map((part) => `data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`);
  return new Response(`${frames.join('')}data: [DONE]\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

const isWikipediaCall = (input: Parameters<typeof fetch>[0]) => String(input).startsWith(WIKI);

beforeEach(() => {
  clearVisualCache();
  resetRateLimitStore();
  pageFetcher.fetchFullPage.mockReset();
  pageFetcher.fetchFullPage.mockImplementation(async (url: string) => ({
    ok: false,
    url,
    status: 0,
    retrievedAt: '2026-12-13T12:00:00.000Z',
    error: 'network_error',
  }));
  vi.stubEnv('OPENAI_API_KEY', '');
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('GROQ_API_KEY', '');
  vi.stubEnv('OPENROUTER_API_KEY', '');
  vi.stubEnv('KAVORA_SERVER_PROVIDERS', 'on');
  vi.stubEnv('KAVORA_VISUALS', 'on');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/* ========================================================================== */
/* Visual intent detection                                                     */
/* ========================================================================== */

describe('visual intent detection', () => {
  it('recognizes explanatory entity questions and extracts a clean topic', () => {
    expect(detectVisualIntent('What is Jupiter?')).toEqual({
      topic: 'Jupiter',
      confidence: 'high',
    });
    expect(extractVisualTopic('How does a volcano work?')).toBe('volcano');
    expect(extractVisualTopic('Explain the Milky Way')).toBe('Milky Way');
    expect(extractVisualTopic('Show me photos of Saturn')).toBe('Saturn');
    expect(extractVisualTopic('Tell me about the Great Barrier Reef')).toBe('Great Barrier Reef');
    expect(extractVisualTopic('What is Jupiter?')).toBe('Jupiter');
  });

  it('skips coding, math, and abstract software prompts for zero overhead', () => {
    const skipped = [
      'fix this TypeScript syntax error',
      'Fix this TypeScript syntax error: const x: number = "a";',
      'Write a Python fibonacci function.',
      'Explain recursion.',
      'Calculate 64 * 64 for capacity sizing.',
      'What is the CAP theorem?',
      'What is a rate limiter?',
      'Refactor this React component to use hooks.',
      'Explain this stack trace: TypeError: Cannot read properties of undefined',
      '```ts\nexport const value = 42;\n```',
      'What is a promise in JavaScript?',
      'What is WebAssembly and how is it sandboxed?',
    ];
    for (const prompt of skipped) {
      expect(detectVisualIntent(prompt), prompt).toBeNull();
    }
  });

  it('skips follow-ups, greetings, and generic references', () => {
    for (const prompt of ['hi', 'what is this?', 'explain that', 'what is more', 'show me']) {
      expect(detectVisualIntent(prompt), prompt).toBeNull();
    }
  });

  it('reads the latest user message, not trailing assistant turns', () => {
    expect(
      latestUserMessage([
        { role: 'user', content: 'What is Jupiter?' },
        { role: 'assistant', content: 'Jupiter is a gas giant.' },
      ]),
    ).toBe('What is Jupiter?');
    expect(latestUserMessage([{ role: 'system', content: 'be nice' }])).toBe('');
  });
});

/* ========================================================================== */
/* Wikipedia resolution + LRU cache                                            */
/* ========================================================================== */

describe('verified Wikipedia visual resolution', () => {
  it('resolves verified photo metadata with a strict fast timeout', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json(JUPITER_PAYLOAD));
    const visual = await resolveVisualTopic('Jupiter', { fetchImpl: fetchMock });

    expect(visual).toMatchObject({
      topic: 'Jupiter',
      title: 'Jupiter',
      description: 'Fifth planet from the Sun',
      imageUrl: JUPITER_IMAGE,
      pageUrl: 'https://en.wikipedia.org/wiki/Jupiter',
      provider: 'wikipedia-rest',
      cached: false,
    });
    expect(visual?.extract).toContain('fifth planet from the Sun');

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(`${WIKI}Jupiter`);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init?.headers).get('Api-User-Agent')).toContain('Kavora');
    expect(VISUAL_LOOKUP_TIMEOUT_MS).toBeLessThanOrEqual(1_200);
  });

  it('serves repeat lookups from the LRU in 0ms without a second fetch', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json(JUPITER_PAYLOAD));
    const first = await resolveVisualTopic('Jupiter', { fetchImpl: fetchMock });
    const second = await resolveVisualTopic('jupiter', { fetchImpl: fetchMock });

    expect(first?.cached).toBe(false);
    expect(second?.cached).toBe(true);
    expect(second?.latencyMs).toBe(0);
    expect(second?.imageUrl).toBe(first?.imageUrl);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(visualCacheSize()).toBeGreaterThan(0);

    clearVisualCache();
    expect(visualCacheSize()).toBe(0);
  });

  it('falls back to a thumbnail and refuses unsafe hosts or offline failures', async () => {
    const thumbnailOnly = await resolveVisualTopic('Jupiter', {
      fetchImpl: vi.fn<typeof fetch>(async () =>
        Response.json({
          ...JUPITER_PAYLOAD,
          originalimage: undefined,
          thumbnail: { source: JUPITER_PAYLOAD.thumbnail.source },
        }),
      ),
      useCache: false,
    });
    expect(thumbnailOnly?.imageUrl).toBe(JUPITER_PAYLOAD.thumbnail.source);

    const unsafe = await resolveVisualTopic('Jupiter', {
      fetchImpl: vi.fn<typeof fetch>(async () =>
        Response.json({
          ...JUPITER_PAYLOAD,
          originalimage: { source: 'https://evil.example.com/jupiter.jpg' },
          thumbnail: { source: '//cdn.example.com/jupiter.png' },
        }),
      ),
      useCache: false,
    });
    expect(unsafe).toBeNull();

    const offline = await resolveVisualTopic('Jupiter', {
      fetchImpl: vi.fn<typeof fetch>(async () => {
        throw new TypeError('offline');
      }),
      useCache: false,
    });
    expect(offline).toBeNull();

    for (const notFound of ['not_found', 'disambiguation']) {
      expect(
        await resolveVisualTopic('Jupiter', {
          fetchImpl: vi.fn<typeof fetch>(async () =>
            Response.json({ type: `https://mediawiki.org/wiki/HyperSwitch/errors/${notFound}` }),
          ),
          useCache: false,
        }),
      ).toBeNull();
    }
  });

  it('validates verified image and page hosts', () => {
    expect(isVerifiedImageUrl(JUPITER_IMAGE)).toBe(true);
    expect(isVerifiedImageUrl('https://upload.wikimedia.org/x/y%20z.jpg')).toBe(true);
    expect(isVerifiedImageUrl('http://upload.wikimedia.org/x.jpg')).toBe(false);
    expect(isVerifiedImageUrl('https://evil.com/x.jpg')).toBe(false);
    expect(isVerifiedImageUrl('https://user:pass@upload.wikimedia.org/x.jpg')).toBe(false);
    expect(isVerifiedImageUrl('javascript:alert(1)')).toBe(false);
    expect(isVerifiedImageUrl(undefined)).toBe(false);
  });
});

/* ========================================================================== */
/* Elite system prompt augmentation                                            */
/* ========================================================================== */

describe('visual response formatting', () => {
  it('builds deterministic Markdown image and caption helpers', () => {
    const visual = {
      topic: 'Jupiter',
      title: 'Jupiter',
      description: 'Fifth planet from the Sun',
      extract: 'Jupiter is the fifth planet from the Sun.',
      pageUrl: 'https://en.wikipedia.org/wiki/Jupiter',
      imageUrl: JUPITER_IMAGE,
      provider: 'wikipedia-rest' as const,
      retrievedAt: '2026-01-01T00:00:00.000Z',
      cached: false,
      latencyMs: 0,
    };
    expect(buildVisualImageMarkdown(visual)).toBe(`![Jupiter — Verified Photo](${JUPITER_IMAGE})`);
    expect(markdownImageUrl(visual)).toBe(JUPITER_IMAGE);
    expect(hasVisualMarkdown(`![x](${JUPITER_IMAGE})`)).toBe(true);
    expect(hasVisualMarkdown('no image here')).toBe(false);
  });
});

/* ========================================================================== */
/* Guaranteed visual Markdown fallback                                        */
/* ========================================================================== */

describe('guaranteed visual Markdown fallback', () => {
  const visual: ResolvedVisual = {
    topic: 'Jupiter',
    title: 'Jupiter',
    description: 'Fifth planet from the Sun',
    extract: 'Jupiter is the fifth planet from the Sun.',
    pageUrl: 'https://en.wikipedia.org/wiki/Jupiter',
    imageUrl: JUPITER_IMAGE,
    provider: 'wikipedia-rest',
    retrievedAt: '2026-01-01T00:00:00.000Z',
    cached: false,
    latencyMs: 0,
  };

  it('prepends the verified photo when the answer has none', () => {
    const answer = '## Jupiter\n\nJupiter is the largest planet in the Solar System.';
    const enriched = ensureVisualMarkdownInAnswer(answer, visual);
    expect(enriched.startsWith(`![Jupiter — Verified Photo](${JUPITER_IMAGE})`)).toBe(true);
    expect(enriched).toContain(
      'Verified reference photo from [Wikipedia](https://en.wikipedia.org/wiki/Jupiter)',
    );
    expect(enriched.endsWith(answer)).toBe(true);
  });

  it('never duplicates a photo the model already placed', () => {
    const answer = `![Jupiter](${JUPITER_IMAGE})\n\nJupiter is a gas giant.`;
    expect(ensureVisualMarkdownInAnswer(answer, visual)).toBe(answer);
    expect(ensureVisualMarkdownInAnswer('Plain answer.', null)).toBe('Plain answer.');
  });

  it('does not delay the streamed answer for a Wikipedia photo lookup', async () => {
    const fetchMock = routeFetch({});
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(
      chatRequest({ messages: [{ role: 'user', content: 'What is Jupiter?' }] }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('X-Kavora-Visual')).toBeNull();

    const events = await readEvents(response);
    const text = answerText(events);
    expect(text).not.toContain(`![Jupiter — Verified Photo](${JUPITER_IMAGE})`);
    expect(text.length).toBeGreaterThan(0);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('streams the live model answer without performing a photo lookup', async () => {
    const fetchMock = routeFetch({
      provider: () => sseProviderAnswer('Jupiter is a gas giant far larger than Earth.'),
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(
      chatRequest(
        { messages: [{ role: 'user', content: 'What is Jupiter?' }], modelId: 'kavora' },
        'live-visual-client',
        { 'x-kavora-provider': 'openai', 'x-kavora-api-key': 'sk-test-visual-key' },
      ),
    );
    const events = await readEvents(response);
    const text = answerText(events);

    expect(text).not.toContain(`![Jupiter — Verified Photo](${JUPITER_IMAGE})`);
    expect(text).toContain('Jupiter is a gas giant');
    expect(fetchMock.mock.calls.some(([url]) => isWikipediaCall(url))).toBe(false);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'meta', usage: expect.objectContaining({ mode: 'live' }) }),
    );
  });

  it('does not duplicate the photo when the live model already includes it', async () => {
    const fetchMock = routeFetch({
      provider: () =>
        sseProviderAnswer(`![Jupiter — Verified Photo](${JUPITER_IMAGE}) Jupiter is huge.`),
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(
      chatRequest(
        // Deep tier keeps the full style prompt; fast turns run with the slim one.
        { messages: [{ role: 'user', content: 'What is Jupiter?' }], modelId: 'kavora-pro' },
        'live-visual-dedup-client',
        { 'x-kavora-provider': 'openai', 'x-kavora-api-key': 'sk-test-visual-key' },
      ),
    );
    const text = answerText(await readEvents(response));
    expect(text.split(JUPITER_IMAGE)).toHaveLength(2);
    expect(text.indexOf('![')).toBe(0);
  });

  it('keeps the upstream system prompt free of forced photo instructions', async () => {
    const fetchMock = routeFetch({ provider: () => sseProviderAnswer('Jupiter is huge.') });
    vi.stubGlobal('fetch', fetchMock);

    await POST(
      chatRequest(
        { messages: [{ role: 'user', content: 'What is Jupiter?' }], modelId: 'kavora-pro' },
        'prompt-visual-client',
        { 'x-kavora-provider': 'openai', 'x-kavora-api-key': 'sk-test-visual-key' },
      ),
    );

    const providerCall = fetchMock.mock.calls.find(([url]) => !isWikipediaCall(url));
    const body = JSON.parse(String(providerCall?.[1]?.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    const system = body.messages
      .filter((message) => message.role === 'system')
      .map((message) => message.content)
      .join('\n');
    expect(system).toContain('Respond naturally and directly');
    expect(system).toContain('Keep everyday replies brief');
    expect(system).not.toContain(`![Jupiter — Verified Photo](${JUPITER_IMAGE})`);
    expect(system).not.toContain('Verified photo Markdown');
  });
});

/* ========================================================================== */
/* Non-visual prompts: zero extra work                                        */
/* ========================================================================== */

describe('non-visual prompts skip visual fetching', () => {
  it('never fetches Wikipedia for coding questions', async () => {
    const fetchMock = routeFetch({});
    vi.stubGlobal('fetch', fetchMock);

    const events = await readEvents(
      await POST(
        chatRequest({
          messages: [{ role: 'user', content: 'fix this TypeScript syntax error' }],
        }),
      ),
    );

    expect(fetchMock.mock.calls.some(([url]) => isWikipediaCall(url))).toBe(false);
    expect(answerText(events)).not.toContain('wikipedia.org');
    expect(events.at(-1)?.type).toBe('done');
  });

  it('still guides natural, direct answers without a visual', async () => {
    const fetchMock = routeFetch({ provider: () => sseProviderAnswer('Use a const assertion.') });
    vi.stubGlobal('fetch', fetchMock);

    await POST(
      chatRequest(
        {
          messages: [{ role: 'user', content: 'fix this TypeScript syntax error' }],
          modelId: 'kavora-pro',
        },
        'craft-client',
        { 'x-kavora-provider': 'openai', 'x-kavora-api-key': 'sk-test-craft-key' },
      ),
    );

    const providerCall = fetchMock.mock.calls.find(([url]) => !isWikipediaCall(url));
    const body = JSON.parse(String(providerCall?.[1]?.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    const system = body.messages
      .filter((message) => message.role === 'system')
      .map((message) => message.content)
      .join('\n');
    expect(system).toContain('Respond naturally and directly');
    expect(system).toContain('Keep everyday replies brief');
    expect(system).not.toContain('Verified photo Markdown');
  });

  it('skips visual enrichment entirely when KAVORA_VISUALS=off', async () => {
    vi.stubEnv('KAVORA_VISUALS', 'off');
    expect(isVisualEnhancementEnabled()).toBe(false);
    // A BYOK turn keeps the engine's own grounding lane out of the way, so any
    // Wikipedia call here could only come from the visuals enhancer.
    const fetchMock = routeFetch({ provider: () => sseProviderAnswer('Jupiter is a gas giant.') });
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(
      chatRequest({ messages: [{ role: 'user', content: 'What is Jupiter?' }] }, 'visuals-off', {
        'x-kavora-provider': 'openai',
        'x-kavora-api-key': 'sk-test-visual-off-key',
      }),
    );
    expect(response.headers.get('X-Kavora-Visual')).toBeNull();
    const events = await readEvents(response);
    expect(answerText(events)).not.toContain('![Jupiter — Verified Photo]');
    expect(fetchMock.mock.calls.some(([url]) => isWikipediaCall(url))).toBe(false);
  });

  it('does not touch web-search turns', async () => {
    vi.stubEnv('TAVILY_SEARCH_API_KEY', 'tvly-test-key-5678');
    vi.stubEnv('OPENAI_API_KEY', 'sk-test-openai-key-1234');
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('api.tavily.com')) {
        return Response.json({
          query: 'jupiter news',
          results: [
            {
              title: 'Jupiter mission',
              url: 'https://www.nasa.gov/jupiter',
              content: 'A new probe launched.',
            },
          ],
        });
      }
      if (url.includes('api.openai.com')) return sseProviderAnswer('A new probe launched [1].');
      return Response.json(JUPITER_PAYLOAD);
    });
    vi.stubGlobal('fetch', fetchMock);

    await POST(
      chatRequest({
        messages: [{ role: 'user', content: 'What is the latest on Jupiter?' }],
        webSearch: true,
      }),
    );
    expect(fetchMock.mock.calls.some(([url]) => isWikipediaCall(url))).toBe(false);
  });
});

/* ========================================================================== */
/* Fast path: transcript trimming                                             */
/* ========================================================================== */

describe('fast-path context trimming', () => {
  it('preserves fenced code and the latest turn while collapsing whitespace bloat', () => {
    const code = '```ts\nconst a = 1;\n\n\nconst b = 2;\n```';
    const messy = `Line one.   \n\n\n\nLine two.${code}`;
    const compacted = compactHistoricalContent(messy);
    expect(compacted).toContain('const a = 1;\n\n\nconst b = 2;');
    expect(compacted).not.toContain('   \n');
    expect(compacted).not.toContain('\n\n\n\n');
    expect(compactHistoricalContent('x'.repeat(50), 20).length).toBeLessThan(60);
  });

  it('keeps the latest user message verbatim and drops duplicate turns', () => {
    const latest = 'What is Jupiter?';
    const trimmed = trimRedundantContext([
      { role: 'user', content: 'Earlier question.   ' },
      { role: 'assistant', content: 'Answer.   ' },
      { role: 'assistant', content: 'Answer.   ' },
      { role: 'user', content: latest },
    ]);
    expect(trimmed.at(-1)).toEqual({ role: 'user', content: latest });
    expect(trimmed.filter((message) => message.content === 'Answer.')).toHaveLength(1);
    expect(trimmed[0]?.content).toBe('Earlier question.');
  });
});

/* ========================================================================== */
/* Stream wrapper unit coverage                                               */
/* ========================================================================== */

describe('withGuaranteedVisualStream', () => {
  const visual: ResolvedVisual = {
    topic: 'Jupiter',
    title: 'Jupiter',
    description: 'Fifth planet from the Sun',
    extract: 'Jupiter is the fifth planet from the Sun.',
    pageUrl: 'https://en.wikipedia.org/wiki/Jupiter',
    imageUrl: JUPITER_IMAGE,
    provider: 'wikipedia-rest',
    retrievedAt: '2026-01-01T00:00:00.000Z',
    cached: false,
    latencyMs: 0,
  };

  const streamOf = (frames: unknown[]) => {
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
        }
        controller.close();
      },
    });
  };

  const collect = async (stream: ReadableStream<Uint8Array>) => {
    const raw = await new Response(stream).text();
    return raw
      .split(/\r?\n\r?\n/)
      .filter((frame) => frame.startsWith('data: '))
      .map((frame) => JSON.parse(frame.slice('data: '.length)) as StreamEvent);
  };

  it('prepends the photo before the answer opens', async () => {
    const events = await collect(
      withGuaranteedVisualStream(
        streamOf([
          { type: 'delta', content: 'Jupiter is' },
          { type: 'delta', content: ' the largest planet.' },
          { type: 'meta', usage: { mode: 'synthesizer' } },
          { type: 'done' },
        ]),
        visual,
      ),
    );
    const text = events
      .filter((event) => event.type === 'delta')
      .map((event) => event.content ?? '')
      .join('');
    expect(text.startsWith(`![Jupiter — Verified Photo](${JUPITER_IMAGE})`)).toBe(true);
    expect(text).toContain('Jupiter is the largest planet.');
    expect(events.filter((event) => event.type === 'done')).toHaveLength(1);
  });

  it('is a no-op without a visual', async () => {
    const source = streamOf([{ type: 'delta', content: 'Plain.' }, { type: 'done' }]);
    expect(withGuaranteedVisualStream(source, null)).toBe(source);
  });

  it('forwards a visual turn that produced no answer text untouched', async () => {
    const events = await collect(
      withGuaranteedVisualStream(
        streamOf([
          { type: 'reasoning', step: 'Searching the web for current sources.' },
          {
            type: 'search',
            status: 'error',
            error: {
              code: 'not_configured',
              message: 'Web search is not configured on this server.',
            },
          },
          { type: 'meta', usage: { mode: 'live' } },
          { type: 'done' },
        ]),
        visual,
      ),
    );
    expect(events.some((event) => event.type === 'delta')).toBe(false);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('prepares context only for visual intents', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json(JUPITER_PAYLOAD));
    const visualContext = await prepareVisualContext('What is Jupiter?', { fetchImpl: fetchMock });
    expect(visualContext?.visual?.imageUrl).toBe(JUPITER_IMAGE);

    const codingContext = await prepareVisualContext('fix this TypeScript syntax error', {
      fetchImpl: fetchMock,
    });
    expect(codingContext).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
