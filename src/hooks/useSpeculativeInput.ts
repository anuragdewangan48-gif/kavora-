'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  analyzePrompt,
  meetsSpeculativeThreshold,
  semanticSimilarity,
  SIMILARITY_THRESHOLD,
  SPECULATIVE_INPUT_THRESHOLDS,
} from '@/lib/ai/model-router';

/**
 * useSpeculativeInput — "pre-crime" execution while the user is still typing.
 *
 * Wire `updateDraft` to the composer's `onChange`. After a 180ms pause on a
 * draft of at least 18 characters (or 4 words), the hook posts the draft to
 * `POST /api/chat/speculate`, which classifies and routes the intent, pre-warms
 * the failover connection, pre-fetches memory / knowledge / web-search context,
 * and caches the model's leading response chunk (owner-scoped, 90s TTL).
 *
 * When the user presses Enter, `consume(prompt)` is synchronous: if the cached
 * result's draft is at least 88% similar to the submitted prompt, the leading
 * chunk is returned immediately (sub-frame, no network) so the host can render
 * it before `/api/chat` produces its first byte. `createSpeculativePrefixFilter`
 * then strips that prefix from the real stream so the text is not duplicated.
 *
 * The hook is defensive by design: it never throws into the composer, backs off
 * on 429s, skips greetings and oversize drafts, stays quiet while the tab is
 * hidden or the device is offline / data-saver, and aborts superseded requests.
 */

export type SpeculationStatus =
  'idle' | 'scheduled' | 'in-flight' | 'ready' | 'consumed' | 'skipped' | 'error' | 'disabled';

export interface SpeculationContextInput {
  modelId?: string;
  extendedThinking?: boolean;
  webSearch?: boolean;
  deepResearch?: boolean;
  responseStyle?: 'concise' | 'balanced' | 'detailed';
  threadId?: string | null;
  history?: ReadonlyArray<{ role: 'user' | 'assistant' | 'system'; content: string }>;
}

interface NormalizedSpeculationContext extends SpeculationContextInput {
  modelId: string;
  extendedThinking: boolean;
  webSearch: boolean;
  deepResearch: boolean;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
}

function normalizeSpeculationContext(
  input: SpeculationContextInput,
): NormalizedSpeculationContext {
  return {
    modelId: input.modelId ?? 'kavora',
    extendedThinking: input.extendedThinking ?? false,
    webSearch: input.webSearch ?? false,
    deepResearch: input.deepResearch ?? false,
    responseStyle: input.responseStyle,
    threadId: input.threadId,
    history: (input.history ?? [])
      .filter((message) => message.role !== 'system' && message.content.trim().length > 0)
      .slice(-MAX_HISTORY_MESSAGES)
      .map((message) => ({
        role: message.role === 'assistant' ? ('assistant' as const) : ('user' as const),
        content: message.content.slice(0, MAX_HISTORY_CHARS),
      })),
  };
}

/** A cached answer is reusable only for the exact generation context. */
export function speculationContextsMatch(
  left: SpeculationContextInput,
  right: SpeculationContextInput,
): boolean {
  return (
    JSON.stringify(normalizeSpeculationContext(left)) ===
    JSON.stringify(normalizeSpeculationContext(right))
  );
}

/** Serializable summary returned by the speculate route (never contains credentials). */
export interface SpeculationResult {
  status: 'in-flight' | 'ready' | 'failed' | 'skipped' | 'in-flight-timeout';
  speculationId: string;
  semanticHash: string;
  intent: string;
  modality: string;
  complexity: string;
  tier: string;
  route: {
    tier: string;
    intent: string;
    complexity: string;
    primary: { provider: string; model: string } | null;
    secondary: { provider: string; model: string } | null;
    lanes: Array<{ provider: string; model: string }>;
    failoverAfterMs: number;
    rationale: string;
  };
  prefetch: { ragChunks: number; knowledgeHits: number; webSources: number; prewarmed: string[] };
  firstChunk?: string;
  ttftMs?: number;
  laneSwitches: Array<{
    provider: string;
    model: string;
    index: number;
    reason: string;
    ttftMs?: number;
    error?: string;
  }>;
  createdAt: number;
  expiresAt: number;
  ageMs: number;
  similarityThreshold: number;
  error?: string;
  /** The draft this result was computed for (added client side). */
  draft?: string;
}

