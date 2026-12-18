import type { WebSearchErrorCode } from '@/types/web-search';

/** Tavily Search API endpoint (server-side only; authenticated by bearer token). */
export const TAVILY_SEARCH_ENDPOINT = 'https://api.tavily.com/search';
export const DEFAULT_TAVILY_MAX_RESULTS = 6;
export const DEFAULT_TAVILY_TIMEOUT_MS = 15_000;
export const NEWS_TOPIC_QUERY_PATTERN = /\b(?:news|headlines|breaking)\b/i;
const EXPLICIT_HISTORICAL_QUERY = /\b(?:historical|history|archive|archived|(?:18|19|20)\d{2})\b/i;

export function inferTavilyTopic(query: string): 'general' | 'news' {
  // Prices, weather, documentation, and historical facts are not necessarily news.
  return (!EXPLICIT_HISTORICAL_QUERY.test(query) || inferTavilyTimeRange(query) !== undefined) && NEWS_TOPIC_QUERY_PATTERN.test(query) ? 'news' : 'general';
}

/** Filter only an explicit relative window; publication filters can hide updated reference pages. */
export function inferTavilyTimeRange(query: string): 'day' | 'week' | 'month' | 'year' | undefined {
  if (/\b(?:today|past 24 hours|last 24 hours|past day|last day)\b/i.test(query)) return 'day';
  if (/\b(?:this week|past week|last week|past 7 days|last 7 days)\b/i.test(query)) return 'week';
  if (/\b(?:this month|past month|last month|past 30 days|last 30 days)\b/i.test(query)) return 'month';
  if (/\b(?:this year|past year|last year|past 12 months|last 12 months)\b/i.test(query)) return 'year';
  return undefined;
}

/** A provider result before any validation. Fields are `unknown` on purpose. */
export interface ProviderHit {
  rank: number;
  title: unknown;
  url: unknown;
  snippet: unknown;
  pageDate: unknown;
  score?: unknown;
  /** Full page text when the request opted into `include_raw_content`; otherwise undefined. */
  rawContent?: unknown;
}

/** A provider image hit before URL and text normalization. */
export interface ProviderImageHit {
  url: unknown;
  title?: unknown;
  description?: unknown;
  sourceUrl?: unknown;
}

export type ProviderSearchResult =
  | { ok: true; hits: ProviderHit[]; images: ProviderImageHit[] }
  | { ok: false; code: WebSearchErrorCode };

export interface TavilySearchOptions {
  apiKey: string;
  /** Bounded attempts for transient transport failures only (default: one). */
  maxAttempts?: number;
  count?: number;
  timeoutMs?: number;
  includeImages?: boolean;
  searchDepth?: 'basic' | 'advanced';
  topic?: 'general' | 'news';
  timeRange?: 'day' | 'week' | 'month' | 'year';
  /** Ask Tavily to include full page text (`include_raw_content`). Defaults to false. */
  includeRawContent?: boolean;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Preserve the provider's publication date as a normalized ISO timestamp.
 * Retrieval time is tracked separately by the caller, so an absent or invalid
 * provider date stays absent instead of being replaced with "now".
 */
export function normalizePublishedDate(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return undefined;
  return new Date(parsed).toISOString();
}

/**
 * Map a Tavily HTTP status onto Kavora's error codes. 432 and 433 are the
 * plan and pay-as-you-go usage limits; 429 is request-rate throttling.
 */
function codeForStatus(status: number): WebSearchErrorCode {
  if (status === 432 || status === 433) return 'quota_exhausted';
  if (status === 429) return 'rate_limited';
  return 'provider_error';
}

function parseProviderImages(rawImages: unknown): ProviderImageHit[] {
  if (!Array.isArray(rawImages)) return [];
  return rawImages.flatMap((item): ProviderImageHit[] => {
    if (typeof item === 'string') {
      return [{ url: item }];
    }
    if (!isRecord(item)) return [];
    return [
      {
        url: item.url ?? item.image_url ?? item.src,
        title: item.title ?? item.alt,
        description: item.description ?? item.caption,
        sourceUrl: item.sourceUrl ?? item.source_url ?? item.page_url,
      },
    ];
  });
}

/**
 * Call the Tavily Search API and return raw hits plus optional visual hits.
 * Network, timeout, and status failures map onto Kavora's error codes; the
 * response body is never forwarded to the browser.
 */
async function searchTavilyOnce(
  query: string,
  options: TavilySearchOptions,
): Promise<ProviderSearchResult> {
  const apiKey = options.apiKey.trim();
  if (!apiKey) return { ok: false, code: 'not_configured' };

  const fetcher = options.fetchImpl ?? globalThis.fetch;
  const count = options.count ?? DEFAULT_TAVILY_MAX_RESULTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TAVILY_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const includeImages = options.includeImages ?? false;
  const includeRawContent = options.includeRawContent ?? false;
  const searchDepth = options.searchDepth ?? 'basic';
  const topic = options.topic ?? inferTavilyTopic(query);
  const timeRange = options.timeRange ?? inferTavilyTimeRange(query);

  let response: Response;
  try {
    response = await fetcher(TAVILY_SEARCH_ENDPOINT, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        query,
        search_depth: searchDepth,
        topic,
        ...(timeRange ? { time_range: timeRange } : {}),
        max_results: count,
        include_answer: false,
        include_raw_content: includeRawContent,
        include_images: includeImages,
        include_image_descriptions: includeImages,
      }),
      cache: 'no-store',
      signal,
    });
  } catch {
    if (timeout.aborted) return { ok: false, code: 'timeout' };
    return { ok: false, code: 'network_error' };
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, code: codeForStatus(response.status) };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    if (timeout.aborted) return { ok: false, code: 'timeout' };
    return { ok: false, code: 'provider_error' };
  }

  const results = isRecord(payload) ? payload.results : undefined;
  if (!Array.isArray(results)) return { ok: false, code: 'provider_error' };

  const hits: ProviderHit[] = results.slice(0, count).flatMap((item, rank) => {
    if (!isRecord(item)) return [];
    return [
      {
        rank,
        title: item.title,
        url: item.url,
        snippet: item.content,
        pageDate: normalizePublishedDate(item.published_date),
        ...(item.score !== undefined ? { score: item.score } : {}),
        ...(item.raw_content !== undefined ? { rawContent: item.raw_content } : {}),
      },
    ];
  });

  const images = includeImages && isRecord(payload) ? parseProviderImages(payload.images) : [];
  return { ok: true, hits, images };
}

/** Retry transport failures with a fresh per-attempt timeout, never a cancelled turn. */
export async function searchTavily(
  query: string,
  options: TavilySearchOptions,
): Promise<ProviderSearchResult> {
  const attempts = Math.min(2, Math.max(1, options.maxAttempts ?? 1));
  let result: ProviderSearchResult = { ok: false, code: 'network_error' };
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (options.signal?.aborted) return { ok: false, code: 'interrupted' };
    result = await searchTavilyOnce(query, options);
    if (options.signal?.aborted) return { ok: false, code: 'interrupted' };
    if (result.ok || (result.code !== 'timeout' && result.code !== 'network_error')) return result;
  }
  return result;
}
