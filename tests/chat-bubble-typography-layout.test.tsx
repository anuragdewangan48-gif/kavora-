// @vitest-environment jsdom
/**
 * Chat bubble width + assistant typography contract.
 *
 * Regression: a short prompt ("Hii bro") wrapped onto two lines inside a
 * narrow, oddly shaped bubble because the bubble's `max-width: 80%` was
 * resolved against a shrink-to-fit flex column that had no defined width (a
 * cyclic percentage, so browsers fell back to an intrinsic size). The bubble
 * now sizes itself (`w-fit`), caps against the turn width
 * (`max-w-[85%]`) and keeps its natural line.
 *
 * Assistant Markdown structure is tested here; computed spacing is checked
 * in the Playwright layout audit.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { MessageList } from '@/components/chat/MessageList';
import { MemoizedMarkdown, splitStreamingMarkdownBlocks } from '@/components/chat/MemoizedMarkdown';

import { markdownFixtures, markdownSources } from './fixtures/response-markdown';

afterEach(() => {
  cleanup();
});

const noop = () => {};
const chatCss = readFileSync(join(process.cwd(), 'src/styles/chat.css'), 'utf8');

/** The declaration block of the first rule whose selector matches `pattern`. */
function ruleBlock(pattern: RegExp): string {
  const match = pattern.exec(chatCss);
  if (!match) return '';
  const start = chatCss.indexOf('{', match.index);
  const end = chatCss.indexOf('}', start);
  return chatCss.slice(start + 1, end);
}

function renderTurn(content: string) {
  return render(
    createElement(MessageList, {
      messages: [
        { id: 'u1', role: 'user' as const, content },
        { id: 'a1', role: 'assistant' as const, content: 'Reply.', status: 'complete' as const },
      ],
      busy: false,
      onRevise: noop,
      onBranch: noop,
    }),
  );
}

