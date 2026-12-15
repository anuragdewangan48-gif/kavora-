import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MemoizedMarkdown } from '../src/components/chat/MemoizedMarkdown';
import { SourceList, faviconUrl } from '../src/components/chat/WebSearch';
import { GET as getFavicon } from '../src/app/api/favicon/route';
import type { WebSource } from '../src/types/web-search';

const root = process.cwd();
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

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

describe('markdown image safety', () => {
  it('blocks unsafe image URLs and does not render raw HTML', () => {
    const { container } = render(
      createElement(MemoizedMarkdown, {
        content:
          '![bad](javascript:alert(1))\n\n<img src="https://example.com/raw.jpg" onerror="alert(1)">',
      }),
    );
    const images = [...container.querySelectorAll('img')];
    for (const img of images) {
      const src = img.getAttribute('src') ?? '';
      expect(src).toBe('');
      expect(img).not.toHaveAttribute('onerror');
    }
    expect(container.querySelectorAll('[onerror]')).toHaveLength(0);
    expect(container.innerHTML).not.toContain('<img src="https://example.com/raw.jpg"');
  });
});

describe('code block contracts', () => {
  it('unifies fenced code on token styling with a direct pre element', () => {
    const markdownCss = read('src/styles/markdown.css');
    expect(markdownCss).toMatch(/\.kv-code-body\s*\{[^}]*background:\s*var\(--surface\)/);
    expect(markdownCss).toMatch(/\.kv-code-body\s*\{[^}]*border:[^;]*var\(--hairline\)/);
    // The artifact-only CodeBlock component was removed with the Artifact
    // feature; fenced code now renders exclusively through MemoizedMarkdown.
    expect(() => read('src/components/chat/CodeBlock.tsx')).toThrow();
    const { container } = render(
      createElement(MemoizedMarkdown, {
        content: '```js\nconst x = 1;\n```',
      }),
    );
    const pre = container.querySelector('pre');
    expect(pre).not.toBeNull();
    expect(pre).toHaveClass('kv-code-body');
    expect(pre!.querySelector(':scope > code')).toHaveTextContent('const x = 1;');
    expect(pre!.querySelector('button')).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeInTheDocument();
  });

  it('labels citation pills with domain and title when sources are known', () => {
    const { container } = render(
      createElement(MemoizedMarkdown, {
        content: 'Peak [1](#source-m1-1) confirmed.',
        sources: [{ domain: 'nasa.gov', title: 'Solar cycle 25 peaks' }],
      }),
    );
    const pill = screen.getByRole('link', { name: '1' });
    expect(pill.className).toContain('min-h-4');
    expect(pill.className).toContain('min-w-4');
    expect(pill.className).toContain('kv-msg-citation');
    expect(pill).toHaveAttribute('title', 'nasa.gov — Solar cycle 25 peaks');
    expect(container.querySelector('a.citation-ref')).toBe(pill);
  });
});

describe('favicon proxy', () => {
  it('returns a deterministic SVG monogram for a valid domain', async () => {
    const first = await getFavicon(new Request('http://localhost/api/favicon?domain=example.com'));
    expect(first.status).toBe(200);
    expect(first.headers.get('Content-Type')).toBe('image/svg+xml');
    expect(first.headers.get('Cache-Control')).toContain('max-age=86400');
    const body = await first.text();
    expect(body).toContain('<svg');
    expect(body).toContain('E');
    const second = await getFavicon(new Request('http://localhost/api/favicon?domain=example.com'));
    expect(await second.text()).toBe(body);
  });

  it('rejects missing or unsafe domains', async () => {
    const missing = await getFavicon(new Request('http://localhost/api/favicon'));
    expect(missing.status).toBe(400);
    const unsafe = await getFavicon(
      new Request('http://localhost/api/favicon?domain=javascript:alert(1)'),
    );
    expect(unsafe.status).toBe(400);
    const garbage = await getFavicon(
      new Request('http://localhost/api/favicon?domain=not%20a%20domain'),
    );
    expect(garbage.status).toBe(400);
  });
});

describe('compact source stack', () => {
  it('renders the collapsed summary trigger with snippet disclosure in the title', () => {
    const { container } = render(createElement(SourceList, { messageId: 'm1', sources: SOURCES }));
    const trigger = screen.getByRole('button', { name: /2 sources/i });
    expect(trigger.className).toContain('h-7');
    expect(trigger.className).toContain('kv-src-pill');
    expect(trigger.className).toContain('font-medium');
    expect(trigger).toHaveAttribute(
      'title',
      'Built from search result snippets. The pages themselves were not opened or verified.',
    );
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    const stack = trigger.querySelector('span[aria-hidden="true"]');
    expect(stack!.className).toContain('-space-x-1');
    const favicons = trigger.querySelectorAll('img');
    expect(favicons.length).toBeGreaterThan(0);
    expect(favicons.length).toBeLessThanOrEqual(3);
    expect(favicons[0]!.getAttribute('src')).toContain('/api/favicon?domain=');
    expect(favicons[0]!.className).toContain('ring-1');
    expect(favicons[0]!.className).toContain('ring-[var(--bg)]');
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    expect(screen.queryByText(/Built from search result snippets/)).not.toBeInTheDocument();
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(2);
    expect(links[0]!.className).toContain('kv-src-row');
    expect(links[0]!.getAttribute('href')).toBe('https://www.nasa.gov/solar-cycle-25/');
    expect(links[0]).toHaveAttribute('title', 'Solar cycle 25 peaks — nasa.gov');
    expect(screen.getByText('Solar cycle 25 peaks')).toBeInTheDocument();
    expect(screen.getByText(/nasa\.gov/)).toBeInTheDocument();
    expect(
      screen.queryByText('Sunspot activity reached its predicted maximum.'),
    ).not.toBeInTheDocument();
    expect(faviconUrl('nasa.gov')).toBe('/api/favicon?domain=nasa.gov');
    expect(container.querySelector('[data-testid="source-list"]')).not.toBeNull();
  });

  it('collapses and expands the source panel from the trigger', () => {
    render(createElement(SourceList, { messageId: 'm1', sources: SOURCES }));
    const trigger = screen.getByRole('button', { name: /2 sources/i });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByRole('link')).toHaveLength(2);
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryAllByRole('link')).toHaveLength(0);
  });
});
