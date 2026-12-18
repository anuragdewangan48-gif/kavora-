export const DEFAULT_RATE_LIMIT = 30;
export const DEFAULT_RATE_WINDOW_MS = 60_000;

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Unix epoch timestamp in milliseconds when the oldest request expires. */
  resetAt: number;
  /** Milliseconds until resetAt. */
  retryAfterMs: number;
  /**
   * True when the distributed backend could not be consulted and the caller
   * asked for fail-closed enforcement. Such a result is never an ordinary
   * rate-limit rejection: routes must answer HTTP 503, not 429.
   */
  backendUnavailable?: boolean;
}

export interface RateLimiterOptions {
  limit?: number;
  windowMs?: number;
  maxClients?: number;
  now?: () => number;
  /** Namespace prefix for the distributed (Upstash) key. */
  prefix?: string;
  /** Override the fetch implementation (tests). Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Override Upstash credentials (tests). Defaults to env vars. */
  upstashUrl?: string;
  upstashToken?: string;
  /**
   * Enforcement policy when distributed Redis cannot be used.
   *
   * - `false` (default): keep the documented in-memory fallback. Documented,
   *   per-process enforcement instead of no enforcement at all.
   * - `true`: never silently downgrade to per-process enforcement. When the
   *   credentials are missing (in production) or the Redis call fails, the
   *   result carries `backendUnavailable: true` and routes answer 503.
   *
   * Fail-closed is forced off outside production: development, tests and CI
   * must keep working without Redis credentials, and a 503 in development
   * would be indistinguishable from a broken app.
   */
  failClosed?: boolean;
  /** Environment source (tests). Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Upstash request deadline override (primarily for deterministic tests). */
  upstashTimeoutMs?: number;
}

export interface RateLimiter {
  check(clientKey: string): RateLimitResult;
  /**
   * Distributed-aware check. Uses Upstash Redis REST via fetch when
   * UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are configured;
   * otherwise falls back to the in-memory sliding window (with a one-time
   * server warning in production). The synchronous `check` is kept for
   * backward compatibility (Agent 1 / web-search) and always uses memory.
   * It never reports `backendUnavailable` because it never consults Redis.
   */
  checkAsync(clientKey: string): Promise<RateLimitResult>;
  reset(clientKey?: string): void;
  resetAsync(clientKey?: string): Promise<void>;
}

const DEFAULT_MAX_CLIENTS = 10_000;
/** Bound Redis REST latency so a stalled rate-limit backend cannot stall chat startup indefinitely. */
export const UPSTASH_REQUEST_TIMEOUT_MS = 2_500;

export interface UpstashConfig {
  url: string;
  token: string;
}

export function getUpstashConfig(overrides?: {
  url?: string;
  token?: string;
}): UpstashConfig | null {
  const url = (overrides?.url ?? process.env.UPSTASH_REDIS_REST_URL)?.trim();
  const token = (overrides?.token ?? process.env.UPSTASH_REDIS_REST_TOKEN)?.trim();
  if (url && token) return { url: url.replace(/\/+$/, ''), token };
  return null;
}

let warnedInMemoryFallback = false;

function warnInMemoryFallbackOnce(): void {
  if (process.env.NODE_ENV !== 'production' || warnedInMemoryFallback) return;
  warnedInMemoryFallback = true;
  console.warn(
    '[kavora] UPSTASH_REDIS_REST_URL/UPSTASH_REDIS_REST_TOKEN not configured; ' +
      'using in-memory rate limiting (per-process, not shared across instances).',
  );
}

let warnedFailClosedUnavailable = false;

/**
 * One-time, credential-free warning for the fail-closed path. Never log the
 * Upstash URL or token: infrastructure details stay server-side.
 */
function warnBackendUnavailableOnce(reason: 'not_configured' | 'request_failed'): void {
  if (warnedFailClosedUnavailable) return;
  warnedFailClosedUnavailable = true;
  console.error(
    `[kavora] Distributed rate limiting is unavailable (${reason}) and fail-closed ` +
      'enforcement is enabled; returning 503 instead of throttling per-process.',
  );
}

/** Reset the one-time fallback warning flag (tests only). */
export function __resetRateLimitWarningsForTests(): void {
  warnedInMemoryFallback = false;
  warnedFailClosedUnavailable = false;
}