describe('user message bubble sizing', () => {
  it('sizes the bubble to its content instead of a fixed width', () => {
    const { container } = renderTurn('Hii bro');
    const bubble = container.querySelector('.user-prompt');
    expect(bubble).not.toBeNull();
    const classes = bubble!.className;

    // Shrink-to-fit: no stretched/full-width bubble.
    expect(classes).toContain('w-fit');
    expect(classes).not.toContain('w-full');

    // Hardcoded fixed widths are gone (a `max-w-[…]` cap is fine).
    expect(classes).not.toMatch(/(?:^|\s)w-\[/);

    // The old cyclic 80% cap (which collapsed short prompts) is gone.
    expect(classes).not.toContain('max-w-[80%]');
    expect(classes).toContain('max-w-[85%]');

    // Breathing room from the new padding contract.
    expect(classes).toContain('px-4');
    expect(classes).toContain('py-2.5');
  });

  it('never lets `overflow-wrap: anywhere` break "Hii bro" across two lines', () => {
    const block = ruleBlock(/\.user-prompt\.kv-msg-user-bubble\s*\{/);
    expect(block).not.toMatch(/overflow-wrap:\s*anywhere/);
    // Wrap only at real word boundaries, and keep authored newlines.
    expect(block).toMatch(/overflow-wrap:\s*break-word/);
    expect(block).toMatch(/word-break:\s*normal/);
    expect(block).toMatch(/white-space:\s*pre-wrap/);
  });

  it('resolves the bubble percentage cap against the turn, not its own stack', () => {
    // The prompt inside the stack must not re-declare a percentage cap.
    expect(chatCss).not.toMatch(
      /\.kv-msg-user-stack\s*>\s*\.user-prompt[^{]*\{[^}]*max-width:\s*\d+%/,
    );
    // The stack itself is full-width so `max-w-[85%]` on the bubble has a
    // non-cyclic containing block.
    const stack = ruleBlock(/\.kv-msg-user-stack\s*\{/);
    expect(stack).toMatch(/width:\s*100%/);
    expect(stack).toMatch(/align-items:\s*flex-end/);
    // The row is the alignment owner: right-aligned, with room for the trigger.
    const row = ruleBlock(/\.user-row\s*\{/);
    expect(row).toMatch(/justify-content:\s*flex-end/);
    expect(row).toMatch(/align-items:\s*flex-start/);
  });

  it('leaves block spacing to the shared prose stylesheet', () => {
    const { container } = renderTurn('Hi');
    const prose = container.querySelector('.kv-markdown');
    expect(prose).not.toBeNull();
    expect(prose?.className).not.toMatch(/space-y-|leading-/);
    const css = readFileSync(join(process.cwd(), 'src/styles/markdown.css'), 'utf8');
    expect(css).toMatch(/\.kv-markdown > \* \+ \*\s*\{[^}]*margin-block-start:/);
  });

  it('keeps the bubble right-aligned inside a strict left-aligned assistant turn', () => {
    const { container } = renderTurn('Hii bro');
    const turn = container.querySelector('.user-turn');
    expect(turn?.className).toContain('items-end');
    const assistant = container.querySelector('.assistant-turn');
    expect(assistant?.className).toContain('text-left');
    expect(assistant?.className).toContain('w-full');
  });
});

describe('assistant message typography', () => {
  it('keeps the assistant prose left-aligned under the compatibility hook', () => {
    const { container } = renderTurn('Hi');
    expect(
      container.querySelector('.editorial-prose.kv-msg-prose.kv-markdown.text-left p'),
    ).toHaveTextContent('Reply.');
  });

  it('renders parallel items as a real unordered list without spacing utilities', () => {
    const { container } = render(
      createElement(MemoizedMarkdown, { content: markdownFixtures.mixed }),
    );
    const list = container.querySelector('ul');
    expect(list?.className).not.toMatch(/space-y-|pl-/);
    expect(list?.querySelectorAll(':scope > li')).toHaveLength(2);
  });

  it('renders GFM tables inside the overflow-safe table wrapper', () => {
    const content = '| Source | Best for |\n| --- | --- |\n| NASA | Cycle context |';
    const { container } = render(createElement(MemoizedMarkdown, { content }));
    expect(container.querySelector('.kavora-table-wrap table')).not.toBeNull();
    expect(container.querySelectorAll('th')).toHaveLength(2);
    expect(container.querySelectorAll('tbody td')).toHaveLength(2);
  });

  it('keeps nested and ordered lists styled as lists', () => {
    const content = '1. first\n2. second\n\n   - nested a\n   - nested b';
    const { container } = render(createElement(MemoizedMarkdown, { content }));
    expect(container.querySelectorAll('ol > li')).toHaveLength(2);
    expect(container.querySelector('ol ol, ul ul, ul ol, ol ul')).not.toBeNull();
  });

  it('renders each paragraph as a separate sibling without presentational margins', () => {
    const { container } = render(
      createElement(MemoizedMarkdown, { content: markdownFixtures.definition }),
    );
    const paragraphs = [...container.querySelectorAll('p')];
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]?.nextElementSibling).toBe(paragraphs[1]);
    expect(paragraphs.every((paragraph) => paragraph.className === '')).toBe(true);
  });

  it('gives the action icons a gap-2 rhythm below the message', () => {
    const { container } = renderTurn('Hii bro');
    const actions = container.querySelector('.response-actions');
    expect(actions).not.toBeNull();
    expect(actions!.className).toContain('gap-2');
    const block = ruleBlock(/\.response-actions\.kv-msg-actions\s*\{/);
    expect(block).toMatch(/gap:\s*8px/);
    // Icons stay on an 32px box so hairline icons do not jitter.
    expect(block).toMatch(/min-height:\s*32px/);
  });

  it('wraps long prompts at word boundaries instead of clipping them', () => {
    const long =
      'A much longer prompt that should wrap only because it plainly exceeds the reading column';
    const { container } = renderTurn(long);
    const bubble = container.querySelector('.user-prompt');
    expect(bubble?.className).toContain('w-fit');
    expect(bubble?.className).toContain('max-w-[85%]');
  });
});

const renderMarkdown = (content: string, streaming = false) =>
  createElement(MemoizedMarkdown, {
    content,
    streaming,
    sources: markdownSources,
  });

// Ignore React serialization of whitespace between sibling blocks, but keep
// all HTML, attributes and text inside each semantic block intact.
const structure = (container: HTMLElement) =>
  [...container.childNodes]
    .filter((node) => node.nodeType !== Node.TEXT_NODE || node.textContent?.trim())
    .map((node) => (node instanceof Element ? node.outerHTML : node.textContent));

describe('Markdown semantics and streaming integrity', () => {
  it('preserves headings, list numbering, nested blocks, fences and literal code whitespace', () => {
    const { container } = render(renderMarkdown(markdownFixtures.technical));
    expect(container.querySelector('h1')).toHaveTextContent('Replaying the event log');
    expect(container.querySelectorAll('h2')).toHaveLength(2);
    expect(container.querySelector('ol')).toHaveAttribute('start', '4');
    expect(container.querySelectorAll('ol li ul > li')).toHaveLength(2);
    expect(container.querySelectorAll('blockquote > p')).toHaveLength(2);
    expect(container.querySelector('pre code.language-sh')?.textContent).toContain(
      '\n\n  ./restore',
    );
    expect(container.querySelectorAll('pre')[1]?.textContent).toContain(
      'offset: 2048\n\nchecksum: d8a7',
    );
    expect(container.querySelector('hr')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Copy code"]')).not.toBeNull();
  });

  it('renders lower headings, inline code, external links and citations semantically', () => {
    const heading = render(renderMarkdown(markdownFixtures.explanation));
    expect(heading.container.querySelector('h3')).toHaveTextContent('Restore drills');
    expect(heading.container.querySelector('h4')).toHaveTextContent('Keep a record');
    const mixed = render(renderMarkdown(markdownFixtures.mixed));
    expect(mixed.container.querySelector('p > code')).toHaveTextContent('--dry-run');
    const cites = render(renderMarkdown(markdownFixtures.citations));
    expect(cites.container.querySelector('a[target="_blank"]')).toHaveAttribute(
      'rel',
      'noopener noreferrer',
    );
    const anchor = cites.container.querySelector('a[href="#source-a1-1"]');
    expect(anchor).toHaveAttribute('title', 'example.com — Restore checklist');
    expect(anchor).not.toHaveAttribute('target');
  });

  it.each(Object.entries(markdownFixtures))(
    'matches ordinary rendering while streaming and after completion: %s',
    (_name, content) => {
      const stream = render(renderMarkdown('', true));
      const ordinary = render(renderMarkdown(''));
      // Include mid-line cuts as well as stable block boundaries.
      for (let end = 37; end < content.length; end += 79) {
        const prefix = content.slice(0, end);
        stream.rerender(renderMarkdown(prefix, true));
        ordinary.rerender(renderMarkdown(prefix));
        expect(structure(stream.container)).toEqual(structure(ordinary.container));
      }
      ordinary.rerender(renderMarkdown(content));
      stream.rerender(renderMarkdown(content, true));
      expect(structure(stream.container)).toEqual(structure(ordinary.container));
      const first = stream.container.firstElementChild;
      stream.rerender(renderMarkdown(content));
      expect(structure(stream.container)).toEqual(structure(ordinary.container));
      expect(stream.container.firstElementChild).toBe(first);
    },
  );

  it('keeps completed nodes mounted when growing the active tail', () => {
    const content = markdownFixtures.technical;
    const chunks = splitStreamingMarkdownBlocks(content);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(content);
    const { container, rerender } = render(renderMarkdown(content, true));
    const first = container.firstElementChild;
    rerender(renderMarkdown(content + ' Keep the report for the next operator.', true));
    expect(container.firstElementChild).toBe(first);
  });

  it('rejoins a document when later references resolve into earlier chunks', () => {
    const link = 'Read the [restore guide][guide] and the note[^scope].';
    const body = link + '\n\n' + markdownFixtures.technical;
    const stream = render(renderMarkdown(body, true));
    expect(stream.container.querySelector('a[href]')).toBeNull();
    const content = body + '\n\n[guide]: https://example.com/restore\n\n[^scope]: Staging only.';
    expect(splitStreamingMarkdownBlocks(content)).toEqual([content]);
    stream.rerender(renderMarkdown(content, true));
    const ordinary = render(renderMarkdown(content));
    expect(structure(stream.container)).toEqual(structure(ordinary.container));
    expect(stream.container.querySelector('a[href="https://example.com/restore"]')).not.toBeNull();
    expect(stream.container.querySelector('[data-footnote-ref]')).not.toBeNull();
  });
});
