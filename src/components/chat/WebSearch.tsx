'use client';
import { useId, useState } from 'react';
import { ChevronDown, Globe } from 'lucide-react';
import { Button } from '@/components/ui';
import { safeSourceUrl, sourceAnchorId } from '@/lib/web-search-client';
import type { WebSearchErrorCode, WebSource } from '@/types/web-search';

const ERROR_HINTS: Partial<Record<WebSearchErrorCode, string>> = {
  empty: 'Rephrase the question, or turn off Web Search to answer without live sources.',
  not_configured: 'Turn off Web Search to chat without live sources.',
  rate_limited: 'Wait a moment before trying again.',
  quota_exhausted: 'Turn off Web Search to chat without live sources until the quota resets.',
  timeout: 'The provider was slow. Try again in a moment.',
  network_error:
    'The search service could not be reached. Retry in a moment; if it keeps failing, check the provider connection.',
  provider_error: 'The search service returned an error. Try again shortly.',
  page_read_failed:
    'Try again, or open the page in a browser if it requires sign-in or JavaScript.',
};

/**
 * Non-blocking progress line for an in-flight search. The reserved min-height
 * keeps the message from jumping when the line appears and disappears.
 */
export function SearchStatusLine({
  status,
  sourceCount,
  sourceKind,
  pagesRead,
}: {
  status: 'searching' | 'synthesizing';
  sourceCount: number;
  sourceKind?: 'search' | 'page';
  pagesRead?: number;
}) {
  const pageLabel = (count: number) => `${count} ${count === 1 ? 'page' : 'pages'}`;
  const label =
    status === 'searching'
      ? sourceKind === 'page'
        ? 'Opening the page you shared'
        : 'Searching the web'
      : sourceKind === 'page'
        ? `Using ${pageLabel(pagesRead ?? sourceCount)} you shared`
        : pagesRead && pagesRead > 0
          ? `Using ${pageLabel(pagesRead)} from ${sourceCount} web results`
          : `Using ${sourceCount} search result ${sourceCount === 1 ? 'snippet' : 'snippets'}`;
  return (
    <div className="search-status kv-src-status" role="status" data-status={status}>
      <Globe aria-hidden="true" />
      <span>
        {label}
        <span className="kv-src-ellipsis" aria-hidden="true">
          <span>.</span>
          <span>.</span>
          <span>.</span>
        </span>
      </span>
    </div>
  );
}

/** Concise failure notice with a retry action. The user's prompt stays in the thread. */
/**
 * Human headings for assistant-stream failures. The raw backend code stays out
 * of the transcript: a visitor sees what happened in plain language.
 */
const STREAM_ERROR_TITLES: Record<string, string> = {
  provider_quota: 'Model at capacity',
  provider_auth: 'Model access denied',
  provider_model: 'Model unavailable',
  provider_unavailable: 'Connection issue',
  provider_error: 'Something went wrong',
  timeout: 'No response in time',
  gemini_pdf_timeout: 'PDF reading timed out',
  empty: 'Empty response',
  reasoning_unavailable: 'Deep Reasoning unavailable',
};