const UPSTASH_EVAL_SCRIPT = [
  "local count = redis.call('INCR', KEYS[1])",
  "local ttl = redis.call('PTTL', KEYS[1])",
  "if ttl == -1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) ttl = tonumber(ARGV[1]) end",
  'return {count, ttl}',
].join('\n');

async function upstashCheck(
  config: UpstashConfig,
  prefix: string,
  clientKey: string,
  limit: number,
  windowMs: number,
  timestamp: number,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<RateLimitResult> {
  const windowStart = Math.floor(timestamp / windowMs) * windowMs;
  const remainingMs = windowMs - (timestamp - windowStart);
  const key = `kavora:rl:${prefix}:${encodeURIComponent(clientKey)}:${windowStart}`;
  const response = await fetchImpl(config.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(['EVAL', UPSTASH_EVAL_SCRIPT, 1, key, String(remainingMs)]),
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`Upstash rate-limit request failed (HTTP ${response.status}).`);
  const data: unknown = await response.json();
  // Single-command REST replies look like { result: [count, ttl] };
  // pipeline replies look like [{ result: [count, ttl] }].
  const raw = Array.isArray(data) ? (data[0] as { result?: unknown } | undefined)?.result : (data as { result?: unknown })?.result;
  const pair = Array.isArray(raw) ? raw : [];
  const count = Number(pair[0]);
  const ttl = Number(pair[1]);
  if (!Number.isFinite(count) || !Number.isFinite(ttl)) {
    throw new Error('Upstash rate-limit response was malformed.');
  }
  const allowed = count <= limit;
  const retryAfterMs = Math.max(0, ttl);
  return {
    allowed,
    limit,
    remaining: Math.max(0, limit - count),
    resetAt: timestamp + retryAfterMs,
    retryAfterMs,
  };
}

/**
 * Fail-closed result: the distributed backend could not be consulted, so the
 * limiter refuses to admit traffic on unverified per-process accounting.
 * Routes must translate this into HTTP 503 (`RATE_LIMIT_BACKEND_UNAVAILABLE`).
 */
function unavailableResult(limit: number, windowMs: number, timestamp: number): RateLimitResult {
  const resetAt = timestamp + windowMs;
  return {
    allowed: false,
    limit,
    remaining: 0,
    resetAt,
    retryAfterMs: windowMs,
    backendUnavailable: true,
  };
}

async function upstashDelete(
  config: UpstashConfig,
  prefix: string,
  clientKey: string,
  windowMs: number,
  timestamp: number,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<void> {
  const windowStart = Math.floor(timestamp / windowMs) * windowMs;
  const key = `kavora:rl:${prefix}:${encodeURIComponent(clientKey)}:${windowStart}`;
  const response = await fetchImpl(config.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(['DEL', key]),
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`Upstash rate-limit reset failed (HTTP ${response.status}).`);
}

/** Create an in-memory sliding-window limiter; the clock is injectable for tests. */
export function createRateLimiter(options: RateLimiterOptions = {}): RateLimiter {
  const limit = options.limit ?? DEFAULT_RATE_LIMIT;
  const windowMs = options.windowMs ?? DEFAULT_RATE_WINDOW_MS;
  const maxClients = options.maxClients ?? DEFAULT_MAX_CLIENTS;
  const now = options.now ?? Date.now;
  const prefix = options.prefix ?? 'default';
  const upstashTimeoutMs = options.upstashTimeoutMs ?? UPSTASH_REQUEST_TIMEOUT_MS;
  if (!Number.isFinite(upstashTimeoutMs) || upstashTimeoutMs <= 0) {
    throw new RangeError('Upstash request timeout must be greater than zero.');
  }
  const env = options.env ?? process.env;
  // Fail-closed is a production-only policy: outside production there are
  // legitimately no Redis credentials, and a 503 there would only look like a
  // broken app. Callers opt in explicitly; the default stays fail-open.
  const failClosed = options.failClosed === true && env.NODE_ENV === 'production';

  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError('Rate limit must be a positive integer.');
  }
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new RangeError('Rate-limit window must be greater than zero.');
  }
  if (!Number.isInteger(maxClients) || maxClients < 1) {
    throw new RangeError('Max clients must be a positive integer.');
  }

  const requestsByClient = new Map<string, number[]>();
  let lastSweepAt = 0;

  function removeExpiredRequests(clientKey: string, timestamp: number): number[] {
    const cutoff = timestamp - windowMs;
    const activeRequests = (requestsByClient.get(clientKey) ?? []).filter(
      (requestTime) => requestTime > cutoff,
    );

    if (activeRequests.length > 0) requestsByClient.set(clientKey, activeRequests);
    else requestsByClient.delete(clientKey);

    return activeRequests;
  }

  const limiter: RateLimiter = {
    check(clientKey: string): RateLimitResult {
      const key = clientKey.trim() || 'anonymous';
      const timestamp = now();

      // Periodically sweep inactive keys so transient client IDs do not grow the map forever.
      if (timestamp - lastSweepAt >= Math.min(windowMs, 60_000)) {
        for (const keyInStore of requestsByClient.keys()) {
          removeExpiredRequests(keyInStore, timestamp);
        }
        lastSweepAt = timestamp;
      }

      if (!requestsByClient.has(key) && requestsByClient.size >= maxClients) {
        const oldestKey = requestsByClient.keys().next().value;
        if (oldestKey !== undefined) requestsByClient.delete(oldestKey);
      }

      const activeRequests = removeExpiredRequests(key, timestamp);
      const allowed = activeRequests.length < limit;
      if (allowed) activeRequests.push(timestamp);

      if (activeRequests.length > 0) requestsByClient.set(key, activeRequests);
      else requestsByClient.delete(key);

      const resetAt = (activeRequests[0] ?? timestamp) + windowMs;
      return {
        allowed,
        limit,
        remaining: Math.max(0, limit - activeRequests.length),
        resetAt,
        retryAfterMs: Math.max(0, resetAt - timestamp),
      };
    },

    async checkAsync(clientKey: string): Promise<RateLimitResult> {
      const key = clientKey.trim() || 'anonymous';
      const config = getUpstashConfig({
        // Explicit option wins, then the injected env (tests), then process.env.
        url: options.upstashUrl ?? env.UPSTASH_REDIS_REST_URL,
        token: options.upstashToken ?? env.UPSTASH_REDIS_REST_TOKEN,
      });
      if (!config || typeof (options.fetchImpl ?? globalThis.fetch) !== 'function') {
        if (failClosed) {
          warnBackendUnavailableOnce('not_configured');
          return unavailableResult(limit, windowMs, now());
        }
        warnInMemoryFallbackOnce();
        return limiter.check(key);
      }
      const fetchImpl = (options.fetchImpl ?? globalThis.fetch) as typeof fetch;
      try {
        return await upstashCheck(config, prefix, key, limit, windowMs, now(), fetchImpl, upstashTimeoutMs);
      } catch (error) {
        if (failClosed) {
          // Never surface the exception text: it can name the Redis endpoint.
          warnBackendUnavailableOnce('request_failed');
          return unavailableResult(limit, windowMs, now());
        }
        console.warn(
          '[kavora] Upstash rate-limit check failed; falling back to in-memory limiter.',
          error instanceof Error ? error.message : error,
        );
        return limiter.check(key);
      }
    },

    reset(clientKey?: string): void {
      if (clientKey === undefined) requestsByClient.clear();
      else requestsByClient.delete(clientKey);
    },

    async resetAsync(clientKey?: string): Promise<void> {
      limiter.reset(clientKey);
      const config = getUpstashConfig({
        // Explicit option wins, then the injected env (tests), then process.env.
        url: options.upstashUrl ?? env.UPSTASH_REDIS_REST_URL,
        token: options.upstashToken ?? env.UPSTASH_REDIS_REST_TOKEN,
      });
      if (!config) return;
      const fetchImpl = options.fetchImpl ?? globalThis.fetch;
      if (typeof fetchImpl !== 'function') return;
      try {
        if (clientKey !== undefined) {
          await upstashDelete(config, prefix, clientKey, windowMs, now(), fetchImpl, upstashTimeoutMs);
        }
        // Clearing every distributed key would require a SCAN; the in-memory
        // clear above covers the fallback path. Documented limitation.
      } catch {
        /* Best-effort: reset must never throw into request handling. */
      }
    },
  };

  return limiter;
}

