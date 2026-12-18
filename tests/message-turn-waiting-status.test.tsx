/**
 * The named pre-first-token wait.
 *
 * While a lane is silent the turn shows the route's own copy ("Waiting for
 * Gemini 3.8 Flash…", then "Still waiting…", then a line that offers the way
 * out) instead of an unexplained sweep — and exactly one active indicator, so
 * the reasoning skeleton never stacks on top of it. The line is gone the moment
 * the turn has text of its own.
 */
import { createElement } from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MessageTurn } from '@/components/chat/MessageTurn';
import type { Message, MessageStatusLine } from '@/types/workspace';

const noop = () => {};

function statusLine(overrides: Partial<MessageStatusLine> = {}): MessageStatusLine {
  return {
    phase: 'waiting',
    message: 'Waiting for Gemini 3.8 Flash…',
    elapsedMs: 0,
    ...overrides,
  };
}

function turn(overrides: Partial<Message> = {}) {
  return render(
    createElement(MessageTurn, {
      message: { id: 'a1', role: 'assistant', content: '', status: 'streaming', ...overrides },
      busy: true,
      onRevise: noop,
      onBranch: noop,
    }),
  );
}

const waitLine = (container: HTMLElement) => container.querySelector('.kv-status-line');

describe('named pre-first-token wait', () => {
  it('names the wait and owns the single active indicator', () => {
    const { container } = turn({ statusLine: statusLine() });

    const line = waitLine(container);
    expect(line).not.toBeNull();
    expect(line).toHaveTextContent('Waiting for Gemini 3.8 Flash…');
    expect(line).toHaveAttribute('data-status-line', 'waiting');
    expect(container.querySelectorAll('[data-streaming-indicator="true"]')).toHaveLength(1);
    // The generic skeleton must not stack on top of the named wait.
    expect(container.querySelector('[data-thinking-skeleton="true"]')).toBeNull();
  });

  it('renders the escalation copy verbatim, including the way out', () => {
    const { container } = turn({
      statusLine: statusLine({
        phase: 'slow',
        message: 'Gemini 3.8 Flash has not answered yet. You can stop and retry.',
        elapsedMs: 15_000,
      }),
    });

    const line = waitLine(container);
    expect(line).toHaveAttribute('data-status-line', 'slow');
    expect(line).toHaveTextContent('You can stop and retry');
  });

  it('goes away as soon as the answer has text', () => {
    const { container } = turn({ content: 'Done.', statusLine: statusLine() });

    expect(waitLine(container)).toBeNull();
  });

  it('gives the slot to a search turn that already explains itself', () => {
    const { container } = turn({
      statusLine: statusLine(),
      search: { status: 'searching' },
    });

    expect(waitLine(container)).toBeNull();
  });
});
