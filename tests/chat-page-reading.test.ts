import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChatStream } from '@/lib/ai/engine';
import type { ValidatedChatRequest } from '@/lib/ai/validation';

const pageFetcher = vi.hoisted(() => ({
  fetchFullPage: vi.fn(),
}));

vi.mock('@/server/search/page-fetcher', () => ({
  fetchFullPage: pageFetcher.fetchFullPage,
}));

type Event = { type: string; [key: string]: unknown };
type ProviderMessage = { role: string; content: string };

const OPENAI_KEY = 'sk-page-reading-test-0001';
const TAVILY_KEY = 'tvly-page-reading-test-0001';
const PAGE_URL = 'https://example.com/field-report';
const PAGE_TITLE = 'Nimbus Field Report';
const PAGE_TEXT =
  'The Nimbus battery achieved an energy density of 412 watt-hours per kilogram during its 2025 validation run. Independent reviewers reproduced the headline number under IEC 62660-3 test conditions.';

function pageResult(url: string, text = PAGE_TEXT) {
  return {
    ok: true,
    url,
    status: 200,
    retrievedAt: '2026-12-13T12:00:00.000Z',
    title: PAGE_TITLE,
    text,
    bytes: text.length,
    contentType: 'text/html; charset=utf-8',
  };
}

function openAIStream(text: string): Response {
  return new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

function tavilyResponse(url = PAGE_URL): Response {
  return Response.json({
    results: [
      {
        title: PAGE_TITLE,
        url,
        content: 'The page summarizes the Nimbus battery validation.',
        score: 0.95,
      },
    ],
  });
}

function chatRequest(content: string, options: { webSearch?: boolean } = {}): ValidatedChatRequest {
  return {
    messages: [{ role: 'user', content }],
    modelId: 'kavora',
    extendedThinking: false,
    providerConfig: { provider: 'openai', apiKey: OPENAI_KEY },
    ...(options.webSearch ? { webSearch: true } : {}),
  };
}

async function readEvents(stream: ReadableStream<Uint8Array>): Promise<Event[]> {
  return (await new Response(stream).text())
    .split(/\r?\n\r?\n/)
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice('data: '.length)) as Event);
}

function providerMessages(fetchMock: ReturnType<typeof vi.fn<typeof fetch>>): ProviderMessage[] {
  const call = fetchMock.mock.calls.find(([input]) => String(input).includes('api.openai.com'));
  const body = JSON.parse(String(call?.[1]?.body)) as { messages: ProviderMessage[] };
  return body.messages;
}

beforeEach(() => {
  pageFetcher.fetchFullPage.mockReset();
  pageFetcher.fetchFullPage.mockImplementation(async (url: string) => pageResult(url));
  vi.stubEnv('OPENAI_API_KEY', '');
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('GROQ_API_KEY', '');
  vi.stubEnv('OPENROUTER_API_KEY', '');
  vi.stubEnv('TAVILY_SEARCH_API_KEY', TAVILY_KEY);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('live page reading in chat', () => {
  it('reads an explicitly shared URL in ordinary chat and grounds the model in its page text', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('api.openai.com'))
        return openAIStream('The report gives a figure of 412 Wh/kg.');
      throw new Error(`Unexpected outbound request: ${url}`);
    });

    const events = await readEvents(
      createChatStream(chatRequest(`Summarize this page: ${PAGE_URL}`), { fetchImpl: fetchMock }),
    );

    expect(pageFetcher.fetchFullPage).toHaveBeenCalledWith(
      PAGE_URL,
      expect.objectContaining({
        maxTextChars: expect.any(Number),
        signal: expect.any(AbortSignal),
      }),
    );
    const pageStatus = events.find(
      (event) => event.type === 'search' && event.status === 'complete',
    );
    expect(pageStatus).toMatchObject({
      sourceKind: 'page',
      pagesRead: 1,
      sources: [{ title: PAGE_TITLE, url: PAGE_URL, domain: 'example.com' }],
    });

    const messages = providerMessages(fetchMock);
    const grounding = messages.findLast(({ role }) => role === 'user')?.content ?? '';
    const system = messages.find(({ role }) => role === 'system')?.content ?? '';
    expect(grounding).toContain(PAGE_TEXT);
    expect(grounding).toContain('<web_pages>');
    expect(system).toContain("does not prove reachability from the user's country");
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('api.tavily.com'))).toBe(
      false,
    );
  });

  it('reads search-result pages as well as snippets during Web Search', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.startsWith('https://api.tavily.com/search')) return tavilyResponse();
      if (url.includes('api.openai.com'))
        return openAIStream('The report gives a figure of 412 Wh/kg.');
      throw new Error(`Unexpected outbound request: ${url}`);
    });

    const events = await readEvents(
      createChatStream(
        chatRequest('What does the Nimbus Field Report say about battery density?', {
          webSearch: true,
        }),
        { fetchImpl: fetchMock },
      ),
    );

    expect(pageFetcher.fetchFullPage).toHaveBeenCalledWith(
      PAGE_URL,
      expect.objectContaining({
        maxTextChars: expect.any(Number),
        signal: expect.any(AbortSignal),
      }),
    );
    const pageStatus = events.find(
      (event) => event.type === 'search' && event.status === 'complete',
    );
    expect(pageStatus).toMatchObject({
      sourceKind: 'search',
      pagesRead: 1,
      sources: [{ title: PAGE_TITLE, url: PAGE_URL }],
    });

    const messages = providerMessages(fetchMock);
    const grounding = messages.findLast(({ role }) => role === 'user')?.content ?? '';
    const system = messages.find(({ role }) => role === 'system')?.content ?? '';
    expect(grounding).toContain('The page summarizes the Nimbus battery validation.');
    expect(grounding).toContain(PAGE_TEXT);
    expect(system).toContain(
      'Only claim you opened or read a source when its page text is included',
    );

    const streamedSearchEvent = events.find(
      (event) => event.type === 'search' && event.status === 'synthesizing',
    );
    expect(JSON.stringify(streamedSearchEvent)).not.toContain(PAGE_TEXT);
  });
});
