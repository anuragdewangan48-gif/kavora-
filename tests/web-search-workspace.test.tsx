import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceShell } from '@/components/layout/WorkspaceShell';
import { SourceList } from '@/components/chat/WebSearch';
import { DEFAULT_SETTINGS, STORAGE_KEY } from '@/lib/workspace-storage';
import type { WorkspaceSnapshot } from '@/types/workspace';
import type { WebSource } from '@/types/web-search';

beforeAll(() => {
  window.matchMedia = vi.fn().mockImplementation(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  window.PointerEvent = MouseEvent as typeof PointerEvent;
  window.HTMLElement.prototype.hasPointerCapture = () => false;
  window.HTMLElement.prototype.setPointerCapture = vi.fn();
  window.HTMLElement.prototype.releasePointerCapture = vi.fn();
});

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const SOURCES: WebSource[] = [
  {
    title: 'Solar cycle 25 peaks',
    url: 'https://www.nasa.gov/solar-cycle-25/',
    domain: 'nasa.gov',
    snippet: 'Sunspot activity reached its predicted maximum.',
    publishedAt: '2026-02-01T00:00:00.000Z',
  },
  {
    title: 'Forecast update',
    url: 'https://www.noaa.gov/forecast',
    domain: 'noaa.gov',
    snippet: 'Updated outlook for the next cycle.',
  },
];
const SEARCH_ANSWER = `According to [NASA](${SOURCES[0]!.url}), the cycle peaked as predicted.`;

function sse(frames: Array<Record<string, unknown>>): Response {
  const body = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const successFrames = () => [
  { type: 'search', status: 'searching', sourceKind: 'search' },
  { type: 'search', status: 'synthesizing', sourceKind: 'search', pagesRead: 1, sources: SOURCES },
  { type: 'delta', content: SEARCH_ANSWER },
  { type: 'search', status: 'complete', sourceKind: 'search', pagesRead: 1, sources: SOURCES },
  {
    type: 'meta',
    usage: { promptTokens: 10, completionTokens: 8, totalTokens: 18, latencyMs: 5, mode: 'live' },
  },
  { type: 'done' },
];

const startThread = () => fireEvent.click(screen.getAllByRole('button', { name: /New thread/ })[0]);
const searchToggle = () => screen.getByRole('button', { name: 'Web Search' });
const composer = () => screen.getByRole('textbox', { name: 'Message Kavora' });

function sendPrompt(text: string) {
  fireEvent.change(composer(), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
}

function requestBodies(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.map(
    ([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>,
  );
}

function seedWorkspace(messages: WorkspaceSnapshot['conversations'][string]) {
  const snapshot: WorkspaceSnapshot = {
    version: 1,
    threads: [
      {
        id: 'thread-search',
        title: 'Solar cycle',
        group: 'Today',
        updatedAt: new Date().toISOString(),
        modelId: 'kavora',
      },
    ],
    conversations: { 'thread-search': messages },
    activeId: 'thread-search',
    modelId: 'kavora',
    settings: { ...DEFAULT_SETTINGS },
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
}

describe('Web Search composer control', () => {
  it('toggles search mode with an accessible pressed state and a description', () => {
    render(<WorkspaceShell />);
    startThread();

    const toggle = searchToggle();
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    const description = document.getElementById(toggle.getAttribute('aria-describedby') ?? '');
    expect(description).toHaveTextContent(/Web search is off/);

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(
      document.getElementById(toggle.getAttribute('aria-describedby') ?? ''),
    ).toHaveTextContent(/Web search is on/);

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
  });

  it('keeps the draft unchanged while search mode is toggled', () => {
    render(<WorkspaceShell />);
    startThread();
    fireEvent.change(composer(), { target: { value: 'Draft that must survive' } });

    fireEvent.click(searchToggle());
    expect(composer()).toHaveValue('Draft that must survive');
    fireEvent.click(searchToggle());
    expect(composer()).toHaveValue('Draft that must survive');
  });

  it('keeps the composer toolbar complete with the search control present', () => {
    render(<WorkspaceShell />);
    startThread();
    expect(searchToggle()).toBeInTheDocument();
    expect(screen.getByTestId('command-menu-trigger')).toBeInTheDocument();
  });

  it('sends a normal chat turn without contacting /api/chat when search is off', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    render(<WorkspaceShell />);
    startThread();

    sendPrompt('Plain question');

    expect(screen.getByLabelText('Your message')).toHaveTextContent('Plain question');
    expect(screen.queryByText('Web search')).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('search execution and sources', () => {
  it('runs a real search turn, shows sources, and renders descriptive inline links', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sse(successFrames()));
    vi.stubGlobal('fetch', fetchMock);
    render(<WorkspaceShell />);
    startThread();

    fireEvent.click(searchToggle());
    sendPrompt('When did solar cycle 25 peak?');

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][0]).toBe('/api/chat');
    expect(requestBodies(fetchMock)[0]).toMatchObject({ webSearch: true });

    const sources = await screen.findByRole('region', { name: 'Sources' });
    const trigger = within(sources).getByRole('button', { name: /2 sources/i });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveAttribute(
      'title',
      '1 of 2 result pages were fetched and read; other sources may be snippets only.',
    );
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const cards = within(sources).getAllByRole('link');
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveAttribute('href', 'https://www.nasa.gov/solar-cycle-25/');
    expect(cards[0]).toHaveAttribute('target', '_blank');
    expect(cards[0]).toHaveAttribute('rel', expect.stringContaining('noopener'));
    expect(
      within(sources).queryByText('Sunspot activity reached its predicted maximum.'),
    ).not.toBeInTheDocument();
    expect(
      within(sources).queryByText(/Built from search result snippets/),
    ).not.toBeInTheDocument();

    const inlineLink = screen.getByRole('link', { name: 'NASA' });
    expect(inlineLink).toHaveAttribute('href', SOURCES[0]!.url);
    expect(inlineLink).toHaveAttribute('target', '_blank');
    expect(inlineLink).toHaveAttribute('rel', expect.stringContaining('noopener'));
    expect(screen.queryByRole('link', { name: '1' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Your message')).toHaveTextContent(
      'When did solar cycle 25 peak?',
    );
  });

  it('renders the search approach separately from a structured report', async () => {
    const summary = 'I will compare the sources with established background.';
    const report = [
      '## Solar cycles',
      '- Solar activity varies over time.',
      `- [NASA](${SOURCES[0]!.url}) reports a peak.`,
    ].join('\n');
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          sse([
            { type: 'search', status: 'searching' },
            { type: 'search', status: 'synthesizing', sources: SOURCES },
            { type: 'thought_delta', content: summary },
            { type: 'thought_end' },
            { type: 'text_delta', content: report },
            { type: 'search', status: 'complete', sources: SOURCES },
            { type: 'done' },
          ]),
        ),
    );
    render(<WorkspaceShell />);
    startThread();
    fireEvent.click(searchToggle());
    sendPrompt('Explain solar cycles and compare the latest reports.');

    const heading = await screen.findByRole('heading', { name: 'Solar cycles', level: 2 });
    const answer = heading.closest('.kv-msg-prose') as HTMLElement;
    expect(within(answer).getAllByRole('listitem')).toHaveLength(2);
    expect(within(answer).getByRole('link', { name: 'NASA' })).toHaveAttribute(
      'href',
      SOURCES[0]!.url,
    );
    expect(answer).not.toHaveTextContent(summary);
    // The approach lives in the Reasoning card: it auto-collapses once the
    // answer lands, and the live-timer trigger reopens it on demand.
    const trigger = screen.getByRole('button', { name: /Thought for|Thinking/ });
    if (trigger.getAttribute('aria-expanded') === 'false') {
      fireEvent.click(trigger);
    }
    expect(screen.getByText(summary)).toBeInTheDocument();
  });

  it('stops an in-flight search without leaving a spinning status behind', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>(() => undefined)),
    );
    render(<WorkspaceShell />);
    startThread();
    fireEvent.click(searchToggle());
    sendPrompt('Stop me mid-search');

    expect(await screen.findByText(/Searching the web/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Stop response' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('The search was interrupted');
    expect(screen.queryByText(/Searching the web/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('never fires a second search while one is in flight', async () => {
    const fetchMock = vi.fn(() => new Promise<Response>(() => undefined));
    vi.stubGlobal('fetch', fetchMock);
    render(<WorkspaceShell />);
    startThread();

    fireEvent.click(searchToggle());
    sendPrompt('First question');
    fireEvent.change(composer(), { target: { value: 'Second question' } });
    fireEvent.keyDown(composer(), { key: 'Enter' });
    fireEvent.keyDown(composer(), { key: 'Enter' });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: 'Stop response' })).toBeInTheDocument();
  });

  it('does not render unsafe source links', () => {
    const unsafe: WebSource[] = [
      { title: 'Bad', url: 'javascript:alert(1)', domain: 'x', snippet: 'no' },
      SOURCES[0],
    ];
    render(<SourceList messageId="m1" sources={unsafe} />);
    fireEvent.click(screen.getByRole('button', { name: /1 source/i }));
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', 'https://www.nasa.gov/solar-cycle-25/');
  });

  it('reports a provider error honestly with no answer text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sse([
          { type: 'search', status: 'searching' },
          {
            type: 'search',
            status: 'error',
            error: { code: 'provider_error', message: 'The search provider returned an error.' },
          },
          { type: 'done' },
        ]),
      ),
    );
    render(<WorkspaceShell />);
    startThread();
    fireEvent.click(searchToggle());
    sendPrompt('Anything');

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The search provider returned an error.',
    );
    expect(screen.queryByRole('region', { name: 'Sources' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('retries the same prompt with search still on, after a rate limit', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'Too many web searches.' } }),
          {
            status: 429,
            headers: { 'content-type': 'application/json' },
          },
        ),
      )
      .mockResolvedValueOnce(sse(successFrames()));
    vi.stubGlobal('fetch', fetchMock);
    render(<WorkspaceShell />);
    startThread();
    fireEvent.click(searchToggle());
    sendPrompt('Retry me please');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Web search is busy right now/);
    expect(screen.getByLabelText('Your message')).toHaveTextContent('Retry me please');

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await screen.findByRole('region', { name: 'Sources' });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [first, second] = requestBodies(fetchMock);
    expect(second).toMatchObject({ webSearch: true });
    expect(second.messages).toEqual(first.messages);
  });
});

