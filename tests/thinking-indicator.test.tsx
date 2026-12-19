import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MessageList } from '@/components/chat/MessageList';
import { MessageTurn } from '@/components/chat/MessageTurn';
import type { Message } from '@/types/workspace';

const chatCss = readFileSync(join(process.cwd(), 'src/styles/chat.css'), 'utf8');

const noop = () => {};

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

function renderList(messages: Message[]) {
  return render(
    createElement(MessageList, {
      messages,
      busy: true,
      onRevise: noop,
      onBranch: noop,
    }),
  );
}

const countActiveIndicators = (container: HTMLElement) =>
  container.querySelectorAll('[data-streaming-indicator="true"]').length;

// The MessageList pre-send placeholder: still Kavora's own ThinkingBlock.
const pendingBlock = (container: HTMLElement) => container.querySelector('.kv-msg-thought');
// The MessageTurn thinking state: now the AI Elements Reasoning card.
const reasoningBlock = (container: HTMLElement) =>
  container.querySelector('.message-turn > [data-slot="collapsible"]:not([data-tool])');

describe('MessageTurn thinking indicator', () => {
  it('renders the open reasoning card with "Thinking..." before the first token', () => {
    const { container } = renderTurn(streamingMessage());

    const indicator = reasoningBlock(container);
    expect(indicator).not.toBeNull();
    expect(indicator).toHaveAttribute('data-streaming-indicator', 'true');
    expect(indicator).toHaveAttribute('data-state', 'open');
    expect(indicator).not.toHaveTextContent('Thinking Process');
    expect(indicator).toHaveTextContent('Thinking...');

    // Not a second live region (MessageList's sr-only status owns that), and
    // not hidden either, so the word stays reachable when navigating by content.
    expect(indicator).not.toHaveAttribute('role');
    expect(indicator).not.toHaveAttribute('aria-live');
    expect(indicator).not.toHaveAttribute('aria-hidden');

    // Legacy dots/sweep elements are not rendered.
    expect(container.querySelectorAll('.kv-msg-thinking-dot')).toHaveLength(0);
    expect(container.querySelectorAll('.kv-msg-thinking-dots')).toHaveLength(0);
    expect(container.querySelector('.kv-msg-thinking')).toBeNull();
    expect(countActiveIndicators(container)).toBe(1);
  });

  it('shows a dedicated Gemini PDF reading status instead of the generic Thinking placeholder', () => {
    const { container } = renderTurn(streamingMessage({ pdfReading: true }));

    expect(
      screen.getByText('Gemini is reading the PDF... this may take a minute.'),
    ).toBeInTheDocument();
    expect(reasoningBlock(container)).toBeNull();
    expect(countActiveIndicators(container)).toBe(1);
  });

  it('does not add the generic provider-slow hint to backend chat timeout errors', () => {
    renderTurn(
      streamingMessage({
        status: 'error',
        error: {
          code: 'timeout',
          message: 'Gemini took too long to read the PDF.',
        },
      }),
    );

    const notice = screen.getByRole('alert');
    expect(notice).toHaveTextContent('No response in time');
    expect(notice).not.toHaveTextContent('The provider was slow');
  });

  it('shows the exact backend PDF timeout code and message in the error notice', () => {
    renderTurn(
      streamingMessage({
        status: 'error',
        pdfReading: false,
        error: {
          code: 'gemini_pdf_timeout',
          message: 'Gemini took too long to read the PDF.',
        },
      }),
    );

    const notice = screen.getByRole('alert');
    expect(notice).toHaveTextContent('PDF reading timed out');
    expect(notice).not.toHaveTextContent('gemini_pdf_timeout');
    expect(notice).toHaveTextContent('Gemini took too long to read the PDF.');
    expect(notice).not.toHaveTextContent('The provider was slow');
  });

  it('removes the optimistic placeholder as soon as the first answer text arrives without thought', () => {
    const { container, rerender } = renderTurn(streamingMessage());
    expect(reasoningBlock(container)).not.toBeNull();
    expect(countActiveIndicators(container)).toBe(1);

    rerender(
      createElement(MessageTurn, {
        message: streamingMessage({ content: 'Hello' }),
        busy: true,
        onRevise: noop,
        onBranch: noop,
      }),
    );

    expect(reasoningBlock(container)).toBeNull();
    // The streaming prose takes over the single active-indicator slot.
    expect(countActiveIndicators(container)).toBe(1);
  });

  it('keeps one active indicator while a tool runs after response text arrives', () => {
    const running = {
      name: 'plugin_github_repos_list',
      provider: 'github',
      label: 'GitHub · List repos',
      state: 'running',
    } as const;
    const { container, rerender } = renderTurn(
      streamingMessage({ content: 'Checking now.', tools: [running] }),
    );
    // The named activity card replaces the generic sweep: the turn never shows
    // two competing "something is happening" markers for the same wait.
    expect(container.querySelectorAll('[data-tool="plugin_github_repos_list"]')).toHaveLength(1);
    expect(reasoningBlock(container)).toBeNull();
    rerender(
      createElement(MessageTurn, {
        message: streamingMessage({
          content: 'Checking now.',
          tools: [{ ...running, state: 'succeeded', durationMs: 120 }],
        }),
        busy: true,
        onRevise: noop,
        onBranch: noop,
      }),
    );
    expect(container.querySelector('[data-tool="plugin_github_repos_list"]')).toHaveTextContent(
      'Completed',
    );
    // The streaming prose keeps the single active-indicator slot.
    expect(countActiveIndicators(container)).toBe(1);
  });

  it('stays hidden for a streaming message that is no longer the active stream', () => {
    const { container } = renderTurn(streamingMessage(), { isActiveStream: false });
    expect(reasoningBlock(container)).toBeNull();
  });

  it('does not render for a completed turn', () => {
    const { container } = renderTurn(streamingMessage({ content: 'Done.', status: 'complete' }));
    expect(reasoningBlock(container)).toBeNull();
  });

  it('never competes with the Web Search progress line', () => {
    const { container } = renderTurn(
      streamingMessage({ search: { status: 'searching', sources: [] } }),
    );

    expect(reasoningBlock(container)).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent(/Searching the web/);
    expect(countActiveIndicators(container)).toBe(1);
  });

  it('never competes with the Deep Research progress panel', () => {
    const { container } = renderTurn(streamingMessage({ research: { status: 'planning' } }));

    expect(reasoningBlock(container)).toBeNull();
    expect(countActiveIndicators(container)).toBe(1);
  });
});

