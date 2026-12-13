import {
  MAX_WEB_SOURCES,
  WEB_SEARCH_ERROR_CODES,
  WEB_SEARCH_ERROR_MESSAGES,
  type SearchState,
  type WebSearchErrorCode,
  type WebSource,
} from '@/types/web-search';

const MAX_TITLE = 200;
const MAX_SNIPPET = 500;
const MAX_URL = 2048;

const SEARCH_STATUSES = ['searching', 'synthesizing', 'complete', 'error'] as const;

/**
 * Client-side outbound URL check. Only absolute http(s) URLs are linked; the
 * returned string is the URL exactly as it should appear in an href.
 */
export function safeSourceUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL) return null;
  if (/[\u0000-\u001f\u007f\s]/.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** DOM id for a citation target. Only URL-safe characters survive, so ids stay valid. */
export function sourceAnchorId(messageId: string, index: number): string {
  return `source-${messageId.replace(/[^A-Za-z0-9-]/g, '')}-${index}`;
}

/** Human-readable publication date (UTC, so server and browser agree). */
export function formatPublishedAt(iso: string | undefined): string | null {
  if (!iso) return null;
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return null;
  return new Intl.DateTimeFormat('en', {
    dateStyle: 'medium',
    timeZone: 'UTC',
  }).format(new Date(time));
}

const isWebSearchErrorCode = (value: unknown): value is WebSearchErrorCode =>
  typeof value === 'string' && (WEB_SEARCH_ERROR_CODES as readonly string[]).includes(value);

export const RETRYABLE_SEARCH_ERRORS: Readonly<Record<WebSearchErrorCode, boolean>> = {
  not_configured: false,
  invalid_query: false,
  timeout: true,
  rate_limited: true,
  quota_exhausted: false,
  provider_error: true,
  network_error: true,
  empty: false,
  synthesis_failed: true,
  model_unavailable: false,
  interrupted: true,
  offline: true,
  // Retrying an empty answer is worthwhile: the failure is model-side, not input-side.
  empty_response: true,
  page_read_failed: true,
};

/** Whether the user can retry a failed search. */
export function isRetryableSearchError(code: WebSearchErrorCode): boolean {
  return RETRYABLE_SEARCH_ERRORS[code];
}

/** Sanitized copy for a failure code, used when the server message is missing. */
export function searchErrorMessage(code: WebSearchErrorCode, message?: string): string {
  return message?.trim() || WEB_SEARCH_ERROR_MESSAGES[code];
}

/**
 * Validate untrusted source records (from the stream or restored storage).
 * Anything malformed or with an unsafe URL is dropped rather than rendered.
 */
export function sanitizeSources(input: unknown): WebSource[] {
  if (!Array.isArray(input)) return [];
  const sources: WebSource[] = [];
  for (const item of input) {
    if (sources.length >= MAX_WEB_SOURCES) break;
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const url = safeSourceUrl(record.url);
    const title = typeof record.title === 'string' ? record.title.trim().slice(0, MAX_TITLE) : '';
    if (!url || !title) continue;
    const snippet =
      typeof record.snippet === 'string' ? record.snippet.trim().slice(0, MAX_SNIPPET) : '';
    const domain = typeof record.domain === 'string' ? record.domain.slice(0, 253) : '';
    const publishedAt =
      typeof record.publishedAt === 'string' && formatPublishedAt(record.publishedAt)
        ? record.publishedAt
        : undefined;
    sources.push({
      title,
      url,
      domain: domain || new URL(url).hostname.replace(/^www\./, ''),
      snippet,
      ...(publishedAt ? { publishedAt } : {}),
    });
  }
  return sources;
}

/** Validate a persisted or streamed search state. Returns undefined when unusable. */
export function sanitizeSearchState(input: unknown): SearchState | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const record = input as Record<string, unknown>;
  if (!(SEARCH_STATUSES as readonly unknown[]).includes(record.status)) return undefined;
  const sources = sanitizeSources(record.sources);
  const errorRecord =
    record.error && typeof record.error === 'object'
      ? (record.error as Record<string, unknown>)
      : undefined;
  const error =
    errorRecord && isWebSearchErrorCode(errorRecord.code)
      ? {
          code: errorRecord.code,
          message: searchErrorMessage(errorRecord.code, String(errorRecord.message ?? '')),
        }
      : undefined;
  const sourceKind =
    record.sourceKind === 'search' || record.sourceKind === 'page' ? record.sourceKind : undefined;
  const pagesRead =
    typeof record.pagesRead === 'number' &&
    Number.isInteger(record.pagesRead) &&
    record.pagesRead >= 0 &&
    record.pagesRead <= MAX_WEB_SOURCES
      ? record.pagesRead
      : undefined;
  return {
    status: record.status as SearchState['status'],
    ...(sources.length ? { sources } : {}),
    ...(sourceKind ? { sourceKind } : {}),
    ...(pagesRead !== undefined ? { pagesRead } : {}),
    ...(error ? { error } : {}),
  };
}

export { isWebSearchErrorCode };