describe('persistence and revisiting', () => {
  it('restores a finished search answer with its sources and search mode', async () => {
    seedWorkspace([
      { id: 'u1', role: 'user', content: 'Solar cycle question', webSearch: true },
      {
        id: 'a1',
        role: 'assistant',
        content: 'It peaked as predicted [1].',
        status: 'complete',
        search: { status: 'complete', sources: SOURCES },
      },
    ]);
    render(<WorkspaceShell />);
    // Fresh empty chat on initial load; saved thread is in the sidebar, not auto-opened
    await screen.findByRole('heading', { name: 'What are you working on?' });
    fireEvent.click(screen.getByRole('button', { name: 'Solar cycle' }));

    const sources = await screen.findByRole('region', { name: 'Sources' });
    fireEvent.click(within(sources).getByRole('button', { name: /2 sources/i }));
    expect(within(sources).getAllByRole('link')[0]).toHaveAttribute('href', SOURCES[0].url);
    // Previously saved turns with numeric citations still link to their source cards.
    expect(screen.getByRole('link', { name: '1' })).toHaveAttribute('href', '#source-a1-1');
    expect(screen.getByLabelText('Your message')).toHaveTextContent('Solar cycle question');
    expect(screen.getByText('Searched the web')).toBeInTheDocument();
  });

  it('restores an interrupted search as a retryable error instead of an endless spinner', async () => {
    seedWorkspace([
      { id: 'u1', role: 'user', content: 'Interrupted question', webSearch: true },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        status: 'streaming',
        search: { status: 'searching' },
      },
    ]);
    render(<WorkspaceShell />);
    // Fresh empty chat on initial load; open the saved thread
    await screen.findByRole('heading', { name: 'What are you working on?' });
    fireEvent.click(screen.getByRole('button', { name: 'Solar cycle' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('The search was interrupted');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByText(/Searching the web/)).not.toBeInTheDocument();
  });

  it('resubmitting an edited search turn keeps search mode on', async () => {
    seedWorkspace([
      { id: 'u1', role: 'user', content: 'Original search question', webSearch: true },
      {
        id: 'a1',
        role: 'assistant',
        content: 'Old answer',
        status: 'complete',
        search: { status: 'complete', sources: SOURCES },
      },
    ]);
    const fetchMock = vi.fn().mockResolvedValue(sse(successFrames()));
    vi.stubGlobal('fetch', fetchMock);
    render(<WorkspaceShell />);
    // Fresh empty chat on initial load; open the saved thread
    await screen.findByRole('heading', { name: 'What are you working on?' });
    fireEvent.click(screen.getByRole('button', { name: 'Solar cycle' }));

    fireEvent.click(await screen.findByRole('button', { name: 'Edit and resubmit message' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit message' }), {
      target: { value: 'Edited search question' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Resubmit' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(requestBodies(fetchMock)[0]).toMatchObject({ webSearch: true });
    expect(requestBodies(fetchMock)[0].messages).toEqual([
      { role: 'user', content: 'Edited search question' },
    ]);
  });

  it('regenerating a plain turn never starts a web search', async () => {
    seedWorkspace([
      { id: 'u1', role: 'user', content: 'Plain question' },
      { id: 'a1', role: 'assistant', content: 'Plain answer', status: 'complete' },
    ]);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    render(<WorkspaceShell />);
    // Fresh empty chat on initial load; open the saved thread
    await screen.findByRole('heading', { name: 'What are you working on?' });
    fireEvent.click(screen.getByRole('button', { name: 'Solar cycle' }));

    await screen.findByLabelText('Your message');
    const turn = document.getElementById('turn-a1') as HTMLElement;
    await act(async () => {
      fireEvent.click(within(turn).getByRole('button', { name: 'Regenerate response' }));
    });

    expect(screen.queryByRole('region', { name: 'Sources' })).not.toBeInTheDocument();
    expect(screen.queryByText('Web search')).not.toBeInTheDocument();
    // Search-off turns never reach the search-aware server path.
    expect(
      fetchMock.mock.calls.every(([, init]) => !String(init?.body ?? '').includes('webSearch')),
    ).toBe(true);
  });
});
