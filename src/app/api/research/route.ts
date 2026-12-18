import {
  MAX_RESEARCH_SOURCES,
  MAX_RESEARCH_SOURCE_CONTENT_LENGTH,
  synthesizeResearch,
  validateResearchRequest,
  type ResearchSourceInput,
} from '@/features/research/research-engine';
import {
  contentLengthExceeds,
  createRateLimiter,
  getClientKey,
  isServerProvidersEnabled,
  payloadTooLargeResponse,
  rateLimitPolicy,
  rateLimitResponse,
  readJsonBody,
} from '@/lib/ai/rate-limit';
import { withRequestOwner } from '@/server/db/request-owner';
import {
  createDeepResearchCompleter,
  type DeepResearchProviderConfig,
} from '@/server/research/deep-research-completer';
import { runDeepResearch } from '@/server/research/deep-research-engine';
import { getSteeringStore } from '@/server/research/steering-store';
import { RESEARCH_DEADLINE_EXCEEDED_MESSAGE, type DeepResearchEvent } from '@/types/deep-research';
import { canonicalUrlKey } from '@/server/search/url';
import {
  isExplicitCatalogModelId,
  normalizeModelSelectionId,
} from '@/lib/models';
import { crossOriginRejectionResponse, isSameOriginRequest } from '@/lib/same-origin';
import {
  RESEARCH_CACHE_MAX_ENTRIES,
  RESEARCH_CACHE_TTL_MS,
  WEB_SEARCH_MAX_QUERY_LENGTH,
  cleanSnippet,
  clearResearchCache,
  enrichWikipediaImages,
  registerResearchCacheClearer,
  runWebSearch,
  type WebSearchImage,
} from '@/server/search/web-search';

export { clearResearchCache };

// ---------------------------------------------------------------------------
// Route segment configuration (Next.js App Router)
// ---------------------------------------------------------------------------
/**
 * The file-system `route.ts` convention only recognises these exports, so they
 * must stay top-level literals: no `as const`, no expressions, no re-exports.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/**
 * Deep Research is a multi-hop run, not a single model call: up to 6 Tavily
 * searches (10 s timeout each), up to 12 page reads (6 s each), then a
 * synthesis call bounded by the provider client's 240 s attempt ceiling. Those
 * stages alone can exceed 60 s, so the previous absence of any declared limit
 * let Vercel fall back to the platform default and kill the stream mid-run.
 *
 * 300 s is the highest value Vercel supports on every plan: the Functions
 * limit table specifies Hobby 300 s default and maximum, and Pro/Enterprise
 * 300 s default (800 s / 1 800 s need plan-specific configuration). This
 * route therefore runs at the platform ceiling without asking for a duration
 * the active deployment cannot honour.
 *
 * Vercel may still terminate any invocation (a hard platform limit or an
 * admin-configured cap). The SSE watchdog below makes sure that termination
 * reaches the client as an honest `error` event, never as a silent `complete`.
 */
export const maxDuration = 300;

export const RESEARCH_MAX_BODY_BYTES = 256_000;
export const researchRateLimiter = createRateLimiter({
  limit: 20,
  windowMs: 60_000,
  prefix: 'research',
  ...rateLimitPolicy(),
});
/** Deep Research is expensive (Tavily quota + pages + a long model call), so it gets its own, tighter budget. */
export const deepResearchRateLimiter = createRateLimiter({
  limit: 6,
  windowMs: 60_000,
  prefix: 'deep-research',
  ...rateLimitPolicy(),
});
export const DEEP_RESEARCH_MAX_QUERY_LENGTH = 4_000;
export const DEEP_RESEARCH_MIN_QUERY_LENGTH = 12;

/**
 * Wall-clock budget for one Deep Research invocation, derived from the route's
 * own `maxDuration` so the two can never drift apart.
 */
export const DEEP_RESEARCH_ROUTE_BUDGET_MS = maxDuration * 1_000;
/**
 * Headroom kept back from the platform limit. The pipeline is told to stop
 * this long before Vercel terminates the invocation, which leaves room for
 * the honest `error` frame to be written and the run record to be deleted.
 * A container killed without that window cannot send anything at all, and the
 * client would be left to guess that the run finished.
 */
