/** The always-visible thinking block; no simulated or delayed tokens. */
import { createElement, type ReactElement } from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { formatThoughtDuration, ThinkingBlock } from '@/components/chat/ThinkingBlock';
import { MessageTurn } from '@/components/chat/MessageTurn';
import type { Message } from '@/types/workspace';

const noop = () => {};

function block(props: { text: string; active: boolean; streaming?: boolean }): ReactElement {
  return createElement(ThinkingBlock, props);
}

function turn(message: Message) {
  return createElement(MessageTurn, {
    message,
    busy: message.status === 'streaming',
    onRevise: noop,
    onBranch: noop,
  });
}

describe('ThinkingBlock', () => {
  it('shows an optimistic skeleton shimmer saying "Thinking..." when empty and active, then replaces it on the first thought_delta', () => {
    const { container, rerender } = render(block({ text: '', active: true, streaming: true }));

    const root = container.querySelector('.kv-msg-thought')!;
    expect(root).toHaveAttribute('data-open', 'true');
    expect(root).toHaveAttribute('data-active', 'true');
    expect(root).toHaveAttribute('data-streaming-indicator', 'true');

    const placeholder = container.querySelector('[data-thinking-skeleton="true"]');
    expect(placeholder).not.toBeNull();
    expect(placeholder!.textContent).toBe('Thinking...');
    expect(placeholder!.className).toContain('animate-pulse');

    rerender(block({ text: 'Analyzing the user intent', active: true, streaming: true }));

    expect(container.querySelector('[data-thinking-skeleton="true"]')).toBeNull();
    const body = container.querySelector('.kv-msg-thought-body')!;
    expect(body.textContent).toBe('Analyzing the user intent');
  });

  it('streams the raw thought live in grey monospace while thinking', async () => {
    const { container } = render(
      block({ text: 'Check edge cases first.', active: true, streaming: true }),
    );

    const root = container.querySelector('.kv-msg-thought')!;
    expect(root).toHaveAttribute('data-open', 'true');
    expect(root).toHaveAttribute('data-active', 'true');
    expect(root).toHaveAttribute('data-streaming-indicator', 'true');

    const body = container.querySelector('.kv-msg-thought-body')!;
    expect(body.className).toContain('font-mono');
    expect(body.className).toContain('text-sm');
    expect(body.className).toContain('text-gray-500');
    expect(body.textContent).toBe('Check edge cases first.');
  });

  it('auto-scrolls the pane to the newest thought', async () => {
    const { container, rerender } = render(
      block({ text: 'A brief approach summary.', active: true }),
    );
    const body = container.querySelector('.kv-msg-thought-body')!;
    Object.defineProperty(body, 'scrollHeight', { configurable: true, get: () => 320 });
    Object.defineProperty(body, 'clientHeight', { configurable: true, get: (): number => 80 });
    rerender(block({ text: 'A brief approach summary. More context.', active: true }));
    expect(body.scrollTop).toBe(320);
  });

  it('renders large bursts and updates synchronously without a paced reveal', () => {
    const text = 'Summary context. '.repeat(1000);
    const { container, rerender } = render(block({ text, active: true }));
    expect(container.querySelector('.kv-msg-thought-body')!.textContent).toBe(text);
    rerender(block({ text: text + 'Done.', active: true }));
    expect(container.querySelector('.kv-msg-thought-body')!.textContent).toBe(text + 'Done.');
  });

  it('stays fully expanded when the thought phase ends and collapses only on demand', async () => {
    const { container, rerender } = render(block({ text: 'The full transcript.', active: true }));
    await waitFor(() =>
      expect(container.querySelector('.kv-msg-thought-body')!.textContent).toBe(
        'The full transcript.',
      ),
    );

    rerender(block({ text: 'The full transcript.', active: false }));

    // The app never collapses the block: it stays open with its header.
    const root = container.querySelector('.kv-msg-thought')!;
    expect(root).toHaveAttribute('data-open', 'true');
    expect(root).not.toHaveAttribute('data-streaming-indicator');
    expect(root.textContent).toContain('Thought Process');
    expect(container.querySelector('.kv-msg-thought-body')!.textContent).toBe(
      'The full transcript.',
    );

    // Only a manual click collapses it; another click expands it again.
    fireEvent.click(container.querySelector('.kv-msg-thought-toggle')!);
    expect(root).toHaveAttribute('data-open', 'false');
    expect(container.querySelector('.kv-msg-thought-body')).toBeNull();
    fireEvent.click(container.querySelector('.kv-msg-thought-toggle')!);
    expect(container.querySelector('.kv-msg-thought-body')!.textContent).toBe(
      'The full transcript.',
    );
  });

  it('formats elapsed thinking time for the summary', () => {
    expect(formatThoughtDuration(4000)).toBe('4 seconds');
    expect(formatThoughtDuration(1000)).toBe('1 second');
    expect(formatThoughtDuration(0)).toBe('0 seconds');
    expect(formatThoughtDuration(65_000)).toBe('1 minute 5 seconds');
  });
});