export function SearchErrorNotice({
  error,
  busy,
  onRetry,
  showHeading = false,
}: {
  error: { code: string; message: string };
  busy: boolean;
  /** Omitted when the failure cannot be fixed by retrying (for example, an invalid query). */
  onRetry?: () => void;
  /** Show a plain-language heading for assistant-stream errors. */
  showHeading?: boolean;
}) {
  const hint = showHeading ? undefined : ERROR_HINTS[error.code as WebSearchErrorCode];
  const heading = showHeading ? (STREAM_ERROR_TITLES[error.code] ?? 'Something went wrong') : '';
  return (
    <div className="search-error kv-src-error" role="alert">
      <div className="search-error-copy">
        {heading && <p className="kv-src-error-title">{heading}</p>}
        <p className="kv-src-error-text">{error.message}</p>
        {hint && <p className="search-error-hint kv-src-error-hint">{hint}</p>}
      </div>
      {onRetry && (
        <Button className="kv-src-retry text-action" disabled={busy} onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}

/** Privacy-preserving favicon URL served by the local proxy. */
export function faviconUrl(domain: string): string {
  return `/api/favicon?domain=${encodeURIComponent(domain)}`;
}

/**
 * Compact source stack: a small summary trigger with overlapping domain
 * favicons expands into single-column rows.
 */
export function SourceList({
  messageId,
  sources,
  sourceKind,
  pagesRead,
}: {
  messageId: string;
  sources: WebSource[];
  sourceKind?: 'search' | 'page';
  pagesRead?: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const title =
    sourceKind === 'page'
      ? `${pagesRead ?? sources.length} page(s) fetched and read by Kavora during this turn.`
      : pagesRead && pagesRead > 0
        ? `${pagesRead} of ${sources.length} result pages were fetched and read; other sources may be snippets only.`
        : 'Built from search result snippets. The pages themselves were not opened or verified.';
  const visible = sources.flatMap((source, index) => {
    const href = safeSourceUrl(source.url);
    return href ? [{ source, href, number: index + 1 }] : [];
  });
  if (visible.length === 0) return null;
  const preview = visible.slice(0, 3);
  return (
    <section aria-label="Sources" data-testid="source-list" className="mt-4">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((value) => !value)}
        title={title}
        className="kv-src-pill inline-flex h-7 items-center rounded-full border border-[var(--hairline)] bg-[var(--surface)] leading-4 font-medium text-[var(--text)] hover:bg-[var(--hover)]"
      >
        <span aria-hidden="true" className="kv-src-pill-favicons flex -space-x-1">
          {preview.map(({ source, number }) => (
            // eslint-disable-next-line @next/next/no-img-element -- Favicons are arbitrary bytes from the local /api/favicon proxy (SVG/ICO included); the image optimizer cannot process them and at this size they gain nothing from it.
            <img
              key={`${number}-${source.domain}`}
              src={faviconUrl(source.domain)}
              alt=""
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
              className="h-4 w-4 rounded-full ring-1 ring-[var(--bg)]"
            />
          ))}
        </span>
        <span className="leading-4 font-medium">
          {visible.length} {visible.length === 1 ? 'source' : 'sources'}
        </span>
        <ChevronDown
          aria-hidden="true"
          className={`size-3.5 transition-transform ${expanded ? 'rotate-180' : ''}`}
        />
      </button>
      <div
        id={panelId}
        hidden={!expanded}
        className={`kv-src-panel mt-2 flex-col gap-1 ${expanded ? 'flex' : 'hidden'}`}
      >
        <ol className="flex flex-col gap-1">
          {visible.map(({ source, href, number }) => {
            return (
              <li key={`${number}-${href}`}>
                <a
                  id={sourceAnchorId(messageId, number)}
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`${source.title}, ${source.domain}. Opens in a new tab.`}
                  title={`${source.title} — ${source.domain}`}
                  className="kv-src-row flex items-center gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface)] px-3 hover:bg-[var(--hover)]"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element -- Favicons are arbitrary bytes from the local /api/favicon proxy (SVG/ICO included); the image optimizer cannot process them and at this size they gain nothing from it. */}
                  <img
                    src={faviconUrl(source.domain)}
                    alt=""
                    loading="lazy"
                    decoding="async"
                    referrerPolicy="no-referrer"
                    className="h-5 w-5 shrink-0 rounded-full ring-1 ring-[var(--bg)]"
                  />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="kv-src-row-title line-clamp-1 text-sm leading-5 font-medium text-[var(--text)]">
                      {source.title}
                    </span>
                    <span className="kv-src-row-domain line-clamp-1 text-xs leading-4 text-[var(--text-muted)]">
                      {source.domain}
                    </span>
                  </span>
                </a>
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}

/**
 * Turn `[n]` markers that point at real sources into in-page citation links.
 * Code spans, fenced code, and existing Markdown links are left untouched.
 */
export function linkCitations(markdown: string, messageId: string, sourceCount: number): string {
  if (sourceCount <= 0) return markdown;
  return markdown
    .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
    .map((part, index) => {
      if (index % 2 === 1) return part;
      return part.replace(/\[(\d{1,2})\](?!\()/g, (match, digits: string) => {
        const number = Number(digits);
        if (number < 1 || number > sourceCount) return match;
        return `[${number}](#${sourceAnchorId(messageId, number)})`;
      });
    })
    .join('');
}