export interface SpeculationHit {
  speculationId: string;
  semanticHash: string;
  /** Leading response text to render before the real stream starts. */
  firstChunk: string;
  similarity: number;
  intent: string;
  tier: string;
  route: SpeculationResult['route'];
  prefetch: SpeculationResult['prefetch'];
  draft: string;
  createdAt: number;
  ageMs: number;
  ttftMs?: number;
}

export interface SpeculationStats {
  dispatched: number;
  completed: number;
  failed: number;
  hits: number;
  misses: number;
  avgTtftMs: number | null;
}

export interface UseSpeculativeInputOptions {
  /** Master switch. Defaults to true. */
  enabled?: boolean;
  /** Pause after the last keystroke before speculating (default 180ms). */
  pauseMs?: number;
  /** Minimum draft size (default 18 chars or 4 words). */
  minChars?: number;
  minWords?: number;
  /** Drafts longer than this are not speculated (default 4000). */
  maxDraftChars?: number;
  endpoint?: string;
  /** Similarity needed for a hit (default 0.88). */
  similarityThreshold?: number;
  /** How long `consumeAsync` may wait for an in-flight prefetch (default 600ms). */
  maxInFlightWaitMs?: number;
  /** Current routing context (model, Think, Web Search, style, recent turns). */
  getContext?: () => SpeculationContextInput;
  /** Extra request headers (e.g. BYOK provider headers). */
  getHeaders?: () => Record<string, string>;
  fetchImpl?: typeof fetch;
  onStatusChange?: (status: SpeculationStatus, detail?: string) => void;
}

export interface UseSpeculativeInput {
  status: SpeculationStatus;
  /** Latest server summary for the current draft (null until the first response). */
  result: SpeculationResult | null;
  error: string | null;
  stats: SpeculationStats;
  /** Call on every keystroke with the composer's current text. */
  updateDraft: (text: string) => void;
  /** Synchronous lookup on Enter: the cached leading chunk when the prompt matches. */
  consume: (prompt: string) => SpeculationHit | null;
  /** Like `consume`, but waits briefly for an in-flight prefetch that matches. */
  consumeAsync: (prompt: string) => Promise<SpeculationHit | null>;
  /** Drop the pending timer and abort any in-flight request. */
  cancel: () => void;
  /** Cancel and forget the cached result (e.g. after the thread changes). */
  clear: () => void;
}

const MAX_HISTORY_MESSAGES = 6;
const MAX_HISTORY_CHARS = 4_000;
const DEFAULT_ENDPOINT = '/api/chat/speculate';
const RATE_LIMIT_COOLDOWN_MS = 10_000;
const RESULT_STATUSES: ReadonlySet<string> = new Set([
  'in-flight',
  'ready',
  'failed',
  'skipped',
  'in-flight-timeout',
]);

const EMPTY_STATS: SpeculationStats = {
  dispatched: 0,
  completed: 0,
  failed: 0,
  hits: 0,
  misses: 0,
  avgTtftMs: null,
};