export const DEEP_RESEARCH_DEADLINE_RESERVE_MS = 15_000;
/** Longest wall clock an invocation lets the pipeline run before it must stop. */
export const DEEP_RESEARCH_EXECUTION_LIMIT_MS =
  DEEP_RESEARCH_ROUTE_BUDGET_MS - DEEP_RESEARCH_DEADLINE_RESERVE_MS;

export const DEEP_RESEARCH_DEADLINE_MESSAGE = RESEARCH_DEADLINE_EXCEEDED_MESSAGE;

/**
 * A named cancellation reason. Keeping a named error (rather than a bare
 * DOMException) lets the route tell a *deadline* abort apart from a client
 * disconnect, so the two are reported to the user differently.
 */
export class DeepResearchDeadlineError extends Error {
  constructor(message = DEEP_RESEARCH_DEADLINE_MESSAGE) {
    super(message);
    this.name = 'DeepResearchDeadlineError';
  }
}

const wikiEnrichmentCache = new Map<string, { expiresAt: number; images: WebSearchImage[] }>();
registerResearchCacheClearer(() => {
  wikiEnrichmentCache.clear();
});

export function resetResearchGuards(): void {
  researchRateLimiter.reset();
  deepResearchRateLimiter.reset();
  clearResearchCache();
}

function isDeepResearchPayload(payload: unknown): payload is Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const record = payload as Record<string, unknown>;
  return record.mode === 'deep-research' || record.deepResearch === true;
}

/** Read the same chat provider configuration `/api/chat` validates, for synthesis lane 2. */
function readDeepResearchProviderConfig(
  payload: Record<string, unknown>,
): DeepResearchProviderConfig | undefined {
  const raw = payload.providerConfig;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const config: DeepResearchProviderConfig = {
    ...(typeof record.provider === 'string' ? { provider: record.provider } : {}),
    ...(typeof record.apiKey === 'string' ? { apiKey: record.apiKey } : {}),
    ...(typeof record.upstreamModel === 'string' ? { upstreamModel: record.upstreamModel } : {}),
  };
  return Object.keys(config).length > 0 ? config : undefined;
}

/** Failure message for the SSE `error` event: honest, coded, and safe to show. */
function deepResearchErrorEvent(
  message = 'Deep research could not finish. Please try again.',
  code = 'deep_research_failed',
): DeepResearchEvent {
  return { type: 'error', code, message };
}

/** Terminal frame for a run stopped by its own execution budget. */
function deepResearchDeadlineEvent(): DeepResearchEvent {
  return deepResearchErrorEvent(DEEP_RESEARCH_DEADLINE_MESSAGE, 'research_deadline_exceeded');
}

/**
 * Deep Research pipeline. Validates the query, scopes a server-generated runId
 * to the request owner (steering is impossible for other owners), queues the
 * run in the steering store, and streams plan/hop/source/delta/verified_claims/
 * complete events as `text/event-stream`. The steering run is always deleted
 * when the request settles or the client disconnects.
 *
 * The invocation is bounded twice: `runDeepResearch` receives an
 * `executionDeadline` it checks between stages, and a backstop timer aborts the
 * run if a single stage ignores that. Either way the run ends in an `error`
 * event, never in a `complete` one and never by silently closing the stream.
 */
