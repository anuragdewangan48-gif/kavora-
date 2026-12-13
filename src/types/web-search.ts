/**
 * Shared, client-safe web-search types. Server adapters normalize provider
 * payloads into these shapes so UI components never see provider formats.
 */

/** One retrieved web result, as Kavora is willing to show or cite it. */
export type WebSource = {
  title: string;
  /** Absolute http(s) URL. Validated on the server and re-validated before rendering. */
  url: string;
  /** Hostname without a leading `www.`. */
  domain: string;
  /** Search-result snippet text. Plain text only; never provider HTML. */
  snippet: string;
  /** ISO timestamp, present only when the provider supplied a publication date. */
  publishedAt?: string;
};

export const WEB_SEARCH_ERROR_CODES = [
  'not_configured',
  'invalid_query',
  'timeout',
  'rate_limited',
  'quota_exhausted',
  'provider_error',
  'network_error',
  'empty',
  'synthesis_failed',
  'model_unavailable',
  'interrupted',
  'offline',
  /** The model closed the stream without producing any visible answer text. */
  'empty_response',
  /** The page reader could not retrieve usable text from a user-shared URL. */
  'page_read_failed',
] as const;

export type WebSearchErrorCode = (typeof WEB_SEARCH_ERROR_CODES)[number];

export type SearchStatus = 'idle' | 'searching' | 'synthesizing' | 'complete' | 'error';

/** Persisted search state attached to an assistant message. */
export type SearchState = {
  status: Exclude<SearchStatus, 'idle'>;
  sources?: WebSource[];
  /** Indicates whether the listed evidence came from search results or user-shared pages. */
  sourceKind?: 'search' | 'page';
  /** Number of page bodies fetched live for this turn (other sources may be snippets only). */
  pagesRead?: number;
  error?: { code: WebSearchErrorCode; message: string };
};

/** Maximum number of sources grounded into the model context and shown to the user. */
export const MAX_WEB_SOURCES = 5;

/** User-facing, sanitized explanation for each failure. Provider details are never included. */
export const WEB_SEARCH_ERROR_MESSAGES: Readonly<Record<WebSearchErrorCode, string>> = {
  not_configured: 'Web search is not set up on this deployment.',
  invalid_query: 'Enter a search query before turning on Web Search.',
  timeout: 'The search provider took too long to respond.',
  rate_limited: 'Web search is busy right now. Wait a moment, then try again.',
  quota_exhausted: 'Web search quota is used up.',
  provider_error: 'The search provider returned an error.',
  network_error: 'Kavora could not reach the search provider.',
  empty: 'No web results matched this request.',
  synthesis_failed: 'Sources were found, but the answer could not be completed.',
  model_unavailable: 'No live model is available to write a grounded answer.',
  interrupted: 'The search was interrupted before it finished.',
  offline: 'You appear to be offline. Reconnect to search the web.',
  empty_response: 'The model returned an empty response. Try again, or rephrase the request.',
  page_read_failed:
    'Kavora could not read this page. It may require sign-in, block automated access, or use an unsupported format.',
};
