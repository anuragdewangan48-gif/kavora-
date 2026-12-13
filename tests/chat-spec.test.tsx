import { createElement } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MemoizedMarkdown } from '@/components/chat/MemoizedMarkdown';
import { MessageList } from '@/components/chat/MessageList';
import { SearchErrorNotice, SearchStatusLine, SourceList } from '@/components/chat/WebSearch';
import type { WebSource } from '@/types/web-search';

const SOURCES: WebSource[] = [
  {
    title: 'Solar cycle 25 peaks',
    url: 'https://www.nasa.gov/solar-cycle-25/',
    domain: 'nasa.gov',
    snippet: 'Sunspot activity reached its predicted maximum.',
  },
  {
    title: 'Forecast update',
    url: 'https://www.noaa.gov/forecast',
    domain: 'noaa.gov',
    snippet: 'Updated outlook for the next cycle.',
  },
];

const noop = () => {};

describe('chat spec', () => {
  it('renders sources collapsed by default and expands on click', () => {
    render(createElement(SourceList, { messageId: 'm1', sources: SOURCES }));
    const trigger = screen.getByRole('button', { name: /2 sources/i });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    expect(trigger).toHaveAttribute(
      'title',
      'Built from search result snippets. The pages themselves were not opened or verified.',
    );
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByRole('link')).toHaveLength(2);
  });

  it('renders inline citations as circle chips', () => {
    const { container } = render(
      createElement(MemoizedMarkdown, {
        content: 'Peak [1](#source-m1-1) confirmed.',
        sources: [{ domain: 'nasa.gov', title: 'Solar cycle 25 peaks' }],
      }),
    );
    const pill = screen.getByRole('link', { name: '1' });
    expect(pill.className).toContain('kv-msg-citation');
    expect(pill.className).toContain('citation-ref');
    expect(pill).toHaveAttribute('title', 'nasa.gov — Solar cycle 25 peaks');
    expect(container.querySelector('a.citation-ref')).toBe(pill);
  });

  it('shows Retry only when retryable', () => {
    const { rerender } = render(
      createElement(SearchErrorNotice, {
        error: { code: 'provider_error', message: 'The search provider returned an error.' },
        busy: false,
        onRetry: noop,
      }),
    );
    expect(screen.getByRole('alert')).toHaveTextContent('The search provider returned an error.');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();

    rerender(
      createElement(SearchErrorNotice, {
        error: { code: 'invalid_query', message: 'Enter a search query.' },
        busy: false,
      }),
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a search query.');
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });

  it('renders message.error defensively with Retry only when retryable', () => {
    const retryable = {
      id: 'a1',
      role: 'assistant' as const,
      content: 'Partial answer',
      status: 'error' as const,
      error: { code: 'provider_error', message: 'Something went wrong.' },
    };
    const { container, rerender } = render(
      createElement(MessageList, {
        messages: [retryable],
        busy: false,
        onRevise: noop,
        onBranch: noop,
      }),
    );
    expect(container.querySelector('.kv-src-error')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();

    rerender(
      createElement(MessageList, {
        messages: [
          {
            id: 'a2',
            role: 'assistant' as const,
            content: 'Partial answer',
            status: 'error' as const,
            error: { code: 'invalid_query', message: 'Bad query.' },
          },
        ],
        busy: false,
        onRevise: noop,
        onBranch: noop,
      }),
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Bad query.');
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });

  it('shows no streaming caret', () => {
    const { container } = render(
      createElement(MessageList, {
        messages: [
          { id: 'u1', role: 'user', content: 'Hi' },
          { id: 'a1', role: 'assistant', content: 'Streaming reply...', status: 'streaming' },
        ],
        busy: true,
        onRevise: noop,
        onBranch: noop,
      }),
    );
    expect(container.querySelectorAll('.is-streaming')).toHaveLength(0);
    expect(container.querySelector('.kv-msg-prose')).not.toBeNull();
    expect(container.querySelector('.kv-msg-prose')!.className).not.toContain('is-streaming');
  });

  it('shows the expanded ThinkingBlock with "Thinking..." and no dots before the first token', () => {
    const { container } = render(
      createElement(MessageList, {
        messages: [
          { id: 'u1', role: 'user', content: 'Hi' },
          { id: 'a1', role: 'assistant', content: '', status: 'streaming' },
        ],
        busy: true,
        onRevise: noop,
        onBranch: noop,
      }),
    );
    expect(screen.getByText('Thinking...')).toBeInTheDocument();
    const thinking = container.querySelector('.kv-msg-thought');
    expect(thinking).toHaveAttribute('data-open', 'true');
    expect(thinking).toHaveAttribute('data-active', 'true');
    expect(thinking).toHaveAttribute('data-streaming-indicator', 'true');
    // Plain content, not a second live region: MessageList's sr-only status
    // ("Kavora is responding") owns the announcement for the whole response.
    expect(thinking).not.toHaveAttribute('role');
    expect(thinking).not.toHaveAttribute('aria-live');
    expect(thinking).not.toHaveAttribute('aria-hidden');
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status')).toHaveTextContent('Kavora is responding');
    expect(container.querySelectorAll('.kv-msg-thinking-dot')).toHaveLength(0);
    expect(container.querySelector('.kv-msg-thinking-dots')).toBeNull();
    expect(container.querySelector('.kavora-thinking-orb')).toBeNull();
    expect(container.querySelector('.kavora-thinking-shimmer')).toBeNull();
  });

  it('shows SearchStatusLine with Globe and animated ellipsis, no pulsing dot', () => {
    const { container } = render(
      createElement(SearchStatusLine, { status: 'searching', sourceCount: 0 }),
    );
    expect(screen.getByRole('status')).toHaveTextContent(/Searching the web/);
    expect(container.querySelector('.kv-src-status svg')).not.toBeNull();
    expect(container.querySelector('.kv-src-ellipsis')).not.toBeNull();
    expect(container.querySelector('.search-status-dot')).toBeNull();
  });

  it('shows page-read progress while synthesizing search results', () => {
    render(
      createElement(SearchStatusLine, {
        status: 'synthesizing',
        sourceCount: 2,
        sourceKind: 'search',
        pagesRead: 1,
      }),
    );
    expect(screen.getByRole('status')).toHaveTextContent(/Using 1 page from 2 web results/);
  });

  it('shows Searched the web before the action row for search turns', () => {
    render(
      createElement(MessageList, {
        messages: [
          {
            id: 'a1',
            role: 'assistant',
            content: 'Answer [1].',
            status: 'complete',
            search: { status: 'complete', sources: SOURCES },
          },
        ],
        busy: false,
        onRevise: noop,
        onBranch: noop,
      }),
    );
    expect(screen.getByText('Searched the web')).toBeInTheDocument();
  });

  it('shows Show progress only when thoughts exist', () => {
    const { container, rerender } = render(
      createElement(MessageList, {
        messages: [{ id: 'a1', role: 'assistant', content: 'Answer', status: 'complete' }],
        busy: false,
        onRevise: noop,
        onBranch: noop,
      }),
    );
    expect(container.querySelector('.kv-msg-reasoning')).toBeNull();
    expect(screen.queryByText(/Show progress/)).not.toBeInTheDocument();

    rerender(
      createElement(MessageList, {
        messages: [
          {
            id: 'a1',
            role: 'assistant',
            content: 'Answer',
            status: 'complete',
            thoughts: ['Step one'],
          },
        ],
        busy: false,
        onRevise: noop,
        onBranch: noop,
      }),
    );
    expect(screen.getByText(/Show progress/)).toBeInTheDocument();
  });
});
