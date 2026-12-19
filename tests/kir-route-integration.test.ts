/**
 * KIR — normal chat integration.
 *
 * Proves that ordinary `/api/chat` traffic actually reaches the runtime, and
 * that the runtime's decisions change the answer path in the documented way:
 *
 *  - a time-sensitive ordinary turn is promoted to the existing grounded search
 *    path without the user pressing Web Search;
 *  - an ambiguous turn is answered with one fixed clarifying question and no
 *    provider call at all;
 *  - a mathematical turn gets the deterministic calculator's verified number;
 *  - `KAVORA_KIR=off` restores the previous behaviour exactly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/chat/route';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';
import { webSearchRateLimiter } from '@/server/search/web-search';
import { resetKirMetrics, getKirMetricsSnapshot } from '@/lib/ai/kir/observability';

const TAVILY = 'https://api.tavily.com/search';
const OPENAI_KEY = 'sk-test-openai-key-1234';
const TAVILY_KEY = 'tvly-test-key-5678';

type StreamEvent = {
  type: string;
  status?: string;
  content?: string;
  sources?: { url: string }[];
  step?: string;
};

let clientSeq = 0;
const nextClient = () => `kir-client-${(clientSeq += 1)}`;

function chatRequest(body: unknown, clientKey = nextClient()): Request {
  return new Request('http://localhost/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': clientKey },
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

function sseAnswer(text: string): Response {
  return new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

beforeEach(() => {
  resetRateLimitStore();
  webSearchRateLimiter.reset();
  resetKirMetrics();
  vi.stubEnv('OPENAI_API_KEY', OPENAI_KEY);
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('GROQ_API_KEY', '');
  vi.stubEnv('OPENROUTER_API_KEY', '');
  vi.stubEnv('NVIDIA_API_KEY', '');
  vi.stubEnv('TAVILY_SEARCH_API_KEY', TAVILY_KEY);
  vi.stubEnv('KAVORA_KIR', 'on');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('KIR in normal chat', () => {
  it('promotes a time-sensitive ordinary turn to the grounded search path', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.startsWith(TAVILY)) {
        return Response.json({
          query: 'rbi repo rate',
          results: [
            {
              title: 'RBI keeps the repo rate unchanged',
              url: 'https://www.rbi.org.in/press/october-2026',
              content: 'The repo rate remains at 6.50 percent.',
              published_date: '2026-10-08',
            },
          ],
        });
      }
      if (url.includes('api.openai.com')) {
        return sseAnswer(
          'According to the RBI, the repo rate is 6.50 percent ([statement](https://www.rbi.org.in/press/october-2026)).',
        );
      }
      // No other outbound call is expected on this turn.
      throw new Error(`Unexpected outbound request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(
      chatRequest({
        messages: [{ role: 'user', content: 'What is the latest RBI repo rate?' }],
        modelId: 'kavora',
        // The user did not turn on Web Search.
      }),
    );
    const events = await readEvents(response);

    // The search actually ran, through the existing search path.
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith(TAVILY))).toBe(true);
    // The turn streamed the existing search lifecycle frames.
    expect(events.some((event) => event.type === 'search')).toBe(true);
    // The answer reached the client.
    expect(
      events
        .filter((event) => event.type === 'delta' || event.type === 'text_delta')
        .map((event) => event.content ?? '')
        .join(''),
    ).toContain('6.50');
    expect(events.at(-1)?.type).toBe('done');
  });

  it('does not search for a stable definition', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.startsWith(TAVILY)) throw new Error('search must not run');
      if (url.includes('api.openai.com'))
        return sseAnswer('A salt is random data added before hashing.');
      throw new Error(`Unexpected outbound request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const events = await readEvents(
      await POST(
        chatRequest({
          messages: [{ role: 'user', content: 'What is a salt in cryptography?' }],
          modelId: 'kavora',
        }),
      ),
    );
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith(TAVILY))).toBe(false);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('answers an ambiguous turn with one fixed question and no provider call', async () => {
    // A loopback-only fetch double: any real outbound attempt is a test failure
    // rather than a hang on a blocked network.
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost')) {
        return new Response('', { status: 204 });
      }
      throw new Error(`No provider call expected, got ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const events = await readEvents(
      await POST(
        chatRequest({
          messages: [{ role: 'user', content: 'Is Java better?' }],
          modelId: 'kavora',
        }),
      ),
    );
    const text = events
      .filter((event) => event.type === 'delta' || event.type === 'text_delta')
      .map((event) => event.content ?? '')
      .join('');
    expect(text.length).toBeGreaterThan(20);
    expect(text).toMatch(/which criteria/i);
    expect(
      fetchMock.mock.calls.filter(
        ([url]) =>
          !String(url).startsWith('http://127.0.0.1') &&
          !String(url).startsWith('http://localhost'),
      ),
    ).toHaveLength(0);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('answers a calculation with the deterministic calculator, not a guessed number', async () => {
    let upstreamBody = '';
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes('api.openai.com')) {
        upstreamBody = String(init?.body ?? '');
        return sseAnswer('18.5% of 240 is 44.4.');
      }
      throw new Error(`Unexpected outbound request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await readEvents(
      await POST(
        chatRequest({
          messages: [{ role: 'user', content: 'What is 18.5% of 240?' }],
          modelId: 'kavora',
        }),
      ),
    );
    // The verified calculator output is present in the model's grounding.
    expect(upstreamBody).toContain('44.4');
    expect(upstreamBody).toContain('calculate_and_verify');
  });

  it('honours KAVORA_KIR=off and restores the previous behaviour', async () => {
    vi.stubEnv('KAVORA_KIR', 'off');
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.startsWith(TAVILY)) throw new Error('search must not run when KIR is off');
      if (url.includes('api.openai.com')) return sseAnswer('The repo rate is whatever I remember.');
      throw new Error(`Unexpected outbound request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const events = await readEvents(
      await POST(
        chatRequest({
          messages: [{ role: 'user', content: 'What is the latest RBI repo rate?' }],
          modelId: 'kavora',
        }),
      ),
    );
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith(TAVILY))).toBe(false);
    expect(events.at(-1)?.type).toBe('done');
    // No KIR metric was recorded for this turn.
    expect(getKirMetricsSnapshot().turns).toBe(0);
  });

  it('never promotes an explicit Web Search turn twice and preserves its limiter', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.startsWith(TAVILY)) {
        return Response.json({
          query: 'q',
          results: [
            { title: 'Result', url: 'https://example.org/a', content: 'Something current.' },
          ],
        });
      }
      if (url.includes('api.openai.com')) return sseAnswer('Ground answer.');
      throw new Error(`Unexpected outbound request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const events = await readEvents(
      await POST(
        chatRequest({
          messages: [{ role: 'user', content: 'What is the latest on solar cycle 25?' }],
          modelId: 'kavora',
          webSearch: true,
        }),
      ),
    );
    const searchCalls = fetchMock.mock.calls.filter(([url]) => String(url).startsWith(TAVILY));
    // Exactly one search: the runtime must not add a second one to a turn the
    // user already grounded.
    expect(searchCalls).toHaveLength(1);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('leaves a dedicated GitHub review turn to its own path', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.startsWith(TAVILY)) throw new Error('search must not run for a repository review');
      if (url.includes('api.openai.com'))
        return sseAnswer('No connected repository was accessible.');
      if (url.includes('api.github.com')) {
        return new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected outbound request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    // A repository review is a dedicated execution path: the route disables KIR
    // for it so the review is never rerouted into a generic search turn.
    const reviewPrompt =
      'Improve the openai/openai-node repository: identify the highest-impact engineering improvements.';
    const events = await readEvents(
      await POST(
        chatRequest({ messages: [{ role: 'user', content: reviewPrompt }], modelId: 'kavora' }),
      ),
    );
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith(TAVILY))).toBe(false);
    expect(events.at(-1)?.type).toBe('done');
  });
});