/** The composer appends attached-file text after this marker; only the user's own words are compared. */
export function stripAttachedContext(prompt: string): string {
  const [ownText] = prompt.split(/\n\nAttached context \(/);
  return (ownText ?? prompt).trim();
}

/** True when the device or tab makes background speculation wasteful right now. */
export function isSpeculationEnvironmentQuiet(): boolean {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return true;
  if (typeof navigator === 'undefined') return false;
  if (navigator.onLine === false) return true;
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return connection?.saveData === true;
}

export interface SpeculativePrefixFilter {
  /** Returns the portion of `chunk` that is new text beyond the rendered speculative prefix. */
  (chunk: string): string;
  /** True once the provider's answer diverged from the speculative prefix. */
  readonly diverged: boolean;
}

/**
 * Build a delta filter that removes an already-rendered speculative prefix from
 * the real stream. If the model's answer diverges from the speculation, the
 * remainder of the current chunk is passed through from the divergence point so
 * no provider text is lost, and `diverged` flips so the host can replace the
 * speculative prefix with the authoritative stream if it prefers.
 */
export function createSpeculativePrefixFilter(prefix: string): SpeculativePrefixFilter {
  let remaining = prefix;
  let diverged = false;
  const filter = (chunk: string): string => {
    if (diverged || !remaining) return chunk;
    if (!chunk) return '';
    let index = 0;
    while (index < chunk.length && index < remaining.length && chunk[index] === remaining[index])
      index += 1;
    if (index === chunk.length) {
      remaining = remaining.slice(index);
      return '';
    }
    if (index === remaining.length) {
      remaining = '';
      return chunk.slice(index);
    }
    diverged = true;
    remaining = '';
    return chunk.slice(index);
  };
  Object.defineProperty(filter, 'diverged', { enumerable: true, get: () => diverged });
  return filter as SpeculativePrefixFilter;
}

/** Headers a host can attach to `/api/chat` so the server can reuse the prefetched context. */
export function speculationHeaders(hit: SpeculationHit | null): Record<string, string> {
  if (!hit) return {};
  return {
    'x-kavora-speculation-id': hit.speculationId,
    'x-kavora-speculation-similarity': hit.similarity.toFixed(3),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Defensive parse: only a well-formed summary with an id and a known status is accepted. */
export function parseSpeculationResponse(payload: unknown): SpeculationResult | null {
  if (!isRecord(payload)) return null;
  if (typeof payload.speculationId !== 'string' || payload.speculationId.length === 0) return null;
  if (typeof payload.status !== 'string' || !RESULT_STATUSES.has(payload.status)) return null;
  const firstChunk = typeof payload.firstChunk === 'string' ? payload.firstChunk : undefined;
  const route = isRecord(payload.route)
    ? (payload.route as SpeculationResult['route'])
    : ({} as SpeculationResult['route']);
  const prefetch = isRecord(payload.prefetch)
    ? (payload.prefetch as SpeculationResult['prefetch'])
    : { ragChunks: 0, knowledgeHits: 0, webSources: 0, prewarmed: [] };
  return {
    status: payload.status as SpeculationResult['status'],
    speculationId: payload.speculationId,
    semanticHash: typeof payload.semanticHash === 'string' ? payload.semanticHash : '',
    intent: typeof payload.intent === 'string' ? payload.intent : 'chat',
    modality: typeof payload.modality === 'string' ? payload.modality : 'text',
    complexity: typeof payload.complexity === 'string' ? payload.complexity : 'simple',
    tier: typeof payload.tier === 'string' ? payload.tier : 'balanced',
    route,
    prefetch,
    ...(firstChunk ? { firstChunk } : {}),
    ...(typeof payload.ttftMs === 'number' ? { ttftMs: payload.ttftMs } : {}),
    laneSwitches: Array.isArray(payload.laneSwitches)
      ? (payload.laneSwitches as SpeculationResult['laneSwitches'])
      : [],
    createdAt: typeof payload.createdAt === 'number' ? payload.createdAt : Date.now(),
    expiresAt: typeof payload.expiresAt === 'number' ? payload.expiresAt : Date.now(),
    ageMs: typeof payload.ageMs === 'number' ? payload.ageMs : 0,
    similarityThreshold:
      typeof payload.similarityThreshold === 'number'
        ? payload.similarityThreshold
        : SIMILARITY_THRESHOLD,
    ...(typeof payload.error === 'string' ? { error: payload.error } : {}),
  };
}

async function sendPrefetch(input: {
  fetchImpl: typeof fetch | undefined;
  endpoint: string;
  draft: string;
  context: SpeculationContextInput;
  headers: Record<string, string>;
  signal: AbortSignal;
  onRateLimited: (retryAfterSeconds: number | null) => void;
}): Promise<SpeculationResult | null> {
  const fetcher = input.fetchImpl;
  if (typeof fetcher !== 'function') return null;
  const context = normalizeSpeculationContext(input.context);
  const response = await fetcher(input.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...input.headers },
    body: JSON.stringify({
      action: 'prefetch',
      draft: input.draft,
      context: {
        modelId: context.modelId,
        extendedThinking: context.extendedThinking,
        webSearch: context.webSearch,
        deepResearch: context.deepResearch,
        ...(context.responseStyle ? { responseStyle: context.responseStyle } : {}),
        ...(context.threadId ? { threadId: context.threadId } : {}),
        history: context.history,
      },
    }),
    signal: input.signal,
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (response.status === 429) {
    const retryAfter = Number(response.headers.get('retry-after'));
    input.onRateLimited(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null);
  }
  if (!response.ok) throw new Error(`Speculative request failed (HTTP ${response.status}).`);
  const payload: unknown = await response.json();
  const parsed = parseSpeculationResponse(payload);
  if (!parsed) throw new Error('Speculative response was malformed.');
  return { ...parsed, draft: input.draft };
}

export function useSpeculativeInput(options: UseSpeculativeInputOptions = {}): UseSpeculativeInput {
  const enabledOption = options.enabled ?? true;
  const pauseMs = options.pauseMs ?? SPECULATIVE_INPUT_THRESHOLDS.pauseMs;
  const minChars = options.minChars ?? SPECULATIVE_INPUT_THRESHOLDS.minChars;
  const minWords = options.minWords ?? SPECULATIVE_INPUT_THRESHOLDS.minWords;
  const maxDraftChars = options.maxDraftChars ?? 4_000;
  const endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
  const similarityThreshold = options.similarityThreshold ?? SIMILARITY_THRESHOLD;
  const maxInFlightWaitMs = options.maxInFlightWaitMs ?? 600;
  const fetchOption = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);

  const [status, setStatusState] = useState<SpeculationStatus>('idle');
  const [result, setResult] = useState<SpeculationResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState<SpeculationStats>(EMPTY_STATS);

  const statusRef = useRef<SpeculationStatus>('idle');
  const resultRef = useRef<SpeculationResult | null>(null);
  const resultContextRef = useRef<NormalizedSpeculationContext | null>(null);
  const statsRef = useRef<SpeculationStats>({ ...EMPTY_STATS });
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef<{
    draft: string;
    context: NormalizedSpeculationContext;
    promise: Promise<SpeculationResult | null>;
  } | null>(null);
  const lastDispatchedRef = useRef<{
    draft: string;
    context: NormalizedSpeculationContext;
  } | null>(null);
  const cooldownUntilRef = useRef(0);
  const ttftTotalRef = useRef(0);
  const enabledRef = useRef(enabledOption);
  const optionsRef = useRef(options);

  useEffect(() => {
    optionsRef.current = options;
    enabledRef.current = options.enabled ?? true;
  });

  const setStatus = useCallback((next: SpeculationStatus, detail?: string) => {
    if (statusRef.current !== next) {
      statusRef.current = next;
      setStatusState(next);
    }
    optionsRef.current.onStatusChange?.(next, detail);
  }, []);

  const bumpStats = useCallback((update: (previous: SpeculationStats) => SpeculationStats) => {
    const next = update(statsRef.current);
    statsRef.current = next;
    setStats(next);
  }, []);

  /** Stop all pending work without touching React state (safe inside effects). */
  const teardown = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    abortRef.current?.abort();
    abortRef.current = null;
    inFlightRef.current = null;
  }, []);

  // Disabling the hook (or unmounting) cancels pending work; the reported status
  // is derived from `enabled` at render time, so no state write is needed here.
  useEffect(() => {
    if (!enabledOption) teardown();
  }, [enabledOption, teardown]);

  useEffect(() => teardown, [teardown]);

  const cancel = useCallback(() => {
    teardown();
    if (statusRef.current === 'scheduled' || statusRef.current === 'in-flight') setStatus('idle');
  }, [setStatus, teardown]);

  const dispatch = useCallback(
    async (draft: string): Promise<void> => {
      // A newer draft supersedes an older in-flight request: the server keys by
      // semantic hash, so the old result would only ever be a weaker match.
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const context = normalizeSpeculationContext(optionsRef.current.getContext?.() ?? {});
      lastDispatchedRef.current = { draft, context };
      bumpStats((previous) => ({ ...previous, dispatched: previous.dispatched + 1 }));
      setStatus('in-flight');
      setError(null);

      const promise: Promise<SpeculationResult | null> = sendPrefetch({
        fetchImpl: optionsRef.current.fetchImpl ?? fetchOption,
        endpoint,
        draft,
        context,
        headers: optionsRef.current.getHeaders?.() ?? {},
        signal: controller.signal,
        onRateLimited: (retryAfterSeconds) => {
          cooldownUntilRef.current =
            Date.now() + (retryAfterSeconds ?? RATE_LIMIT_COOLDOWN_MS / 1000) * 1000;
        },
      }).finally(() => {
        if (abortRef.current === controller) abortRef.current = null;
        if (inFlightRef.current?.promise === promise) inFlightRef.current = null;
      });
      inFlightRef.current = { draft, context, promise };

      try {
        const parsed = await promise;
        if (controller.signal.aborted) return;
        if (!parsed) {
          setStatus('idle');
          return;
        }
        resultRef.current = parsed;
        resultContextRef.current = context;
        setResult(parsed);
        if (parsed.status === 'ready' && parsed.firstChunk) {
          if (typeof parsed.ttftMs === 'number') ttftTotalRef.current += parsed.ttftMs;
          bumpStats((previous) => ({
            ...previous,
            completed: previous.completed + 1,
            avgTtftMs: Math.round(ttftTotalRef.current / (previous.completed + 1)),
          }));
          setStatus('ready');
        } else if (parsed.status === 'skipped') {
          setStatus('skipped', parsed.error ?? parsed.intent);
        } else if (parsed.status === 'in-flight-timeout' || parsed.status === 'in-flight') {
          // The server is still working on it; a later commit can pick the entry up.
          setStatus('in-flight', parsed.speculationId);
        } else {
          bumpStats((previous) => ({ ...previous, failed: previous.failed + 1 }));
          setError(parsed.error ?? 'Speculation failed.');
          setStatus('error', parsed.error);
        }
      } catch (caught) {
        if (controller.signal.aborted) return;
        const message = caught instanceof Error ? caught.message : 'Speculation failed.';
        bumpStats((previous) => ({ ...previous, failed: previous.failed + 1 }));
        setError(message);
        setStatus('error', message);
      }
    },
    [bumpStats, endpoint, fetchOption, setStatus],
  );

  const updateDraft = useCallback(
    (text: string) => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (
        !enabledRef.current ||
        typeof (optionsRef.current.fetchImpl ?? fetchOption) !== 'function'
      )
        return;
      const trimmed = text.trim();
      const keepFinished = statusRef.current === 'ready' || statusRef.current === 'consumed';
      if (!trimmed) {
        if (!keepFinished) setStatus('idle');
        return;
      }
      if (trimmed.length > maxDraftChars) {
        setStatus('skipped', 'draft too long');
        return;
      }
      if (!meetsSpeculativeThreshold(trimmed, { minChars, minWords })) {
        if (!keepFinished) setStatus('idle');
        return;
      }
      if (Date.now() < cooldownUntilRef.current) {
        setStatus('idle', 'rate-limit cooldown');
        return;
      }
      if (isSpeculationEnvironmentQuiet()) {
        setStatus('idle', 'environment quiet');
        return;
      }
      const lastDispatched = lastDispatchedRef.current;
      const context = normalizeSpeculationContext(optionsRef.current.getContext?.() ?? {});
      if (
        lastDispatched?.draft === trimmed &&
        speculationContextsMatch(lastDispatched.context, context)
      ) {
        return;
      }
      // Let the submitted turn handle short social replies instead of pre-generating them.
      if (analyzePrompt({ prompt: trimmed }).isTrivial) {
        setStatus('skipped', 'greeting');
        return;
      }

      setStatus('scheduled');
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        void dispatch(trimmed);
      }, pauseMs);
    },
    [dispatch, fetchOption, maxDraftChars, minChars, minWords, pauseMs, setStatus],
  );

  const buildHit = useCallback(
    (candidate: SpeculationResult, prompt: string): SpeculationHit | null => {
      if (candidate.status !== 'ready' || !candidate.firstChunk) return null;
      const generatedContext = resultContextRef.current;
      const currentContext = normalizeSpeculationContext(optionsRef.current.getContext?.() ?? {});
      if (
        !generatedContext ||
        !speculationContextsMatch(generatedContext, currentContext)
      ) {
        return null;
      }
      const similarity = semanticSimilarity(prompt, candidate.draft ?? '');
      if (similarity < similarityThreshold) return null;
      return {
        speculationId: candidate.speculationId,
        semanticHash: candidate.semanticHash,
        firstChunk: candidate.firstChunk,
        similarity,
        intent: candidate.intent,
        tier: candidate.tier,
        route: candidate.route,
        prefetch: candidate.prefetch,
        draft: candidate.draft ?? '',
        createdAt: candidate.createdAt,
        ageMs: Math.max(0, Date.now() - candidate.createdAt),
        ...(candidate.ttftMs !== undefined ? { ttftMs: candidate.ttftMs } : {}),
      };
    },
    [similarityThreshold],
  );

  const consume = useCallback(
    (prompt: string): SpeculationHit | null => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      const ownText = stripAttachedContext(prompt);
      const candidate = resultRef.current;
      const hit = candidate ? buildHit(candidate, ownText) : null;
      if (hit) {
        bumpStats((previous) => ({ ...previous, hits: previous.hits + 1 }));
        setStatus('consumed');
        return hit;
      }
      bumpStats((previous) => ({ ...previous, misses: previous.misses + 1 }));
      // The cached result no longer matches: drop it so a stale chunk is never shown.
      resultRef.current = null;
      resultContextRef.current = null;
      setResult(null);
      if (statusRef.current === 'ready') setStatus('idle', 'miss');
      return null;
    },
    [buildHit, bumpStats, setStatus],
  );

  const consumeAsync = useCallback(
    async (prompt: string): Promise<SpeculationHit | null> => {
      const ownText = stripAttachedContext(prompt);
      const immediate = resultRef.current ? buildHit(resultRef.current, ownText) : null;
      if (immediate) return consume(prompt);
      const inFlight = inFlightRef.current;
      const currentContext = normalizeSpeculationContext(optionsRef.current.getContext?.() ?? {});
      if (
        inFlight &&
        speculationContextsMatch(inFlight.context, currentContext) &&
        semanticSimilarity(ownText, inFlight.draft) >= similarityThreshold
      ) {
        await Promise.race([
          inFlight.promise.catch(() => null),
          new Promise((resolve) => setTimeout(resolve, maxInFlightWaitMs)),
        ]);
      }
      return consume(prompt);
    },
    [buildHit, consume, maxInFlightWaitMs, similarityThreshold],
  );

  const clear = useCallback(() => {
    cancel();
    resultRef.current = null;
    resultContextRef.current = null;
    lastDispatchedRef.current = null;
    setResult(null);
    setError(null);
    if (statusRef.current !== 'idle') setStatus('idle');
  }, [cancel, setStatus]);

  return useMemo(
    () => ({
      status: enabledOption ? status : 'disabled',
      result,
      error,
      stats,
      updateDraft,
      consume,
      consumeAsync,
      cancel,
      clear,
    }),
    [
      cancel,
      clear,
      consume,
      consumeAsync,
      enabledOption,
      error,
      result,
      stats,
      status,
      updateDraft,
    ],
  );
}

export default useSpeculativeInput;