// ---------------------------------------------------------------------------
// Deployment-wide enforcement policy
// ---------------------------------------------------------------------------

/**
 * Opt-in env switch for fail-closed rate limiting on the expensive endpoints
 * (chat, research, tools, live voice, DB writes).
 *
 * Off by default on purpose: production is only fail-closed once the Upstash
 * credentials in that environment have been verified. Turning this on without
 * working Redis credentials makes those endpoints answer 503 instead of
 * silently throttling per process — the honest answer, but a hard outage, so
 * it must be a deliberate deploy decision.
 */
export const FAIL_CLOSED_ENV_VAR = 'KAVORA_RATE_LIMIT_FAIL_CLOSED';

/** True when the operator asked for fail-closed enforcement (production only). */
export function isFailClosedRequested(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env[FAIL_CLOSED_ENV_VAR]?.trim().toLowerCase() !== 'on') return false;
  return env.NODE_ENV === 'production';
}

/**
 * Whether the distributed rate-limit backend is actually usable, without
 * revealing any credential. Used by readiness checks and diagnostics.
 */
export function isDistributedRateLimitConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(
    env.UPSTASH_REDIS_REST_URL?.trim() && env.UPSTASH_REDIS_REST_TOKEN?.trim(),
  );
}

/**
 * Effective policy for one limiter: fail-closed only when requested *and* the
 * environment is production. Exported so route modules can construct their
 * limiters with a single readable expression.
 */