describe('thinking indicator across a generation', () => {
  it('announces that Gemini is reading the attached PDF in the single status region', () => {
    const user: Message = {
      id: 'u-pdf',
      role: 'user',
      content: 'Summarize this textbook',
    };
    renderList([user, streamingMessage({ pdfReading: true })]);

    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status')).toHaveTextContent(
      'Gemini is reading the PDF... this may take a minute.',
    );
  });

  it('is shown from send until the first token and keeps a single live region throughout', () => {
    const user: Message = { id: 'u1', role: 'user', content: 'Hi' };

    // Phase 1: request sent, no assistant message yet (pending placeholder).
    const { container, rerender } = renderList([user]);
    expect(pendingBlock(container)).not.toBeNull();
    expect(pendingBlock(container)).toHaveAttribute('data-open', 'true');
    expect(pendingBlock(container)).toHaveTextContent('Thinking...');
    expect(countActiveIndicators(container)).toBe(1);
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status')).toHaveTextContent('Kavora is responding');

    // Phase 2: assistant placeholder created, still no text (MessageTurn's
    // optimistic reasoning card takes over the slot from the pending block).
    rerender(
      createElement(MessageList, {
        messages: [user, streamingMessage()],
        busy: true,
        onRevise: noop,
        onBranch: noop,
      }),
    );
    expect(pendingBlock(container)).toBeNull();
    expect(reasoningBlock(container)).not.toBeNull();
    expect(reasoningBlock(container)).toHaveAttribute('data-state', 'open');
    expect(reasoningBlock(container)).toHaveAttribute('data-streaming-indicator', 'true');
    expect(reasoningBlock(container)).toHaveTextContent('Thinking...');
    expect(countActiveIndicators(container)).toBe(1);
    expect(screen.getAllByRole('status')).toHaveLength(1);

    // Phase 3: first answer text arrives without thought — optimistic placeholder unmounts.
    rerender(
      createElement(MessageList, {
        messages: [user, streamingMessage({ content: 'Hello there' })],
        busy: true,
        onRevise: noop,
        onBranch: noop,
      }),
    );
    expect(reasoningBlock(container)).toBeNull();
    expect(countActiveIndicators(container)).toBe(1);
    expect(screen.queryByText('Thinking...')).not.toBeInTheDocument();
  });
});

