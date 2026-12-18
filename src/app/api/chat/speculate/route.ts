import {
  getClientKey,
  contentLengthExceeds,
  payloadTooLargeResponse,
  rateLimitResponse,
  readJsonBody,
  withRateLimitHeaders,
} from '@/lib/ai/rate-limit';
import type { ValidationIssue } from '@/lib/ai/types';
import { readProviderHeaders, SIMILARITY_THRESHOLD } from '@/lib/ai/model-router';
import {
  buildSpeculativeHitStream,
  findSpeculationMatch,
  getSpeculativeCache,
  isSpeculationEnabled,
  SPECULATE_MAX_BODY_BYTES,
  SPECULATION_DEADLINE_MS,
  speculationRateLimiter,
  startSpeculation,
  summarizeEntry,
  validateSpeculationRequest,
  type SpeculationProviderConfig,
} from '@/lib/ai/speculative-engine';
import { getOwner, withOwnerCookie } from '@/server/identity/owner';

/**
 * POST /api/chat/speculate
 *
 * Speculative ("pre-crime") execution endpoint used by `useSpeculativeInput`.
 *
 * Body `{ action: "prefetch", draft, context, providerConfig? }` runs while the
 * user is still typing: the draft's intent is classified and routed, the
 * failover lane is pre-warmed, memory / knowledge / web-search context is
 * pre-fetched, and the first response chunk is generated and cached (ephemeral,
 * owner-scoped LRU keyed by the draft's semantic hash). The response is a JSON
 * summary that includes the cached leading chunk.
 *
 * Body `{ action: "commit", prompt, speculationId? }` runs when the user presses
 * Enter. If the prompt matches a cached draft (similarity >= 0.88) the cached
 * chunk is streamed immediately as `/api/chat`-compatible SSE (`delta`, `meta`,
 * `done`) with `X-Kavora-Speculation: hit`; otherwise a JSON `miss` is returned
 * so the client proceeds with the normal chat request.
 *
 * Access: anonymous, rate-limited per client key (30/min), body capped at 64KB,
 * entries scoped to the owner cookie (or client IP as a fallback) so one user
 * can never read another user's speculative output. Credentials from BYOK
 * headers are used for this request only and never cached or echoed.
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 15;

const THRESHOLD = SIMILARITY_THRESHOLD;

interface OwnerScope {
  scope: string;
  ownerId?: string;
  setCookie: string | null;
}

function json(body: unknown, status: number, headers: Headers, owner: OwnerScope): Response {
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  return withOwnerCookie(Response.json(body, { status, headers }), { setCookie: owner.setCookie });
}

function validationError(message: string, errors: ValidationIssue[], owner: OwnerScope): Response {
  return json(
    { error: { code: 'VALIDATION_ERROR', message, details: errors } },
    400,
    new Headers(),
    owner,
  );
}

function disabledResponse(owner: OwnerScope): Response {
  return json(
    {
      error: {
        code: 'SPECULATION_DISABLED',
        message: 'Speculative execution is disabled on this server.',
      },
    },
    503,
    new Headers(),
    owner,
  );
}

function delay(ms: number, signal?: AbortSignal): Promise<'timeout'> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve('timeout');
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function POST(request: Request): Promise<Response> {
  const receivedAt = performance.now();
  const headers = new Headers({ 'Cache-Control': 'no-store' });

  if (contentLengthExceeds(request, SPECULATE_MAX_BODY_BYTES)) {
    return payloadTooLargeResponse('The speculative request body is too large.');
  }

  const clientKey = getClientKey(request);
  const rateLimit = await speculationRateLimiter.checkAsync(clientKey);
  withRateLimitHeaders(headers, rateLimit);
  if (!rateLimit.allowed) {
    const response = rateLimitResponse(
      rateLimit,
      'Too many speculative requests. Please slow down and try again shortly.',
    );
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }

  // Speculative output is private to the workspace that produced it.
  let owner: OwnerScope = { scope: `client:${clientKey}`, setCookie: null };
  try {
    const resolved = await getOwner(request);
    owner = {
      scope: `owner:${resolved.ownerId}`,
      ownerId: resolved.ownerId,
      setCookie: resolved.setCookie,
    };
  } catch {
    // A client-IP fallback would let unrelated users behind the same NAT share
    // speculative output. Owner signing is mandatory for this private cache.
    return json(
      {
        error: {
          code: 'OWNER_IDENTITY_UNAVAILABLE',
          message: 'Private speculative execution is not configured on this server.',
        },
      },
      503,
      headers,
      { scope: 'unavailable', setCookie: null },
    );
  }

  const parsed = await readJsonBody(request, SPECULATE_MAX_BODY_BYTES);
  if (!parsed.ok) {
    if (parsed.status === 413)
      return payloadTooLargeResponse('The speculative request body is too large.');
    return validationError(
      'Request body must contain valid JSON.',
      [{ path: '', code: 'invalid_json', message: 'Request body must contain valid JSON.' }],
      owner,
    );
  }

  const validation = validateSpeculationRequest(parsed.value);
  if (!validation.ok)
    return validationError('Request validation failed.', validation.errors, owner);

  if (!isSpeculationEnabled()) return disabledResponse(owner);

  const cache = getSpeculativeCache();
  const data = validation.data;
  const headerConfig = readProviderHeaders(request.headers);
  const headerProviderConfig: SpeculationProviderConfig | undefined = headerConfig.provider
    ? {
        provider: headerConfig.provider,
        ...(headerConfig.apiKey ? { apiKey: headerConfig.apiKey } : {}),
        ...(headerConfig.model ? { upstreamModel: headerConfig.model } : {}),
      }
    : undefined;
  const providerConfig = data.providerConfig ?? headerProviderConfig;

  // -------------------------------------------------------------------------
  // commit: the user pressed Enter
  // -------------------------------------------------------------------------
  if (data.action === 'commit') {
    let match: Awaited<ReturnType<typeof findSpeculationMatch>> = null;
    try {
      match = await findSpeculationMatch(cache, owner.scope, data.prompt, {
        speculationId: data.speculationId,
        threshold: THRESHOLD,
        signal: request.signal,
        context: data.context,
        ...(providerConfig ? { providerConfig } : {}),
      });
    } catch {
      match = null;
    }

    if (!match) {
      headers.set('X-Kavora-Speculation', 'miss');
      return json(
        { status: 'miss', reason: 'no-match', similarityThreshold: THRESHOLD },
        200,
        headers,
        owner,
      );
    }

    headers.set('X-Kavora-Similarity', match.similarity.toFixed(3));
    headers.set(
      'X-Kavora-Speculation-Age-Ms',
      String(Math.max(0, Date.now() - match.entry.createdAt)),
    );
    if (!match.hit) {
      headers.set('X-Kavora-Speculation', 'miss');
      return json(
        {
          status: 'miss',
          reason: match.reason ?? 'not-ready',
          speculationId: match.entry.id,
          similarity: Number(match.similarity.toFixed(3)),
          similarityThreshold: THRESHOLD,
        },
        200,
        headers,
        owner,
      );
    }

    headers.set('X-Kavora-Speculation', 'hit');
    headers.set('X-Kavora-Speculation-Id', match.entry.id);
    headers.set('Content-Type', 'text/event-stream; charset=utf-8');
    headers.set('Cache-Control', 'no-store, no-transform');
    headers.set('X-Accel-Buffering', 'no');
    const latencyMs = performance.now() - receivedAt;
    const stream = buildSpeculativeHitStream(match.entry, {
      similarity: match.similarity,
      latencyMs,
      promptText: data.prompt,
    });
    return withOwnerCookie(new Response(stream, { status: 200, headers }), {
      setCookie: owner.setCookie,
    });
  }

  // -------------------------------------------------------------------------
  // prefetch: the user paused while typing
  // -------------------------------------------------------------------------
  // Deep Research has a separate multi-stage endpoint. Never generate a chat
  // prefix for it or allow it to join an ordinary chat draft.
  if (data.context.deepResearch) {
    return validationError(
      'Deep Research does not use speculative chat prefetch.',
      [{ path: 'context.deepResearch', code: 'invalid_mode', message: 'Use /api/research for Deep Research.' }],
      owner,
    );
  }

  const started = startSpeculation(
    {
      draft: data.draft,
      scope: owner.scope,
      context: data.context,
      ...(providerConfig ? { providerConfig } : {}),
      ...(owner.ownerId ? { ownerId: owner.ownerId } : {}),
      signal: request.signal,
    },
    {},
    cache,
  );

  let timedOut = false;
  try {
    const outcome = await Promise.race([
      started.done.then(() => 'done' as const),
      delay(SPECULATION_DEADLINE_MS, request.signal),
    ]);
    timedOut = outcome === 'timeout';
  } catch {
    // The client went away (it kept typing): the pipeline is aborted through the
    // request signal; respond with whatever the entry holds.
  }

  const summary = summarizeEntry(started.entry);
  if (timedOut && started.entry.status === 'in-flight') summary.status = 'in-flight-timeout';
  headers.set('X-Kavora-Speculation', summary.status);
  headers.set('X-Kavora-Speculation-Id', summary.speculationId);
  if (summary.ttftMs !== undefined)
    headers.set('X-Kavora-Speculation-Ttft-Ms', String(summary.ttftMs));
  return json(
    { ...summary, joined: started.joined, similarityThreshold: THRESHOLD },
    200,
    headers,
    owner,
  );
}
