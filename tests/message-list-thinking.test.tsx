/**
 * Tool activity in the turn surface.
 *
 * While a connected plugin runs, the turn names it ("Checking GitHub…") on the
 * tool card instead of showing an unexplained sweep. When it finishes, the
 * card settles to its own label with a status badge. A turn that has already
 * produced text keeps its prose; the activity card appears above it.
 */
import { createElement } from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MessageList } from '@/components/chat/MessageList';
import { MessageTurn } from '@/components/chat/MessageTurn';
import type { Message, MessageToolActivity } from '@/types/workspace';

const noop = () => {};

const activity = (overrides: Partial<MessageToolActivity> = {}): MessageToolActivity => ({
  name: 'plugin_github_issues_list',
  provider: 'github',
  label: 'GitHub · List issues',
  state: 'running',
  ...overrides,
});

function streamingMessage(overrides: Partial<Message> = {}): Message {
  return { id: 'a1', role: 'assistant', content: '', status: 'streaming', ...overrides };
}

function renderTurn(message: Message, extra: Partial<Parameters<typeof MessageTurn>[0]> = {}) {
  return render(
    createElement(MessageTurn, {
      message,
      busy: true,
      onRevise: noop,
      onBranch: noop,
      ...extra,
    }),
  );
}

const toolCard = (container: HTMLElement) =>
  container.querySelector('[data-tool="plugin_github_issues_list"]');
const reasoningBlock = (container: HTMLElement) =>
  container.querySelector('.message-turn > [data-slot="collapsible"]:not([data-tool])');

describe('tool activity while a plugin runs', () => {
  it('names the running tool on its card instead of showing the generic sweep', () => {
    const { container } = renderTurn(streamingMessage({ tools: [activity()] }));

    const card = toolCard(container);
    expect(card).not.toBeNull();
    expect(card).toHaveTextContent('Checking GitHub…');
    expect(card).toHaveTextContent('Running');
    expect(card).toHaveAttribute('data-streaming-indicator', 'true');
    // One active indicator only: the activity card replaces the sweep.
    expect(container.querySelector('.kv-msg-thinking')).toBeNull();
    expect(container.querySelectorAll('[data-streaming-indicator="true"]')).toHaveLength(1);
    // The label is readable content, not a second live region.
    expect(card).not.toHaveAttribute('role');
    expect(card).not.toHaveAttribute('aria-live');
  });

  it('never competes with web search or deep research progress', () => {
    const search = renderTurn(
      streamingMessage({
        tools: [activity()],
        search: { status: 'searching', sources: [] },
      }),
    );
    expect(screen.getByRole('status')).toHaveTextContent(/Searching the web/);
    expect(search.container.querySelectorAll('[data-streaming-indicator="true"]')).toHaveLength(1);
    expect(
      toolCard(search.container)?.querySelector('[data-streaming-indicator="true"]'),
    ).toBeNull();

    const research = renderTurn(
      streamingMessage({ tools: [activity()], research: { status: 'planning' } }),
    );
    expect(research.container.querySelectorAll('[data-streaming-indicator="true"]')).toHaveLength(
      1,
    );
    expect(
      toolCard(research.container)?.querySelector('[data-streaming-indicator="true"]'),
    ).toBeNull();
  });

  it('switches back to the optimistic reasoning when the running tool settles and no text exists yet', () => {
    const { container, rerender } = renderTurn(streamingMessage({ tools: [activity()] }));
    expect(toolCard(container)).toHaveTextContent('Checking GitHub…');

    rerender(
      createElement(MessageTurn, {
        message: streamingMessage({
          tools: [activity({ state: 'succeeded', durationMs: 240 })],
        }),
        busy: true,
        onRevise: noop,
        onBranch: noop,
      }),
    );
    expect(toolCard(container)).toHaveTextContent('Completed');
    const reasoning = reasoningBlock(container);
    expect(reasoning).not.toBeNull();
    expect(reasoning).toHaveAttribute('data-state', 'open');
    expect(reasoning).toHaveAttribute('data-streaming-indicator', 'true');
    expect(reasoning).toHaveTextContent('Thinking...');
  });

  it('keeps streaming prose above a running tool card', () => {
    const { container } = renderTurn(
      streamingMessage({ content: 'Here is the summary', tools: [activity()] }),
    );
    expect(toolCard(container)).toHaveTextContent('Checking GitHub…');
    expect(container.querySelector('.kv-msg-prose')).toHaveTextContent('Here is the summary');
    expect(container.querySelector('.kv-msg-thinking')).toBeNull();
  });

  it('lists completed tool cards with their own labels on a finished turn', () => {
    const { container } = renderTurn(
      streamingMessage({
        content: 'Two issues are open.',
        status: 'complete',
        tools: [
          activity({ state: 'succeeded', durationMs: 240 }),
          activity({
            name: 'plugin_linear_issues_list',
            provider: 'linear',
            label: 'Linear · List issues',
            state: 'failed',
            durationMs: 90,
          }),
        ],
      }),
    );
    const cards = container.querySelectorAll('[data-tool]');
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveTextContent('GitHub · List issues');
    expect(cards[0]).toHaveTextContent('Completed');
    expect(cards[1]).toHaveTextContent('Linear · List issues');
    // A failed call is reported as a failure, never as a success.
    expect(cards[1]).toHaveTextContent('Error');
    expect(cards[1]).not.toHaveTextContent('Completed');
    // No thought transcript exists for this turn, so no progress details block.
    expect(container.querySelector('details.kv-msg-reasoning')).toBeNull();
  });
});

describe('optimistic ThinkingBlock on send', () => {
  it('shows the expanded ThinkingBlock with pulsing "Thinking..." immediately after send, before any message exists', () => {
    const { container } = render(
      createElement(MessageList, {
        messages: [{ id: 'u1', role: 'user', content: 'Hi' }] as Message[],
        busy: true,
        onRevise: noop,
        onBranch: noop,
      }),
    );
    const block = container.querySelector('.kv-msg-thought');
    expect(block).not.toBeNull();
    expect(block).toHaveAttribute('data-open', 'true');
    expect(block).toHaveAttribute('data-active', 'true');
    expect(block).toHaveTextContent('Thinking...');
    expect(block).toHaveAttribute('data-streaming-indicator', 'true');
    // The single sr-only live region still owns the announcement.
    expect(screen.getAllByRole('status')).toHaveLength(1);
  });

  it('keeps the named tool card while a plugin runs', () => {
    const { container } = render(
      createElement(MessageList, {
        messages: [
          { id: 'u1', role: 'user', content: 'List issues' },
          streamingMessage({ tools: [activity()] }),
        ] as Message[],
        busy: true,
        onRevise: noop,
        onBranch: noop,
      }),
    );
    expect(container.querySelector('[data-tool="plugin_github_issues_list"]')).toHaveTextContent(
      'Checking GitHub…',
    );
    expect(container.querySelectorAll('[data-streaming-indicator="true"]')).toHaveLength(1);
  });
});