describe('thinking indicator light sweep styles', () => {
  const sweepRule = /\.kv-msg-thinking::after\s*\{([^}]*)\}/.exec(chatCss)?.[1] ?? '';
  const keyframes = /@keyframes kv-msg-thinking-sweep\s*\{([\s\S]*?)\n\}/.exec(chatCss)?.[1] ?? '';

  it('is a clipped pseudo-element so the sweep never affects layout', () => {
    expect(chatCss).toMatch(/\.kv-msg-thinking\s*\{[^}]*overflow:\s*hidden/);
    expect(chatCss).toMatch(/\.kv-msg-thinking\s*\{[^}]*width:\s*fit-content/);
    expect(chatCss).toMatch(/\.kv-msg-thinking\s*\{[^}]*line-height:\s*20px/);
    expect(sweepRule).toMatch(/content:\s*''/);
    expect(sweepRule).toMatch(/position:\s*absolute/);
    expect(sweepRule).toMatch(/pointer-events:\s*none/);
  });

  it('animates transform only (compositor-friendly, no per-frame layout or paint)', () => {
    expect(keyframes).not.toBe('');
    expect(keyframes).toContain('transform:');
    expect(keyframes).not.toMatch(
      /\b(left|right|top|bottom|width|height|margin|background-position|color)\s*:/,
    );
    expect(sweepRule).toMatch(/animation:\s*kv-msg-thinking-sweep/);
  });

  it('paces a single pass with a rest so it never strobes', () => {
    const seconds = Number(/animation:\s*kv-msg-thinking-sweep\s+([\d.]+)s/.exec(chatCss)?.[1]);
    expect(Number.isFinite(seconds)).toBe(true);
    expect(seconds).toBeGreaterThanOrEqual(2);
    expect(sweepRule).toMatch(/infinite/);
    // The band rests off-screen for the remainder of each cycle.
    expect(keyframes).toMatch(/42%,\s*100%\s*\{[^}]*translateX\(220%\)/);
  });

  it('defines a sheen for both the dark default and the light theme', () => {
    expect(chatCss).toMatch(/\.kv-msg-thinking\s*\{[^}]*--kv-thinking-sheen:/);
    expect(chatCss).toMatch(
      /\[data-theme=['"]light['"]\]\s*\.kv-msg-thinking[\s\S]*?\{[^}]*--kv-thinking-sheen:/,
    );
    expect(sweepRule).toContain('var(--kv-thinking-sheen)');
  });

  it('disables the sweep under prefers-reduced-motion', () => {
    expect(chatCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.kv-msg-thinking::after\s*\{[^}]*animation:\s*none/,
    );
  });

  it('retires the legacy three-dot animation', () => {
    expect(chatCss).not.toMatch(/@keyframes kv-msg-thinking-dot\b/);
    expect(chatCss).toMatch(/\.kv-msg-thinking-dots\s*\{\s*display:\s*none;/);
  });
});