describe('MessageTurn thinking block', () => {
  it('does not show raw thoughts saved before summaries were limited to explicit modes', () => {
    const { container } = render(
      turn({
        id: 'legacy',
        role: 'assistant',
        content: 'Hi!',
        thought: 'Private deliberation',
        status: 'complete',
      }),
    );
    expect(container.textContent).toContain('Hi!');
    expect(container.textContent).not.toContain('Private deliberation');
    expect(container.querySelector('.kv-msg-thought')).toBeNull();
  });
  it('keeps the thinking block fully expanded above the answer once the turn finished', () => {
    const { container } = render(
      turn({
        id: 'a1',
        role: 'assistant',
        content: 'The answer is 42.',
        showThoughtSummary: true,
        thought: 'First check the edge cases.',
        thoughtMs: 3000,
        status: 'complete',
      }),
    );
    const root = container.querySelector('.kv-msg-thought')!;
    expect(root).toHaveAttribute('data-open', 'true');
    expect(root.textContent).toContain('Thought Process');
    expect(container.querySelector('.kv-msg-thought-body')!.textContent).toBe(
      'First check the edge cases.',
    );
    expect(container.querySelector('.kv-msg-prose')!.textContent).toContain('The answer is 42.');
    // The raw transcript never renders inline with the answer.
    expect(container.querySelector('.kv-msg-prose')!.textContent).not.toContain('edge cases');
  });

  it('never auto-collapses when the answer starts streaming', () => {
    const { container } = render(
      turn({
        id: 'a1',
        role: 'assistant',
        content: 'The answer is ',
        showThoughtSummary: true,
        thought: 'First check the edge cases.',
        thoughtMs: 3000,
        status: 'streaming',
      }),
    );
    expect(container.querySelector('.kv-msg-thought')!).toHaveAttribute('data-open', 'true');
    expect(container.querySelector('.kv-msg-thought-body')!.textContent).toBe(
      'First check the edge cases.',
    );
  });

  it('replaces the generic sweep with the live block while thinking', () => {
    const { container } = render(
      turn({
        id: 'a1',
        role: 'assistant',
        content: '',
        showThoughtSummary: true,
        thought: 'Weighing the options',
        status: 'streaming',
      }),
    );
    const root = container.querySelector('.kv-msg-thought')!;
    expect(root).toHaveAttribute('data-active', 'true');
    expect(root).toHaveAttribute('data-streaming-indicator', 'true');
    expect(container.querySelector('.kv-msg-thinking')).toBeNull();
    expect(container.querySelectorAll('[data-streaming-indicator="true"]')).toHaveLength(1);
  });

  it('immediately injects an expanded ThinkingBlock with "Thinking..." before the first thought_delta arrives, and replaces it on first thought_delta', () => {
    const { container, rerender } = render(
      turn({ id: 'a1', role: 'assistant', content: '', status: 'streaming' }),
    );
    const root = container.querySelector('.kv-msg-thought')!;
    expect(root).not.toBeNull();
    expect(root).toHaveAttribute('data-open', 'true');
    expect(root).toHaveAttribute('data-active', 'true');
    expect(root).toHaveAttribute('data-streaming-indicator', 'true');
    expect(container.querySelector('[data-thinking-skeleton="true"]')?.textContent).toBe(
      'Thinking...',
    );
    expect(container.querySelector('.kv-msg-thinking')).toBeNull();
    expect(container.querySelectorAll('[data-streaming-indicator="true"]')).toHaveLength(1);

    rerender(
      turn({
        id: 'a1',
        role: 'assistant',
        content: '',
        showThoughtSummary: true,
        thought: 'First token of reasoning',
        status: 'streaming',
      }),
    );
    expect(container.querySelector('[data-thinking-skeleton="true"]')).toBeNull();
    expect(container.querySelector('.kv-msg-thought-body')!.textContent).toBe(
      'First token of reasoning',
    );
  });
});