async function handleDeepResearch(
  request: Request,
  ownerId: string,
  payload: Record<string, unknown>,
  startedAt: number,
): Promise<Response> {
  const limit = await deepResearchRateLimiter.checkAsync(getClientKey(request));
  if (!limit.allowed) {
    const response = rateLimitResponse(
      limit,
      'Too many deep research runs. Please wait before starting another.',
    );
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }

  const query =
    typeof payload.query === 'string' ? payload.query.replace(/\s+/g, ' ').trim() : '';
  if (query.length < DEEP_RESEARCH_MIN_QUERY_LENGTH || query.length > DEEP_RESEARCH_MAX_QUERY_LENGTH) {
    return Response.json(
      {
        error: 'Invalid deep research request.',
        details: [
          `query must be a string between ${DEEP_RESEARCH_MIN_QUERY_LENGTH} and ${DEEP_RESEARCH_MAX_QUERY_LENGTH} characters.`,
        ],
      },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const rawModelId = payload.modelId;
  const modelId =
    rawModelId === undefined
      ? undefined
      : typeof rawModelId === 'string'
        ? normalizeModelSelectionId(rawModelId)
        : undefined;
  if (rawModelId !== undefined && !modelId) {
    return Response.json(
      { error: 'Invalid deep research model selection.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  const pinSelectedModel = modelId ? isExplicitCatalogModelId(modelId) : false;

  const byokTavilyKey =
    request.headers.get('x-tavily-api-key')?.trim() ||
    (typeof payload.tavilyApiKey === 'string' ? payload.tavilyApiKey.trim().slice(0, 512) : '');

  const effectiveTavilyKey =
    byokTavilyKey || (isServerProvidersEnabled() ? process.env.TAVILY_SEARCH_API_KEY?.trim() : '');

  // Deep Research requires Tavily search to gather evidence. Without a key
  // (BYOK or server-configured) every hop returns empty and the run can never
  // produce a brief. Fail fast with an honest message instead of making the
  // user wait through empty searches.
  if (!effectiveTavilyKey) {
    return Response.json(
      {
        error:
          'Deep research is not configured. A Tavily Search API key is required to run a multi-hop investigation. Set TAVILY_SEARCH_API_KEY on the server or supply x-tavily-api-key with the request.',
      },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const runId = crypto.randomUUID();
  const store = getSteeringStore();
  try {
    await store.create({ runId, ownerId, query: query.slice(0, 200) });
  } catch {
    return Response.json(
      { error: 'Deep research is temporarily unavailable. Please try again.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const abortController = new AbortController();
  const abortWith = () =>
    abortController.abort(request.signal.reason ?? new DOMException('Client disconnected.', 'AbortError'));
  if (request.signal.aborted) abortWith();
  else request.signal.addEventListener('abort', abortWith, { once: true });

  const providerConfig = readDeepResearchProviderConfig(payload);
  /**
   * The completer reports which lane wrote the brief (`truncated` is also
   * surfaced through the engine's own onFinish plumbing). Logged sanitized, never
   * streamed: the lane label may name a server-configured provider.
   */
  const completer = createDeepResearchCompleter(
    request.headers,
    {
      ...(providerConfig ? { providerConfig } : {}),
      ...(modelId
        ? {
            modelId,
            pinSelectedModel,
          }
        : {}),
    },
    (meta) => {
      if (meta.truncated) {
        console.warn('[deep-research] synthesis stopped at the output cap; brief is partial.');
      }
    },
  );
  const encoder = new TextEncoder();

  const trySend = (controller: ReadableStreamDefaultController<Uint8Array>, event: DeepResearchEvent) => {
    try {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      return true;
    } catch {
      return false;
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (event: DeepResearchEvent) => {
        if (closed) return;
        if (!trySend(controller, event)) closed = true;
      };

      const executionDeadline = startedAt + DEEP_RESEARCH_EXECUTION_LIMIT_MS;
      let deadlineFired = false;
      /**
       * Backstop for a stage that ignores the cooperative deadline (a stalled
       * upstream that never settles). Aborting the shared signal makes the
       * engine return an empty, non-complete result and guarantees that an
       * honest `error` frame is written inside the reserved headroom.
       */
      const deadlineTimer = setTimeout(() => {
        deadlineFired = true;
        abortController.abort(new DeepResearchDeadlineError());
      }, Math.max(0, executionDeadline - Date.now()));
      (deadlineTimer as unknown as { unref?: () => void }).unref?.();

      try {
        const result = await runDeepResearch({
          runId,
          query,
          signal: abortController.signal,
          executionDeadline,
          ...(byokTavilyKey ? { tavilyApiKey: byokTavilyKey } : {}),
          complete: completer,
          pollSteering: async () => (await store.take(runId).catch(() => [])) ?? [],
          emit: send,
        });
        // The engine is responsible for its own terminal event. This is a
        // last-resort guard: a run that ends without a brief must not look complete.
        if (result.status === 'error') {
          const outOfBudget =
            deadlineFired || result.error?.code === 'research_deadline_exceeded';
          if (outOfBudget) {
            // The budget stopped the run. The engine stops silently (a stopped
            // run emits no terminal frame), so the reason has to come from here:
            // otherwise the client sees a closed stream and calls it finished.
            send(deepResearchDeadlineEvent());
          } else if (!result.aborted && !result.error?.code) {
            // A client disconnect also emits nothing, and has no reader left.
            send(deepResearchErrorEvent());
          }
        }
        if (result.status !== 'error') {
          // A brief exists: nothing was silently cut off, and the reserved
          // headroom is no longer needed.
          clearTimeout(deadlineTimer);
        }
      } catch {
        send(deepResearchErrorEvent());
      } finally {
        clearTimeout(deadlineTimer);
        request.signal.removeEventListener('abort', abortWith);
        await store.delete(runId).catch(() => undefined);
        if (!closed) {
          try {
            controller.close();
          } catch {
            /* Stream already closed. */
          }
        }
      }
    },
    cancel() {
      // Client disconnected mid-run: stop the pipeline and drop the steering run.
      abortController.abort(new DOMException('Client disconnected.', 'AbortError'));
      void store.delete(runId).catch(() => undefined);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'x-accel-buffering': 'no',
      'x-kavora-run-id': runId,
      Connection: 'keep-alive',
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Deduplicate researcher-supplied or merged sources by canonical URL and clean
 * noisy scraped boilerplate whitespace from source excerpts.
 */
function deduplicateAndCleanInputs(
  inputs: readonly ResearchSourceInput[],
): ResearchSourceInput[] {
  const result: ResearchSourceInput[] = [];
  const urlIndexMap = new Map<string, number>();
  const textSignatures = new Set<string>();

  for (const input of inputs) {
    const cleanedContent =
      cleanSnippet(input.content, MAX_RESEARCH_SOURCE_CONTENT_LENGTH) || input.content.trim();
    const normalized: ResearchSourceInput = {
      title: input.title,
      content: cleanedContent,
      ...(input.url ? { url: input.url } : {}),
    };

    if (normalized.url) {
      const key = canonicalUrlKey(normalized.url);
      const existingIdx = urlIndexMap.get(key);
      if (existingIdx !== undefined) {
        const existing = result[existingIdx]!;
        if (normalized.content.length > existing.content.length) {
          result[existingIdx] = normalized;
        }
        continue;
      }
      if (result.length >= MAX_RESEARCH_SOURCES) continue;
      urlIndexMap.set(key, result.length);
      result.push(normalized);
      continue;
    }

    const sig = `${normalized.title.toLowerCase()}::${normalized.content.toLowerCase()}`;
    if (textSignatures.has(sig)) continue;
    if (result.length >= MAX_RESEARCH_SOURCES) continue;
    textSignatures.add(sig);
    result.push(normalized);
  }

  return result;
}

async function getCachedWikiImages(
  query: string,
  useCache: boolean,
  signal?: AbortSignal,
): Promise<{ images: WebSearchImage[]; cached: boolean }> {
  const key = query.replace(/\s+/g, ' ').trim().toLowerCase();
  const now = Date.now();

  if (useCache) {
    const hit = wikiEnrichmentCache.get(key);
    if (hit && now < hit.expiresAt) {
      wikiEnrichmentCache.delete(key);
      wikiEnrichmentCache.set(key, hit);
      return { images: hit.images.map((img) => ({ ...img })), cached: true };
    }
    if (hit) wikiEnrichmentCache.delete(key);
  }

  const images = await enrichWikipediaImages(query, [], { signal });
  if (useCache && !signal?.aborted && images.length > 0) {
    while (wikiEnrichmentCache.size >= RESEARCH_CACHE_MAX_ENTRIES) {
      const oldestKey = wikiEnrichmentCache.keys().next().value;
      if (oldestKey === undefined) break;
      wikiEnrichmentCache.delete(oldestKey);
    }
    wikiEnrichmentCache.set(key, {
      expiresAt: Date.now() + RESEARCH_CACHE_TTL_MS,
      images: images.map((img) => ({ ...img })),
    });
  }
  return { images, cached: false };
}

export async function POST(request: Request): Promise<Response> {
  // Refuse cross-site POSTs before any provider or search quota is spent.
  if (!isSameOriginRequest(request)) return crossOriginRejectionResponse();

  // The execution budget starts when the request arrives: body read, owner
  // resolution and the pipeline all share the same `maxDuration` window.
  const startedAt = Date.now();

  if (contentLengthExceeds(request, RESEARCH_MAX_BODY_BYTES)) {
    return payloadTooLargeResponse();
  }

  // Read once before routing; an oversized cloned body can stall while the
  // other branch of the request stream remains unconsumed.
  const parsed = await readJsonBody(request, RESEARCH_MAX_BODY_BYTES);
  if (parsed.ok && isDeepResearchPayload(parsed.value)) {
    const deepPayload = parsed.value;
    return withRequestOwner(
      request,
      (ownerId) => handleDeepResearch(request, ownerId, deepPayload, startedAt),
      { operation: 'write' },
    );
  }

  const rateLimit = await researchRateLimiter.checkAsync(getClientKey(request));
  if (!rateLimit.allowed) {
    const response = rateLimitResponse(
      rateLimit,
      'Too many research requests. Please try again later.',
    );
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }

  if (!parsed.ok) {
    if (parsed.status === 413) return payloadTooLargeResponse();
    return Response.json(
      { error: 'Request body must contain valid JSON.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  const payload = parsed.value;
  const rawRecord = isRecord(payload) ? payload : undefined;
  const normalizedPayload =
    rawRecord && rawRecord.depth === undefined ? { ...rawRecord, depth: 'fast' } : payload;

  const validation = validateResearchRequest(normalizedPayload);
  if (!validation.success) {
    return Response.json(
      {
        error: 'Invalid research request.',
        details: validation.errors,
      },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  try {
    const includeImages =
      typeof rawRecord?.includeImages === 'boolean' ? rawRecord.includeImages : true;
    const enrichImages =
      typeof rawRecord?.enrichImages === 'boolean' ? rawRecord.enrichImages : true;
    const useCache = typeof rawRecord?.useCache === 'boolean' ? rawRecord.useCache : true;

    const byokTavilyKey =
      request.headers.get('x-tavily-api-key')?.trim() ||
      (typeof rawRecord?.tavilyApiKey === 'string' ? rawRecord.tavilyApiKey.trim() : '');
    const effectiveTavilyKey =
      byokTavilyKey ||
      (isServerProvidersEnabled() ? process.env.TAVILY_SEARCH_API_KEY?.trim() : '');
    const shouldSearchWeb =
      typeof rawRecord?.webSearch === 'boolean'
        ? rawRecord.webSearch
        : Boolean(effectiveTavilyKey);

    const userInputs = validation.data.sources
      ? deduplicateAndCleanInputs(validation.data.sources)
      : undefined;

    let effectiveSources: ResearchSourceInput[] | undefined = userInputs;
    let images: WebSearchImage[] | undefined;
    let cached: boolean | undefined;

    if (shouldSearchWeb && effectiveTavilyKey) {
      const searchQuery = validation.data.query.slice(0, WEB_SEARCH_MAX_QUERY_LENGTH);
      const outcome = await runWebSearch(searchQuery, {
        apiKey: effectiveTavilyKey,
        signal: request.signal,
        includeImages,
        enrichImages,
        useCache,
      });

      if (outcome.ok) {
        images = outcome.images;
        cached = outcome.cached === true;
        const webInputs: ResearchSourceInput[] = outcome.sources.map((source) => ({
          title: source.title,
          content: source.snippet || source.title,
          url: source.url,
        }));

        if (!userInputs || userInputs.length === 0) {
          effectiveSources = deduplicateAndCleanInputs(webInputs);
        } else if (rawRecord?.webSearch === true) {
          effectiveSources = deduplicateAndCleanInputs([...userInputs, ...webInputs]);
        }
      }
    } else if (includeImages && rawRecord?.enrichImages === true) {
      const searchQuery = validation.data.query.slice(0, WEB_SEARCH_MAX_QUERY_LENGTH);
      const wiki = await getCachedWikiImages(searchQuery, useCache, request.signal);
      if (wiki.images.length > 0) {
        images = wiki.images;
        cached = wiki.cached;
      }
    }

    const result = synthesizeResearch({
      ...validation.data,
      ...(effectiveSources !== undefined ? { sources: effectiveSources } : {}),
    });

    return Response.json(
      {
        ...result,
        ...(images && images.length > 0 ? { images } : {}),
        ...(cached !== undefined ? { cached } : {}),
      },
      {
        headers: { 'Cache-Control': 'no-store' },
      },
    );
  } catch {
    return Response.json(
      { error: 'Research synthesis could not be completed. Please try again.' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