export function rateLimitPolicy(
  env: Record<string, string | undefined> = process.env,
): { failClosed: boolean } {
  return { failClosed: isFailClosedRequested(env) };
}

export const chatRateLimiter = createRateLimiter({
  prefix: 'chat',
  ...rateLimitPolicy(),
});

export function checkRateLimit(clientKey: string): RateLimitResult {
  return chatRateLimiter.check(clientKey);
}

/** Async (Upstash-aware) variant of {@link checkRateLimit}. */
export function checkRateLimitAsync(clientKey: string): Promise<RateLimitResult> {
  return chatRateLimiter.checkAsync(clientKey);
}

/** Clear the shared route limiter between tests or administrative resets. */
export function resetRateLimitStore(clientKey?: string): void {
  chatRateLimiter.reset(clientKey);
}

// ---------------------------------------------------------------------------
// Client identity (platform-verified IP)
// ---------------------------------------------------------------------------

/**
 * Derive the rate-limit bucket from a platform-verified IP.
 * Priority: Vercel (`x-vercel-forwarded-for`) -> `x-real-ip` ->
 * `cf-connecting-ip` -> last entry of `x-forwarded-for`.
 * The first `x-forwarded-for` entry is client-controlled and spoofable, so it
 * is never trusted; proxies append to the right, making the last entry the
 * closest to the platform edge.
 */
export function getClientKey(request: Request): string {
  const vercel = request.headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim();
  if (vercel) return vercel;
  const realIp = request.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;
  const cf = request.headers.get('cf-connecting-ip')?.trim();
  if (cf) return cf;
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    const parts = forwarded
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1]!;
  }
  return 'anonymous';
}

export function isAnonymousClient(clientKey: string): boolean {
  return clientKey.trim() === '' || clientKey === 'anonymous';
}

// ---------------------------------------------------------------------------
// Kill switch: server provider keys
// ---------------------------------------------------------------------------

/**
 * `KAVORA_SERVER_PROVIDERS=off` disables all server-side provider keys.
 * BYOK keys supplied by the caller are unaffected. Any other value (or unset)
 * keeps server providers enabled.
 */
export function isServerProvidersEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.KAVORA_SERVER_PROVIDERS?.trim().toLowerCase() !== 'off';
}

export function isServerProvidersDisabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return !isServerProvidersEnabled(env);
}

// ---------------------------------------------------------------------------
// Bounded request bodies (413 before JSON parsing)
// ---------------------------------------------------------------------------

export const DEFAULT_MAX_BODY_BYTES = 256_000;

export type BoundedBodyResult =
  | { ok: true; text: string }
  | { ok: false; status: 413; message: string };

export type BoundedJsonResult =
  | { ok: true; value: unknown }
  | { ok: false; status: 400 | 413; message: string };

/** Cheap pre-check on the declared Content-Length, before reading any bytes. */
export function contentLengthExceeds(request: Request, maxBytes: number): boolean {
  const header = request.headers.get('content-length');
  if (!header) return false;
  const declared = Number(header);
  return Number.isFinite(declared) && declared > maxBytes;
}

export function payloadTooLargeResponse(message = 'Request body too large.'): Response {
  return Response.json(
    { error: { code: 'PAYLOAD_TOO_LARGE', message } },
    { status: 413, headers: { 'Cache-Control': 'no-store' } },
  );
}

/** Read a request body with a hard byte cap; never buffers more than maxBytes+1. */
export async function readBoundedBody(
  request: Request,
  maxBytes: number,
): Promise<BoundedBodyResult> {
  if (contentLengthExceeds(request, maxBytes)) {
    return { ok: false, status: 413, message: 'Request body too large.' };
  }
  if (!request.body) return { ok: true, text: '' };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, status: 413, message: 'Request body too large.' };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const decoder = new TextDecoder();
  const text =
    chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join('') + decoder.decode();
  return { ok: true, text };
}

/** Bounded read + JSON parse. Oversized bodies yield 413 before any parsing. */
export async function readJsonBody(
  request: Request,
  maxBytes: number = DEFAULT_MAX_BODY_BYTES,
): Promise<BoundedJsonResult> {
  const body = await readBoundedBody(request, maxBytes);
  if (!body.ok) return body;
  if (!body.text.trim()) {
    return { ok: false, status: 400, message: 'Request body must contain valid JSON.' };
  }
  try {
    return { ok: true, value: JSON.parse(body.text) };
  } catch {
    return { ok: false, status: 400, message: 'Request body must contain valid JSON.' };
  }
}

// ---------------------------------------------------------------------------
// 429 responses
// ---------------------------------------------------------------------------

export function withRateLimitHeaders(headers: Headers, result: RateLimitResult): void {
  headers.set('X-RateLimit-Limit', String(result.limit));
  headers.set('X-RateLimit-Remaining', String(result.remaining));
  headers.set('X-RateLimit-Reset', String(Math.ceil(result.resetAt / 1000)));
}

/** Header-safe, credential-free code for an infrastructure failure. */
export const RATE_LIMIT_BACKEND_UNAVAILABLE_CODE = 'RATE_LIMIT_BACKEND_UNAVAILABLE';

/**
 * Build the response for a refused request.
 *
 * A genuine rate-limit rejection is 429. When the distributed limiter could
 * not be reached under a fail-closed policy the request was never counted, so
 * answering 429 would misreport an infrastructure failure as client abuse:
 * that case is 503 with a distinct error code.
 */
export function rateLimitResponse(
  result: RateLimitResult,
  message = 'Too many requests. Please try again after the rate-limit window resets.',
): Response {
  const headers = new Headers();
  withRateLimitHeaders(headers, result);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  if (result.backendUnavailable) {
    // A short retry hint: the backend may recover on the next request.
    headers.set('Retry-After', '5');
    headers.set('Cache-Control', 'no-store');
    return Response.json(
      {
        error: {
          code: RATE_LIMIT_BACKEND_UNAVAILABLE_CODE,
          message:
            'Rate limiting is temporarily unavailable. Please try again in a moment.',
        },
      },
      { status: 503, headers },
    );
  }
  headers.set('Retry-After', String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))));
  return Response.json(
    { error: { code: 'RATE_LIMITED', message, resetAt: result.resetAt } },
    { status: 429, headers },
  );
}

/** 429 for concurrency caps, where no sliding-window result exists. */
export function concurrencyLimitResponse(
  message = 'Too many concurrent requests. Please retry shortly.',
  retryAfterSeconds = 5,
): Response {
  const headers = new Headers();
  headers.set('Retry-After', String(retryAfterSeconds));
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return Response.json(
    { error: { code: 'RATE_LIMITED', message } },
    { status: 429, headers },
  );
}

// ---------------------------------------------------------------------------
// Per-caller concurrency guard (per-process; the rate limiter is the
// distributed backstop via Upstash when configured)
// ---------------------------------------------------------------------------

export class ConcurrencyGuard {
  private counts = new Map<string, number>();

  constructor(readonly maxPerClient: number) {
    if (!Number.isInteger(maxPerClient) || maxPerClient < 1) {
      throw new RangeError('Concurrency cap must be a positive integer.');
    }
  }

  tryAcquire(clientKey: string): boolean {
    const key = clientKey.trim() || 'anonymous';
    const current = this.counts.get(key) ?? 0;
    if (current >= this.maxPerClient) return false;
    this.counts.set(key, current + 1);
    return true;
  }

  release(clientKey: string): void {
    const key = clientKey.trim() || 'anonymous';
    const current = this.counts.get(key) ?? 0;
    if (current <= 1) this.counts.delete(key);
    else this.counts.set(key, current - 1);
  }

  count(clientKey: string): number {
    return this.counts.get(clientKey.trim() || 'anonymous') ?? 0;
  }

  reset(clientKey?: string): void {
    if (clientKey === undefined) this.counts.clear();
    else this.counts.delete(clientKey.trim() || 'anonymous');
  }
}
