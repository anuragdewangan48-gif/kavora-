'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { SETTINGS_CACHE_KEY, parseStoredSettings } from '@/features/settings/settings-schema';
import { readStoredSession, sessionAuthorization } from '@/features/auth/supabase-session';
import type { SetStateAction } from 'react';
import { createWorkspaceApiSync, type WorkspaceSyncError } from './workspace-api-sync';
import { loadMemories, type MemoryItem } from '@/features/memory/memory-store';
import { createDemoReply, initialConversations, initialThreads } from '@/lib/mock-threads';
import { sanitizeSearchState } from '@/lib/web-search-client';
import { estimateMessagesTokens, estimateTokens } from '@/lib/token-estimator';
import {
  DEFAULT_AUTOMATIC_MODEL_ID,
  isModelSelectionAvailable,
  normalizeModelSelectionId,
} from '@/lib/models';
import {
  DEFAULT_SETTINGS,
  isBrowserRuntime,
  isDemoThread,
  parseWorkspace,
  purgeDemoThreadsFromStorage,
  STORAGE_KEY,
  stripDemoThreadsForBrowser,
} from '@/lib/workspace-storage';
import type { ChatMessage, ChatStreamEvent } from '@/lib/ai/types';
import {
  ATTACHMENT_BODY_HEADER,
  MAX_ATTACHMENTS,
  isStorageBackedAttachment,
  sanitizeAttachmentName,
  type ProcessedAttachment,
} from '@/features/attachments/contracts';
import {
  createSpeculativePrefixFilter,
  speculationHeaders,
  type SpeculationHit,
} from '@/hooks/useSpeculativeInput';
import {
  WEB_SEARCH_ERROR_MESSAGES,
  type SearchState,
  type WebSearchErrorCode,
  type WebSource,
} from '@/types/web-search';
import {
  sanitizeDeepResearchEvent,
  type ResearchState,
  type SteeringAction,
} from '@/types/deep-research';
import { steerResearchRun } from '@/lib/deep-research-client';
import type {
  Message,
  MessageAttachment,
  MessageToolActivity,
  StreamTelemetry,
  WorkspaceSettings,
  WorkspaceSnapshot,
} from '@/types/workspace';

/**
 * Which transport carries a generation:
 * - 'auto': use the live /api/chat SSE stream, falling back to local
 *   synthesis when fetch is unavailable, the browser is offline, or the
 *   code runs in a unit-test environment without a running server.
 * - 'sse': always attempt the live stream (still falls back on failure).
 * - 'local': always use the local streaming synthesizer.
 */
export type StreamTransport = 'auto' | 'sse' | 'local';

export interface WorkspaceError {
  code: string;
  message: string;
  status?: number;
  retryAfterSec?: number;
}

export interface UseWorkspaceOptions {
  transport?: StreamTransport;
  /** Enable database synchronization in unit tests (normally only enabled in the browser). */
  sync?: boolean;
  /** Isolated, text-only session: no history hydration or persistence. Fixed for this mount. */
  temporary?: boolean;
  /** Called when a chat request is explicitly rejected (e.g. 429 rate limit or 400 validation). */
  onError?: (error: WorkspaceError) => void;
}

interface StartGenerationArgs {
  threadId: string;
  prompt: string;
  extended: boolean;
  base: Message[];
  modelId: string;
  systemInstructions: string;
  /** Exact owner/repo selected in the read-only GitHub starter. */
  githubReview?: string;
  /** Answer from live web-search evidence. Search turns always use the server stream. */
  webSearch?: boolean;
  /** Answer from a Multi-Hop Deep Research run. Always uses the deep-research SSE stream. */
  deepResearch?: boolean;
  /** Server-processed files for this turn: text for the model, images for vision. */
  attachments?: ProcessedAttachment[];
  /**
   * Leading text pre-computed while the user was typing. It is rendered at once
   * and stripped from the live stream; if the model's answer diverges from it,
   * the speculative text is rolled back to the authoritative stream.
   */
  speculativeHit?: SpeculationHit;
}

/** The running job's speculative prefix, so Stop can settle it to the server's actual text. */
interface SpeculativeJob {
  messageId: string;
  /** Exactly what the server has sent so far (empty until the speculation is confirmed). */
  providerText: string;
}

type WorkspaceJob = { threadId: string; messageId: string };

/** A search request the server refused before streaming began. */
class SearchRequestFailed extends Error {
  constructor(readonly code: WebSearchErrorCode) {
    super(WEB_SEARCH_ERROR_MESSAGES[code]);
  }
}

/** A deep-research request the server refused before streaming began. */
class DeepResearchRequestFailed extends Error {
  constructor(readonly status: number) {
    super(
      status === 429
        ? 'Too many deep research runs. Please wait before starting another.'
        : status === 400
          ? 'Deep research needs a more specific question (at least a short sentence).'
          : `Deep research could not start (HTTP ${status}). Please try again.`,
    );
    this.name = 'DeepResearchRequestFailed';
  }
}

/** The fresh research state attached to an assistant message when a run starts. */
function initialResearchState(): ResearchState {
  return {
    status: 'planning',
    hopLabel: 'Planning the research',
    subQueries: [],
    domains: [],
    bannedDomains: [],
    hints: [],
    searchesUsed: 0,
    sourcesRead: 0,
    startedAt: new Date().toISOString(),
  };
}

/** The chat endpoint answered, but without a usable event stream. */
class ChatStreamUnavailable extends Error {
  constructor(
    readonly status: number,
    failure?: { code: string; message: string },
  ) {
    super(
      failure?.message ??
        (status > 0
          ? `The chat service is temporarily unavailable (HTTP ${status}). Please try again.`
          : 'The chat stream is unavailable. Please try again.'),
    );
    this.name = 'ChatStreamUnavailable';
    this.code = failure?.code ?? (status > 0 ? `HTTP_${status}` : 'network');
  }

  /** Typed reason for the failed turn; `network` when a bare fetch failed. */
  readonly code: string;
}

/**
 * Honest message for a turn the server could not finish in time. A think-longer
 * turn waits on a reasoning model by design, so the message names the option
 * that owns the delay instead of blaming the network.
 */
const THINK_TIMEOUT_MESSAGE =
  'The model took too long to think. Please try again, or turn off Think longer.';
const RESPONSE_TIMEOUT_MESSAGE = 'The model took too long to respond. Please try again.';

function modelTimeoutMessage(extendedThinking: boolean): string {
  return extendedThinking ? THINK_TIMEOUT_MESSAGE : RESPONSE_TIMEOUT_MESSAGE;
}

/** Statuses that mean a gateway or the platform stopped the turn, not the prompt. */
const SERVER_TIMEOUT_STATUSES: ReadonlySet<number> = new Set([408, 504]);
/** Longest server-authored sentence the client will render verbatim. */
const MAX_SERVER_ERROR_MESSAGE_CHARS = 280;

/**
 * Read the one-line reason a non-2xx chat response carries.
 *
 * A gateway timeout or a platform timeout page (`text/html`, empty body) has no
 * JSON to read, so the status alone decides the message. When the route does
 * answer with JSON, its typed `model_timeout` code wins over the raw text: the
 * client knows whether Think longer was on and can name it.
 */
async function readChatFailureMessage(
  response: Response,
  extendedThinking: boolean,
): Promise<{ code: string; message: string } | undefined> {
  if (SERVER_TIMEOUT_STATUSES.has(response.status)) {
    return { code: 'model_timeout', message: modelTimeoutMessage(extendedThinking) };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return undefined;
  }
  if (!body || typeof body !== 'object') return undefined;
  const error = (body as { error?: unknown }).error;
  const errorObject =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : undefined;
  const code = typeof errorObject?.code === 'string' ? errorObject.code.trim() : '';
  if (code === 'model_timeout') {
    return { code, message: modelTimeoutMessage(extendedThinking) };
  }
  const raw =
    typeof errorObject?.message === 'string'
      ? errorObject.message
      : typeof error === 'string'
        ? error
        : '';
  const message = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_SERVER_ERROR_MESSAGE_CHARS);
  if (!message) return undefined;
  return { code: code || `HTTP_${response.status}`, message };
}

/** One short pause before re-sending a request that never opened a stream. */
const STREAM_RETRY_DELAY_MS = 600;

function delayUnlessAborted(signal: AbortSignal, ms: number): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Retrying is pointless while the browser reports itself offline. */
function canRetryRequest(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

async function searchRequestFailureCode(response: Response): Promise<WebSearchErrorCode> {
  if (response.status === 429) return 'rate_limited';
  const body: unknown = await response.json().catch(() => null);
  const code =
    body &&
    typeof body === 'object' &&
    'error' in body &&
    body.error &&
    typeof body.error === 'object'
      ? (body.error as { code?: unknown }).code
      : undefined;
  if (code === 'RATE_LIMITED') return 'rate_limited';
  if (code === 'VALIDATION_ERROR') return 'invalid_query';
  // A fail-closed rate limiter answers 503 RATE_LIMIT_BACKEND_UNAVAILABLE. That
  // is an outage, not a bad query, so it must not be reported as one.
  if (code === 'RATE_LIMIT_BACKEND_UNAVAILABLE' || response.status === 503) return 'provider_error';
  return 'network_error';
}

const MAX_SYSTEM_INSTRUCTIONS_PAYLOAD = 32_000;
const CLIENT_STREAM_FIRST_BYTE_TIMEOUT_MS = 50_000;
const CLIENT_PDF_READ_TIMEOUT_MS = 240_000;
const PDF_READ_TIMEOUT_ERROR = {
  code: 'gemini_pdf_timeout',
  message: 'Gemini took too long to read the PDF.',
} as const;
const CLIENT_STREAM_IDLE_TIMEOUT_MS = 30_000;
/** Keep a connected tool's progress stream alive while an upstream call runs. */
const CLIENT_TOOL_ACTIVE_IDLE_TIMEOUT_MS = 60_000;
const CLIENT_EXTENDED_THINKING_IDLE_TIMEOUT_MS = 90_000;
/**
 * Deep Research is a multi-stage server run. The route emits a heartbeat every
 * 8 s, but a cold serverless start, a slow planning model, or a network blip can
 * still delay a frame. Give it a much wider idle window than a chat turn so a
 * working run is never killed by the client watchdog.
 */
const CLIENT_DEEP_RESEARCH_IDLE_TIMEOUT_MS = 90_000;
/** Honest, research-specific message when the client watchdog ends a run. */
const DEEP_RESEARCH_TIMEOUT_MESSAGE =
  'Deep research took too long to respond and was stopped before a brief was written. Please try again.';
/** Honest message when the stream closes before any terminal research event. */
const DEEP_RESEARCH_INTERRUPTED_MESSAGE =
  'The deep research run ended before a brief was written. Please try again.';

const seededState = (): WorkspaceSnapshot => ({
  version: 1,
  threads: initialThreads,
  conversations: initialConversations,
  activeId: '1',
  modelId: 'kavora',
  settings: { ...DEFAULT_SETTINGS },
});

const emptyState = (): WorkspaceSnapshot => ({
  version: 1,
  threads: [],
  conversations: {},
  activeId: null,
  modelId: DEFAULT_AUTOMATIC_MODEL_ID,
  settings: { ...DEFAULT_SETTINGS },
});

/** Browser sessions never seed demo threads; tests keep the seeded fixtures. */
const initialState = (): WorkspaceSnapshot =>
  isBrowserRuntime()
    ? { ...stripDemoThreadsForBrowser(emptyState()), activeId: null }
    : seededState();

function stripDemoThreads(snapshot: WorkspaceSnapshot): WorkspaceSnapshot {
  const threads = snapshot.threads.filter((thread) => !isDemoThread(thread));
  const conversations = Object.fromEntries(
    threads.map(({ id }) => [id, snapshot.conversations[id] ?? []]),
  );
  const activeId = threads.some(({ id }) => id === snapshot.activeId)
    ? snapshot.activeId
    : (threads[0]?.id ?? null);
  return { ...snapshot, threads, conversations, activeId };
}

function readPinnedMemories(): MemoryItem[] {
  try {
    return loadMemories().filter((item) => item.pinned && item.content.trim().length > 0);
  } catch {
    return [];
  }
}

export function buildSystemInstructionsWithMemory(baseInstructions: string): string {
  const sections: string[] = [];
  const trimmedBase = baseInstructions.trim();
  if (trimmedBase) sections.push(trimmedBase);
  const pinned = readPinnedMemories();
  if (pinned.length > 0) {
    const memoryEntries = pinned
      .map((item) => `[Pinned Memory · ${item.category}] ${item.title}\n${item.content.trim()}`)
      .join('\n\n');
    sections.push(`Pinned Knowledge Vault:\n${memoryEntries}`);
  }
  const combined = sections.join('\n\n');
  return combined.length > MAX_SYSTEM_INSTRUCTIONS_PAYLOAD
    ? combined.slice(0, MAX_SYSTEM_INSTRUCTIONS_PAYLOAD)
    : combined;
}

/** True when the runtime looks like a unit test (vitest/jest) environment. */
function isUnitTestEnvironment(): boolean {
  return !isBrowserRuntime();
}

/** Decide, synchronously, whether to attempt the live SSE transport. */
function shouldUseSse(transport: StreamTransport): boolean {
  if (transport === 'local') return false;
  if (typeof fetch !== 'function') return false;
  if (transport === 'sse') return true;
  if (isBrowserRuntime()) return true;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  if (isUnitTestEnvironment()) return false;
  return true;
}

/** How many file-bearing turns keep their processed payload available to Retry. */
const ATTACHMENT_REPLAY_TURNS = 8;
/** Rough ceiling on retained processed payloads (images dominate this). */
const ATTACHMENT_REPLAY_BYTES = 64 * 1024 * 1024;

/**
 * The snapshot that is safe to persist. Live turns carry in-memory thumbnails
 * (a vision-normalized JPEG can be several megabytes); writing those into
 * localStorage both threatens the ~5 MB quota and would freeze stale images
 * into every later reload. Display metadata is kept, the bytes are not.
 */
/**
 * Photo attachments are uploaded to private Storage and referenced by opaque
 * ids. A retry is only allowed to reuse those ids inside the server's 24-hour
 * window; beyond it the upload is gone and the user must attach it again.
 *
 * The browser cannot verify expiry itself (the timestamp is server-owned), so
 * any photo older than the documented window is dropped from the replay and the
 * turn is not silently retried as if the photo were still attached.
 */
export const ATTACHMENT_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
const ATTACHMENT_SENT_AT = new WeakMap<ProcessedAttachment, number>();

function stampAttachment(attachment: ProcessedAttachment): ProcessedAttachment {
  if (isStorageBackedAttachment(attachment)) ATTACHMENT_SENT_AT.set(attachment, Date.now());
  return attachment;
}

function retryableAttachmentPayloads(attachments: ProcessedAttachment[]): ProcessedAttachment[] {
  const now = Date.now();
  return attachments.filter((attachment) => {
    // Payload-bearing files replay from memory forever; Storage references are
    // only valid inside the server's 24-hour window (any kind, not just photos).
    if (!isStorageBackedAttachment(attachment)) return true;
    const sentAt = ATTACHMENT_SENT_AT.get(attachment);
    return sentAt !== undefined && now - sentAt < ATTACHMENT_RETRY_WINDOW_MS;
  });
}

function persistableSnapshot(snapshot: WorkspaceSnapshot): WorkspaceSnapshot {
  let stripped = false;
  const conversations: Record<string, Message[]> = {};
  for (const [threadId, messages] of Object.entries(snapshot.conversations)) {
    conversations[threadId] = messages.map((message) => {
      if (!message.attachments?.some((attachment) => attachment.previewUrl)) return message;
      stripped = true;
      return {
        ...message,
        attachments: message.attachments.map((attachment) => ({
          id: attachment.id,
          name: attachment.name,
          kind: attachment.kind,
          size: attachment.size,
          mimeType: attachment.mimeType,
          ...(attachment.storageBacked ? { storageBacked: true as const } : {}),
        })),
      };
    });
  }
  return stripped ? { ...snapshot, conversations } : snapshot;
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function updateMessageById(
  messages: Message[],
  messageId: string,
  patch: (message: Message) => Message,
): Message[] {
  const index = messages.findLastIndex((m) => m.id === messageId);
  if (index < 0) return messages;
  const next = messages.slice();
  next[index] = patch(messages[index]!);
  return next;
}

/** Keep this tab's live/finished reply; other messages still come from the storage snapshot. */
function mergeStorageMessages(
  current: WorkspaceSnapshot,
  incoming: WorkspaceSnapshot,
  pendingJob: WorkspaceJob | null,
): { snapshot: WorkspaceSnapshot; keptPendingJob: boolean } {
  const conversations = { ...incoming.conversations };
  const threads = [...incoming.threads];
  let keptPendingJob = false;
  for (const [threadId, messages] of Object.entries(conversations)) {
    const local = current.conversations[threadId];
    if (!local) continue;
    const byId = new Map(local.map((message) => [message.id, message]));
    conversations[threadId] = messages.map((message) => {
      const own = byId.get(message.id);
      return own?.role === 'assistant' &&
        (own.status === 'streaming' || (own.status === 'complete' && message.status === 'stopped'))
        ? own
        : message;
    });
  }
  if (pendingJob) {
    const local = current.conversations[pendingJob.threadId];
    const index = local?.findIndex((message) => message.id === pendingJob.messageId) ?? -1;
    const own = index >= 0 ? local?.[index] : undefined;
    if (local && own && (own.status === 'streaming' || own.status === 'complete')) {
      const merged = [...(conversations[pendingJob.threadId] ?? [])];
      const remote = incoming.conversations[pendingJob.threadId]?.find((m) => m.id === own.id);
      const at = merged.findIndex((message) => message.id === own.id);
      if (at >= 0) merged[at] = own;
      else merged.push(own);
      if (!remote || remote.status !== own.status || remote.content !== own.content) {
        keptPendingJob = true;
      }
      const user = local.slice(0, index).findLast((message) => message.role === 'user');
      if (user && !merged.some((message) => message.id === user.id)) {
        merged.splice(
          merged.findIndex((message) => message.id === own.id),
          0,
          user,
        );
        keptPendingJob = true;
      }
      conversations[pendingJob.threadId] = merged;
      if (!threads.some((thread) => thread.id === pendingJob.threadId)) {
        const thread = current.threads.find((thread) => thread.id === pendingJob.threadId);
        if (thread) threads.unshift(thread);
      }
    }
  }
  return { snapshot: { ...incoming, threads, conversations }, keptPendingJob };
}

async function readErrorDetails(response: Response): Promise<WorkspaceError> {
  const fallbackMessage =
    response.status === 429
      ? 'Rate limit reached. Please wait a moment before sending another message.'
      : response.status === 409 || response.status === 410
        ? 'An attached photo is no longer available. Attach it again to continue.'
        : response.status === 503
          ? 'Kavora is temporarily unavailable. Please try again in a moment.'
          : 'Your message could not be processed. Check the request and try again.';
  const rawRetryAfter = response.headers?.get?.('retry-after');
  const parsedRetrySec = rawRetryAfter ? Number(rawRetryAfter.trim()) : NaN;
  const retryAfterSec =
    Number.isFinite(parsedRetrySec) && parsedRetrySec > 0 ? Math.ceil(parsedRetrySec) : undefined;
  try {
    const body = (await response.json()) as {
      error?: string | { code?: unknown; message?: unknown };
    };
    const errorObj = typeof body?.error === 'object' && body.error !== null ? body.error : null;
    const code =
      typeof errorObj?.code === 'string'
        ? errorObj.code
        : response.status === 429
          ? 'RATE_LIMITED'
          : `HTTP_${response.status}`;
    const message =
      typeof errorObj?.message === 'string' && errorObj.message.trim()
        ? errorObj.message
        : typeof body?.error === 'string' && body.error.trim()
          ? body.error
          : fallbackMessage;
    return { code, message, status: response.status, retryAfterSec };
  } catch {
    return {
      code: response.status === 429 ? 'RATE_LIMITED' : `HTTP_${response.status}`,
      message: fallbackMessage,
      status: response.status,
      retryAfterSec,
    };
  }
}

/**
 * Validate a streamed `tool_start` frame. Every field is checked and bounded
 * before it reaches state: the frame is server-authored, but it crosses a
 * network boundary and must never be able to inject arbitrary text or grow the
 * turn without limit.
 */
function readToolStart(
  event: Extract<ChatStreamEvent, { type: 'tool_start' }>,
): MessageToolActivity | null {
  const name = typeof event.name === 'string' ? event.name.trim().slice(0, 96) : '';
  const provider = typeof event.provider === 'string' ? event.provider.trim().slice(0, 48) : '';
  const label = typeof event.label === 'string' ? event.label.trim().slice(0, 140) : '';
  if (!name || !provider) return null;
  return { name, provider, label: label || provider, state: 'running' };
}

type ToolResult = Pick<MessageToolActivity, 'name' | 'state' | 'durationMs' | 'reason'>;

function readToolResult(
  event: Extract<ChatStreamEvent, { type: 'tool_result' }>,
): ToolResult | null {
  const name = typeof event.name === 'string' ? event.name.trim().slice(0, 96) : '';
  if (!name) return null;
  const state: MessageToolActivity['state'] =
    event.state === 'failed' || event.state === 'skipped' || event.state === 'succeeded'
      ? event.state
      : 'succeeded';
  const durationMs =
    typeof event.durationMs === 'number' &&
    Number.isFinite(event.durationMs) &&
    event.durationMs >= 0
      ? Math.min(event.durationMs, 10 * 60_000)
      : undefined;
  const reason =
    state === 'failed' && typeof event.reason === 'string' ? event.reason.trim().slice(0, 200) : '';
  return {
    name,
    state,
    ...(reason ? { reason } : {}),
    ...(durationMs === undefined ? {} : { durationMs }),
  };
}

/** Apply a result to the running entry, or append one if its start was lost. */
function settleToolActivity(
  tools: MessageToolActivity[] | undefined,
  result: ToolResult,
): MessageToolActivity[] {
  const current = tools ?? [];
  const index = current.findLastIndex((tool) => tool.name === result.name);
  if (index < 0) {
    return [...current, { provider: 'plugin', label: 'Connected app', ...result }];
  }
  const next = current.slice();
  next[index] = { ...current[index]!, ...result };
  return next;
}

/**
 * Consume a `text/event-stream` body, dispatching each `data:` frame as a
 * parsed ChatStreamEvent. Consecutive delta frames arriving inside the same
 * read chunk are coalesced so high-throughput streams do not flood React state.
 */
async function readSseStream(
  response: Response,
  signal: AbortSignal,
  onEvent: (event: ChatStreamEvent) => void,
  onChunk?: () => void,
): Promise<void> {
  if (!response.body) throw new Error('The chat stream has no body.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const parseFrame = (frame: string): ChatStreamEvent | null => {
    const data: string[] = [];
    for (const line of frame.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      const separator = line.indexOf(':');
      const field = separator < 0 ? line : line.slice(0, separator);
      const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '');
      if (field === 'data') data.push(value);
    }
    if (data.length === 0) return null;
    try {
      return JSON.parse(data.join('\n')) as ChatStreamEvent;
    } catch {
      return null;
    }
  };

  const pump = (flush: boolean) => {
    buffer = buffer.replace(/\r\n/g, '\n');
    let pendingDelta = '';
    let pendingThought = '';
    const flushDelta = () => {
      if (!pendingDelta || signal.aborted) {
        pendingDelta = '';
        return;
      }
      onEvent({ type: 'delta', content: pendingDelta });
      pendingDelta = '';
    };
    const flushThought = () => {
      if (!pendingThought || signal.aborted) {
        pendingThought = '';
        return;
      }
      onEvent({ type: 'thought_delta', content: pendingThought });
      pendingThought = '';
    };

    const handleFrame = (frame: string) => {
      if (signal.aborted) return;
      const event = parseFrame(frame);
      if (!event) return;
      // `text_delta` is answer text exactly like `delta` (the post-<thought>
      // rename from the route): coalesce both into the same delta stream.
      if (event.type === 'delta' || event.type === 'text_delta') {
        pendingDelta += event.content;
      } else if (event.type === 'thought_delta') {
        pendingThought += event.content;
      } else {
        flushDelta();
        flushThought();
        onEvent(event);
      }
    };

    let separator = buffer.indexOf('\n\n');
    while (separator >= 0) {
      if (signal.aborted) return;
      const frame = buffer.slice(0, separator);
      buffer = buffer.slice(separator + 2);
      if (frame.trim()) handleFrame(frame);
      separator = buffer.indexOf('\n\n');
    }
    if (flush && !signal.aborted && buffer.trim()) {
      handleFrame(buffer);
      buffer = '';
    }
    flushDelta();
    flushThought();
  };

  const onAbort = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) throw signal.reason ?? new Error('The chat stream was aborted.');
      const { done, value } = await reader.read();
      if (signal.aborted) throw signal.reason ?? new Error('The chat stream was aborted.');
      if (done) break;
      onChunk?.();
      buffer += decoder.decode(value, { stream: true });
      pump(false);
      if (signal.aborted) throw signal.reason ?? new Error('The chat stream was aborted.');
    }
    buffer += decoder.decode();
    pump(true);
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

export function useWorkspace(options: UseWorkspaceOptions = {}) {
  const temporary = options.temporary === true;
  const transportOption = options.transport ?? 'auto';
  const transportRef = useRef<StreamTransport>(transportOption);

  const [state, setStateRaw] = useState<WorkspaceSnapshot>(() => temporary
    ? { ...initialState(), threads: [], conversations: {}, activeId: null }
    : initialState());
  const stateRef = useRef<WorkspaceSnapshot>(state);
  const navigationRef = useRef(0);
  const persistedNavigationRef = useRef(0);
  // Only this exact snapshot is an echo; a later local update must still be saved.
  const storageHydratedRef = useRef<WorkspaceSnapshot | null>(null);
  const setState = useCallback((update: SetStateAction<WorkspaceSnapshot>) => {
    const next = typeof update === 'function' ? update(stateRef.current) : update;
    if (next.activeId !== stateRef.current.activeId) navigationRef.current += 1;
    stateRef.current = next;
    setStateRaw(next);
  }, []);

  const [cleanMode, setCleanModeState] = useState(false);
  const [ready, setReady] = useState(false);
  // `ready` gates persistence after local hydration. History gets its own flag
  // so a slow database read cannot flash a false "No conversations yet" state.
  const [historyReady, setHistoryReady] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const [streaming, setStreaming] = useState(false);
  /**
   * The plugin tool running right now, if any. Plugin context is gathered before
   * the model is asked, and the SSE writer publishes those states immediately, so
   * this is what names the wait ("Checking GitHub…") before the assistant turn
   * carries any activity of its own.
   */
  const [pendingTool, setPendingTool] = useState<MessageToolActivity | null>(null);
  const [telemetry, setTelemetry] = useState<StreamTelemetry | null>(null);
  const [lastError, setLastError] = useState<WorkspaceError | null>(null);

  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // Lets Stop synchronously commit the last frame-buffered text before invalidating its generation.
  const flushStreamRef = useRef<(() => void) | null>(null);
  // The running job's speculative prefix, so Stop can drop it if the server never confirmed it.
  const speculativeJobRef = useRef<SpeculativeJob | null>(null);
  const job = useRef<WorkspaceJob | null>(null);
  // Keep the latest local turn until its terminal state has been persisted.
  const pendingJob = useRef<WorkspaceJob | null>(null);
  const clearPersistedJob = useCallback(() => {
    const pending = pendingJob.current;
    if (
      pending &&
      stateRef.current.conversations[pending.threadId]?.find((m) => m.id === pending.messageId)
        ?.status !== 'streaming'
    ) {
      pendingJob.current = null;
    }
  }, []);
  /**
   * Processed attachment payloads for the turns sent in this session, keyed by
   * the user message id. Storage only keeps display metadata (a thumbnail can
   * be megabytes), so Retry/Edit re-reads the model payload from here instead.
   */
  const attachmentPayloads = useRef(new Map<string, ProcessedAttachment[]>());
  const generationRef = useRef(0);
  const dirtyRef = useRef(false);
  const syncEnabled = !temporary && (options.sync ?? !isUnitTestEnvironment());
  const apiRef = useRef<ReturnType<typeof createWorkspaceApiSync> | null>(null);
  const syncedRef = useRef(false);
  const syncRunningRef = useRef(false);
  const syncAgainRef = useRef(false);
  const syncKeepaliveRef = useRef(false);
  const queueSync = useCallback((keepalive = false) => {
    if (!syncedRef.current || !apiRef.current || typeof fetch !== 'function') return;
    if (syncRunningRef.current) {
      syncAgainRef.current = true;
      syncKeepaliveRef.current ||= keepalive;
      return;
    }
    syncRunningRef.current = true;
    // Start the first request in this event turn (not a Promise.then microtask).
    // In-flight writes stay ordered; a pagehide during a write queues the latest
    // snapshot to run immediately afterward rather than sending a stale one.
    const run = async () => {
      let useKeepalive = keepalive;
      do {
        syncAgainRef.current = false;
        useKeepalive ||= syncKeepaliveRef.current;
        syncKeepaliveRef.current = false;
        for (let attempt = 1; attempt <= 4; attempt++) {
          useKeepalive ||= syncKeepaliveRef.current;
          syncKeepaliveRef.current = false;
          try {
            await apiRef.current?.sync(stateRef.current, { keepalive: useKeepalive });
            break;
          } catch (error) {
            const failure = error as Partial<WorkspaceSyncError>;
            const retryable = failure.transient === true;
            // Safe structured diagnostics only: never include error text, body,
            // prompt, answer, credentials, or tokens.
            console.warn('[Kavora persistence]', {
              endpoint: failure.endpoint ?? 'unknown',
              operation: failure.operation ?? 'unknown',
              threadVersion: failure.threadVersion ?? null,
              durationMs: failure.durationMs ?? null,
              status: failure.status ?? null,
              errorCode: failure.code ?? 'PERSISTENCE_ERROR',
              attempt,
              retryable,
            });
            const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
            if (!retryable || offline || attempt === 4) break;
            await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** (attempt - 1)));
            // Read stateRef again on retry: local UI and storage never wait for
            // these bounded background writes to settle.
          }
        }
        useKeepalive = false;
      } while (syncAgainRef.current);
      syncRunningRef.current = false;
    };
    void run();
  }, []);
  const onErrorRef = useRef(options.onError);

  useEffect(() => {
    transportRef.current = transportOption;
    onErrorRef.current = options.onError;
  });

  const activeProvider = null;
  const isLiveMode = telemetry?.mode === 'live';
  const modeLabel: 'LIVE AI' | 'Kavora AI' = isLiveMode ? 'LIVE AI' : 'Kavora AI';

  useEffect(() => {
    if (temporary) {
      let disposed = false;
      const discard = () => {
        generationRef.current += 1;
        if (timer.current) clearInterval(timer.current);
        abortRef.current?.abort();
        attachmentPayloads.current.clear();
        job.current = null;
        pendingJob.current = null;
        speculativeJobRef.current = null;
        flushStreamRef.current = null;
        setState({ ...initialState(), threads: [], conversations: {}, activeId: null });
        setStreaming(false);
        setPendingTool(null);
      };
      queueMicrotask(() => {
        if (!disposed) { setReady(true); setHistoryReady(true); }
      });
      window.addEventListener('pagehide', discard);
      return () => {
        disposed = true;
        window.removeEventListener('pagehide', discard);
        generationRef.current += 1;
        if (timer.current) clearInterval(timer.current);
        abortRef.current?.abort();
        attachmentPayloads.current.clear();
      };
    }
    let disposed = false;
    const initialNavigation = navigationRef.current;
    let chatResetVersion = 0;

    const hydrateFromStorage = (initial = false) => {
      if (disposed) return;
      try {
        const saved = localStorage.getItem(STORAGE_KEY);
        let next: WorkspaceSnapshot | null = null;
        if (saved) {
          const parsed = parseWorkspace(saved);
          if (parsed) {
            const base = parsed;
            if (isBrowserRuntime()) {
              // Purge old demo seeds on initial load only; a storage event must
              // never write back the snapshot another tab just wrote.
              const cleaned = initial ? purgeDemoThreadsFromStorage(localStorage) : null;
              next = stripDemoThreadsForBrowser(cleaned ?? base);
            } else {
              next = base;
            }
          } else {
            setStorageError(true);
          }
        } else if (isBrowserRuntime()) {
          next = stripDemoThreadsForBrowser(emptyState());
        }
        if (next) {
          let keptLocal = false;
          if (initial) {
            const threads = next.threads;
            let settings = next.settings;
            const modelId = normalizeModelSelectionId(next.modelId) ?? next.modelId;
            const modelThreads = threads.map((thread) => ({
              ...thread,
              modelId: normalizeModelSelectionId(thread.modelId) ?? thread.modelId,
            }));
            try {
              if (localStorage.getItem('kavora.migrations.think-default-off-v1') === null) {
                settings = { ...settings, defaultExtendedThinking: false };
                localStorage.setItem('kavora.migrations.think-default-off-v1', '1');
              }
            } catch {
              // Ignore storage access errors during one-time migration.
            }
            next = {
              ...next,
              activeId:
                navigationRef.current === initialNavigation ? null : stateRef.current.activeId,
              threads: modelThreads,
              settings,
              modelId,
            };
          } else if (saved) {
            const merged = mergeStorageMessages(stateRef.current, next, pendingJob.current);
            next = merged.snapshot;
            keptLocal = merged.keptPendingJob;
          }
          // Storage refreshes must not restore another tab's selection, or drop a
          // newly created thread before this tab has had a chance to persist it.
          if (!initial || navigationRef.current !== initialNavigation) {
            const current = stateRef.current;
            const id = current.activeId;
            const pendingThread =
              id && navigationRef.current !== persistedNavigationRef.current
                ? current.threads.find((thread) => thread.id === id)
                : undefined;
            if (pendingThread && !next.threads.some((thread) => thread.id === id)) {
              next = {
                ...next,
                threads: [pendingThread, ...next.threads],
                conversations: {
                  ...next.conversations,
                  [pendingThread.id]: current.conversations[pendingThread.id] ?? [],
                },
              };
              keptLocal = true;
            }
            if (
              !initial &&
              navigationRef.current !== persistedNavigationRef.current &&
              next.activeId !== id
            ) {
              keptLocal = true;
            }
            next = { ...next, activeId: id };
          }
          if (!initial && !keptLocal) storageHydratedRef.current = next;
          setState(next);
        }
      } catch {
        setStorageError(true);
      }
    };

    const hydrateRemote = () => {
      const startedAtReset = chatResetVersion;
      let readSnapshot = stateRef.current;
      return apiRef
        .current!.hydrate(() => (readSnapshot = stateRef.current))
        .then((merged) => {
          if (disposed || startedAtReset !== chatResetVersion) return;
          const current = stateRef.current;
          if (current !== readSnapshot) {
            // Preserve changes made after the remote merge read local state.
            const threads = new Map(merged.threads.map((thread) => [thread.id, thread]));
            const before = new Map(readSnapshot.threads.map((thread) => [thread.id, thread]));
            for (const thread of current.threads) {
              if (before.get(thread.id) !== thread) threads.set(thread.id, thread);
            }
            for (const id of before.keys()) {
              if (!current.threads.some((thread) => thread.id === id)) threads.delete(id);
            }
            const conversations = { ...merged.conversations };
            for (const id of new Set([
              ...Object.keys(readSnapshot.conversations),
              ...Object.keys(current.conversations),
            ])) {
              if (readSnapshot.conversations[id] !== current.conversations[id]) {
                if (id in current.conversations) conversations[id] = current.conversations[id]!;
                else delete conversations[id];
              }
            }
            merged = { ...merged, ...current, threads: [...threads.values()], conversations };
          }
          if (merged !== current) setState({ ...merged, activeId: current.activeId });
          syncedRef.current = true;
          queueSync();
        });
    };

    // Hydrate after mount so server and first client render remain identical.
    queueMicrotask(() => {
      if (disposed) return;
      hydrateFromStorage(true);
      setReady(true);
      if (syncEnabled && typeof fetch === 'function') {
        apiRef.current = createWorkspaceApiSync();
        void hydrateRemote()
          .catch(() => {
            // A 429/503 or network error never blocks the locally hydrated UI.
            // Retry hydration on the next online event, rather than treating an
            // unknown server state as empty and writing local rows over it.
          })
          .finally(() => {
            if (!disposed) setHistoryReady(true);
          });
      } else {
        setHistoryReady(true);
      }
    });

    const onChatsDeleted = () => {
      chatResetVersion += 1;
      generationRef.current += 1;
      job.current = null;
      pendingJob.current = null;
      speculativeJobRef.current = null;
      flushStreamRef.current = null;
      if (timer.current) clearInterval(timer.current);
      timer.current = null;
      abortRef.current?.abort();
      attachmentPayloads.current.clear();
      syncAgainRef.current = false;
      syncKeepaliveRef.current = false;
      const empty = { ...stateRef.current, activeId: null, threads: [], conversations: {} };
      setState(empty);
      storageHydratedRef.current = empty;
      persistedNavigationRef.current = navigationRef.current;
      dirtyRef.current = false;
      // Reconcile remote IDs recorded by an already-running save after deletion.
      if (syncRunningRef.current) queueSync();
      setStreaming(false);
      setPendingTool(null);
      setLastError(null);
    };

    const onStorage = (event: StorageEvent) => {
      if (job.current) return;
      if (event.key === STORAGE_KEY || event.key === null) {
        hydrateFromStorage();
      }
    };

    const onOnline = () => {
      if (!syncedRef.current && apiRef.current) {
        void hydrateRemote().catch(() => {});
      } else queueSync();
    };
    window.addEventListener('kavora:chats-deleted', onChatsDeleted);
    window.addEventListener('online', onOnline);
    window.addEventListener('storage', onStorage);
    return () => {
      disposed = true;
      window.removeEventListener('kavora:chats-deleted', onChatsDeleted);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('storage', onStorage);
      generationRef.current += 1;
      if (timer.current) clearInterval(timer.current);
      abortRef.current?.abort();
    };
  }, [setState, syncEnabled, queueSync, temporary]);

  // Register pagehide/visibilitychange persistence listeners once on ready.
  useEffect(() => {
    if (!ready || temporary) return;
    const persistNow = () => {
      if (storageHydratedRef.current !== stateRef.current) {
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(persistableSnapshot(stateRef.current)));
          persistedNavigationRef.current = navigationRef.current;
          dirtyRef.current = false;
          clearPersistedJob();
        } catch {
          setStorageError(true);
        }
      }
      // Flush even when the local cache was already saved: its remote write may
      // still be queued or in flight. Persistence failures must not block sync.
      queueSync(true);
    };
    const onHidden = () => {
      if (document.visibilityState === 'hidden') persistNow();
    };
    window.addEventListener('pagehide', persistNow);
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      window.removeEventListener('pagehide', persistNow);
      document.removeEventListener('visibilitychange', onHidden);
      // Only database-backed sessions need an unmount flush; keep the legacy
      // test-only/local transport's persistence lifecycle unchanged.
      if (syncEnabled) persistNow();
    };
  }, [ready, queueSync, syncEnabled, clearPersistedJob, temporary]);

  useEffect(() => {
    if (!ready || temporary) return;
    // Keep the identity until a real state change, so pagehide cannot echo it either.
    if (storageHydratedRef.current === state) return;
    storageHydratedRef.current = null;
    dirtyRef.current = true;
    const save = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(persistableSnapshot(stateRef.current)));
        persistedNavigationRef.current = navigationRef.current;
        dirtyRef.current = false;
        clearPersistedJob();
        queueSync();
      } catch {
        setStorageError(true);
      }
    }, 250);
    return () => clearTimeout(save);
  }, [state, ready, queueSync, clearPersistedJob, temporary]);

  const clearJob = useCallback(() => {
    job.current = null;
    setStreaming(false);
  }, []);

  const patchMessage = useCallback(
    (threadId: string, messageId: string, patch: (message: Message) => Message) => {
      setState((s) => {
        const existing = s.conversations[threadId];
        if (!existing) return s;
        const nextMessages = updateMessageById(existing, messageId, patch);
        if (nextMessages === existing) return s;
        return {
          ...s,
          conversations: {
            ...s.conversations,
            [threadId]: nextMessages,
          },
        };
      });
    },
    [setState],
  );

  const stop = useCallback(() => {
    // Commit already-received text before abort/generation invalidation; this is synchronous
    // and ensures a Stop click never drops the tail waiting for the next animation frame.
    flushStreamRef.current?.();
    flushStreamRef.current = null;
    setPendingTool(null);
    generationRef.current += 1;
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
    const activeAbort = abortRef.current;
    abortRef.current = null;
    activeAbort?.abort();
    const current = job.current;
    // A speculative job settles to exactly what the server sent: an unconfirmed
    // prefix is not a real answer and is dropped on Stop.
    const speculativeJob = speculativeJobRef.current;
    const settledSpeculativeText =
      current && speculativeJob && speculativeJob.messageId === current.messageId
        ? speculativeJob.providerText
        : null;
    speculativeJobRef.current = null;
    if (current) {
      setState((s) => {
        const existing = s.conversations[current.threadId];
        if (!existing) return s;
        const nextMessages = updateMessageById(existing, current.messageId, (m) => {
          // A search cut short by the user is an interruption, not an endless status line.
          const searchPending =
            m.search?.status === 'searching' || m.search?.status === 'synthesizing';
          const researchPending =
            m.research?.status === 'planning' ||
            m.research?.status === 'running' ||
            m.research?.status === 'verifying' ||
            m.research?.status === 'synthesizing';
          return {
            ...m,
            status: 'stopped' as const,
            ...(m.pdfReading ? { pdfReading: false } : {}),
            ...(settledSpeculativeText !== null ? { content: settledSpeculativeText } : {}),
            ...(searchPending && m.search
              ? {
                  search: {
                    status: 'error' as const,
                    ...(m.search.sources ? { sources: m.search.sources } : {}),
                    error: {
                      code: 'interrupted' as const,
                      message: WEB_SEARCH_ERROR_MESSAGES.interrupted,
                    },
                  },
                }
              : {}),
            ...(researchPending && m.research
              ? {
                  research: {
                    ...m.research,
                    status: 'error' as const,
                    error: {
                      code: 'interrupted',
                      message:
                        'The deep research run was interrupted. Regenerate to start a fresh run.',
                    },
                  },
                }
              : {}),
          };
        });
        if (nextMessages === existing) return s;
        return {
          ...s,
          conversations: {
            ...s.conversations,
            [current.threadId]: nextMessages,
          },
        };
      });
    }
    job.current = null;
    setStreaming(false);
  }, [setState]);

  /**
   * Mid-flight steering for a running Deep Research run. The action is queued
   * on the run (owner-scoped) and drained by the engine at hop boundaries; the
   * local panel state is patched optimistically so ban/hint/skip feel instant.
   */
  const steerResearch = useCallback(
    async (runId: string, action: SteeringAction): Promise<boolean> => {
      const result = await steerResearchRun(runId, action);
      if (!result.ok) {
        setLastError({ code: 'steering_failed', message: result.message });
        return false;
      }
      setState((s) => {
        const threadId = s.activeId;
        if (!threadId) return s;
        const conversation = s.conversations[threadId];
        if (!conversation) return s;
        let targetIndex = -1;
        for (let index = conversation.length - 1; index >= 0; index -= 1) {
          const message = conversation[index]!;
          if (
            message.role === 'assistant' &&
            message.research &&
            ['planning', 'running', 'verifying', 'synthesizing'].includes(message.research.status)
          ) {
            targetIndex = index;
            break;
          }
        }
        if (targetIndex < 0) return s;
        const next = conversation.slice();
        const message = next[targetIndex]!;
        const research = message.research!;
        let patched: ResearchState = research;
        if (action.action === 'banDomain') {
          const domain = action.domain.toLowerCase().replace(/^www\./, '');
          patched = {
            ...research,
            bannedDomains: [...new Set([...(research.bannedDomains ?? []), domain])].slice(0, 20),
            domains: (research.domains ?? []).map((entry) =>
              entry.domain === domain || entry.domain.endsWith(`.${domain}`)
                ? { ...entry, status: 'banned' as const }
                : entry,
            ),
          };
        } else if (action.action === 'addHint') {
          patched = {
            ...research,
            hints: [...(research.hints ?? []), action.hint.slice(0, 280)].slice(0, 10),
          };
        } else if (action.action === 'skipBranch') {
          patched = {
            ...research,
            subQueries: (research.subQueries ?? []).map((branch) =>
              branch.id === action.subQueryId ? { ...branch, skipped: true } : branch,
            ),
          };
        }
        next[targetIndex] = { ...message, research: patched };
        return {
          ...s,
          conversations: {
            ...s.conversations,
            [threadId]: next,
          },
        };
      });
      return true;
    },
    [setState],
  );

  /** Local streaming synthesis — the offline / test / no-fetch fallback. */
  const runLocalStream = useCallback(
    (threadId: string, prompt: string, extended: boolean, base: Message[]) => {
      const gen = ++generationRef.current;
      const startedAt = Date.now();
      const reply: Message = { ...createDemoReply(prompt, extended), id: crypto.randomUUID() };
      const tokens = reply.content.match(/\S+\s*/g) ?? [];
      let position = 0;
      let streamedText = '';
      job.current = { threadId, messageId: reply.id };
      pendingJob.current = job.current;
      setStreaming(true);
      setState((s) => ({
        ...s,
        conversations: {
          ...s.conversations,
          [threadId]: [...base, { ...reply, content: '' }],
        },
      }));
      timer.current = setInterval(() => {
        if (generationRef.current !== gen) {
          if (timer.current) clearInterval(timer.current);
          timer.current = null;
          return;
        }
        position += 1;
        streamedText += tokens[position - 1] ?? '';
        const complete = position >= tokens.length;
        const contentSnapshot = streamedText;
        setState((s) => {
          const existing = s.conversations[threadId];
          if (!existing) return s;
          const nextMessages = updateMessageById(existing, reply.id, () => ({
            ...reply,
            content: contentSnapshot,
            status: complete ? ('complete' as const) : ('streaming' as const),
          }));
          if (nextMessages === existing) return s;
          return {
            ...s,
            conversations: {
              ...s.conversations,
              [threadId]: nextMessages,
            },
          };
        });
        if (complete) {
          if (timer.current) clearInterval(timer.current);
          timer.current = null;
          if (generationRef.current === gen) {
            job.current = null;
            setStreaming(false);
            setTelemetry({
              promptTokens: estimateMessagesTokens(base),
              completionTokens: estimateTokens(reply.content),
              totalTokens: estimateMessagesTokens(base) + estimateTokens(reply.content),
              latencyMs: Math.max(0, Date.now() - startedAt),
              mode: 'synthesizer',
            });
          }
        }
      }, 24);
    },
    [setState],
  );

  // The silent auto-retry re-enters `runSseStream` after a failed attempt fully
  // unwinds; a ref keeps the self-reference stable across renders.
  const runSseStreamRef = useRef<
    ((args: StartGenerationArgs, isSilentRetry?: boolean) => Promise<void>) | null
  >(null);

  /** Live POST /api/chat SSE streaming with a clean local fallback. */
  const runSseStream = useCallback(
    async (generationArgs: StartGenerationArgs, isSilentRetry = false) => {
      const {
        threadId,
        prompt,
        extended,
        base,
        modelId,
        systemInstructions,
        webSearch = false,
        deepResearch = false,
        attachments = [],
        speculativeHit,
      } = generationArgs;
      const gen = ++generationRef.current;
      const controller = new AbortController();
      abortRef.current = controller;
      const startedAt = Date.now();
      const replyId = crypto.randomUUID();
      const hasPdfAttachment = attachments.some((attachment) => attachment.kind === 'pdf');
      job.current = { threadId, messageId: replyId };
      pendingJob.current = job.current;
      // Speculative pre-execution: the leading chunk computed while the user was
      // typing is shown immediately; the live stream then has that prefix (and
      // only that prefix) removed. If the model's answer differs, the speculative
      // text is rolled back to the authoritative stream on the first divergence.
      const speculativePrefix = speculativeHit?.firstChunk ?? '';
      const prefixFilter = speculativePrefix
        ? createSpeculativePrefixFilter(speculativePrefix)
        : null;
      speculativeJobRef.current = prefixFilter ? { messageId: replyId, providerText: '' } : null;
      setStreaming(true);
      setPendingTool(null);
      setLastError(null);
      setState((s) => ({
        ...s,
        conversations: {
          ...s.conversations,
          [threadId]: [
            ...base,
            {
              id: replyId,
              role: 'assistant' as const,
              content: speculativePrefix,
              status: 'streaming' as const,
              ...(hasPdfAttachment ? { pdfReading: true } : {}),
              ...(webSearch ? { search: { status: 'searching' as const } } : {}),
              ...(deepResearch ? { research: initialResearchState() } : {}),
            },
          ],
        },
      }));

      // In a unit run there is no toast surface, so an explicit error turn
      // would only look like a stuck placeholder; the hook-level error alone is
      // asserted instead. Any host that passed `onError` gets the real turn.
      const hasRealErrorSurface = Boolean(onErrorRef.current);
      // Surfaced (and shown inside the turn) when the stream closes with no
      // visible text: an empty answer must never look like a finished one.
      const emptyResponseError: WorkspaceError = {
        code: 'empty_response',
        message: 'The model returned an empty response. Please try again, or rephrase the request.',
      };
      let receivedText = false;
      let hasFirstFrame = false;
      let errored = false;
      let timedOut = false;
      // The error card's "Try again" runs once silently before any error is
      // shown: a normal chat turn that fails with nothing visible is re-run
      // once, and only a second failure surfaces the retryable error card.
      let pendingSilentRetry = false;
      const canSilentRetry = () =>
        !isSilentRetry &&
        !webSearch &&
        !deepResearch &&
        !hasPdfAttachment &&
        !receivedText &&
        (isBrowserRuntime() || hasRealErrorSurface) &&
        canRetryRequest() &&
        generationRef.current === gen;
      let accumulatedText = speculativePrefix;
      // Everything the server sent, kept verbatim so a diverging answer can replace the speculative prefix exactly.
      let providerText = '';
      let pendingDelta = '';
      let pendingThought = '';
      // Optional public progress summary, separate from the answer.
      let thoughtStartedAt: number | null = null;
      let thoughtSealed = false;
      let rafId: number | null = null;
      let firstByteTimer: ReturnType<typeof setTimeout> | null = null;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      // Track live tool calls independently: one settled tool must not shorten
      // the watchdog while another call in the same parallel batch is running.
      const activeToolNames = new Set<string>();
      // Collected through the event callback; read back after the stream ends.
      const metas: StreamTelemetry[] = [];
      // Deep Research: citation-ordered sources accumulated from source_read events.
      const deepSources = new Map<number, WebSource>();
      const researchSources = () =>
        [...deepSources.entries()].sort((a, b) => a[0] - b[0]).map(([, source]) => source);
      const mergeResearch = (fn: (current: ResearchState) => ResearchState) =>
        patchMessage(threadId, replyId, (m) => ({
          ...m,
          research: fn({ ...initialResearchState(), ...(m.research ?? {}) }),
        }));
      /**
       * Drop the named pre-first-token wait once the turn produces anything of
       * its own (answer text, a thought block, reasoning steps, a running tool).
       * The patch returns the same object when there is nothing to clear, so a
       * settled turn costs no re-render.
       */
      const clearStatusLine = () =>
        patchMessage(threadId, replyId, (m) => {
          if (!m.statusLine) return m;
          const cleared: Message = { ...m };
          delete cleared.statusLine;
          return cleared;
        });

      const canBatchRaf = !isUnitTestEnvironment() && typeof requestAnimationFrame === 'function';

      const clearFirstByteWatchdog = () => {
        if (firstByteTimer !== null) {
          clearTimeout(firstByteTimer);
          firstByteTimer = null;
        }
      };

      const clearIdleWatchdog = () => {
        if (idleTimer !== null) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };

      const clearWatchdogs = () => {
        clearFirstByteWatchdog();
        clearIdleWatchdog();
      };

      const clearPdfReading = () => {
        if (!hasPdfAttachment) return;
        patchMessage(threadId, replyId, (message) =>
          message.pdfReading ? { ...message, pdfReading: false } : message,
        );
      };

      const abortForTimeout = (reason: string) => {
        if (controller.signal.aborted || errored) return;
        timedOut = true;
        controller.abort(new DOMException(reason, 'TimeoutError'));
      };

      const deepResearchActive = deepResearch;
      const startFirstByteWatchdog = () => {
        if (webSearch || deepResearchActive || hasFirstFrame) return;
        clearFirstByteWatchdog();
        firstByteTimer = setTimeout(
          () => {
            abortForTimeout(
              hasPdfAttachment
                ? PDF_READ_TIMEOUT_ERROR.message
                : 'Stream timed out waiting for the first event.',
            );
          },
          hasPdfAttachment ? CLIENT_PDF_READ_TIMEOUT_MS : CLIENT_STREAM_FIRST_BYTE_TIMEOUT_MS,
        );
      };

      const resetIdleWatchdog = () => {
        clearIdleWatchdog();
        idleTimer = setTimeout(
          () => {
            abortForTimeout('Stream timed out waiting for data.');
          },
          activeToolNames.size > 0
            ? CLIENT_TOOL_ACTIVE_IDLE_TIMEOUT_MS
            : deepResearchActive
              ? CLIENT_DEEP_RESEARCH_IDLE_TIMEOUT_MS
              : extended
                ? CLIENT_EXTENDED_THINKING_IDLE_TIMEOUT_MS
                : CLIENT_STREAM_IDLE_TIMEOUT_MS,
        );
      };

      const markFirstFrame = () => {
        if (hasFirstFrame) return;
        hasFirstFrame = true;
        clearFirstByteWatchdog();
        resetIdleWatchdog();
      };

      const flushPendingDelta = () => {
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        if (
          !pendingDelta ||
          generationRef.current !== gen ||
          controller.signal.aborted ||
          errored
        ) {
          pendingDelta = '';
          return;
        }
        const chunk = pendingDelta;
        pendingDelta = '';
        patchMessage(threadId, replyId, (m) => ({ ...m, content: m.content + chunk }));
      };

      const flushPendingThought = () => {
        if (!pendingThought || generationRef.current !== gen || controller.signal.aborted) {
          pendingThought = '';
          return;
        }
        const chunk = pendingThought;
        pendingThought = '';
        patchMessage(threadId, replyId, (m) => ({
          ...m,
          thought: (m.thought ?? '') + chunk,
          showThoughtSummary: true,
        }));
      };

      /** Seal the <thought> block with its measured duration (idempotent). */
      const sealThought = () => {
        flushPendingThought();
        if (thoughtSealed || thoughtStartedAt === null) return;
        thoughtSealed = true;
        const elapsed = Math.max(0, Date.now() - thoughtStartedAt);
        patchMessage(threadId, replyId, (m) =>
          m.thoughtMs !== undefined ? m : { ...m, thoughtMs: elapsed },
        );
      };

      flushStreamRef.current = () => {
        flushPendingDelta();
        flushPendingThought();
      };

      const scheduleDelta = (chunk: string) => {
        if (!chunk || errored || controller.signal.aborted) return;
        pendingDelta += chunk;
        if (!canBatchRaf) {
          flushPendingDelta();
          return;
        }
        if (rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null;
            flushPendingDelta();
          });
        }
      };

      /** Append received public summary text directly, without a reveal queue. */
      const scheduleThought = (chunk: string) => {
        if (!chunk || errored || controller.signal.aborted) return;
        if (thoughtStartedAt === null) thoughtStartedAt = Date.now();
        pendingThought += chunk;
        flushPendingThought();
      };

      const history: ChatMessage[] = [
        ...(systemInstructions.trim()
          ? [{ role: 'system' as const, content: systemInstructions.trim() }]
          : []),
        ...base
          .filter((message) => message.content.trim())
          .map((message) => ({ role: message.role, content: message.content })),
      ];

      /**
       * A stream that closes without a single visible character has NOT
       * produced an answer. Reporting it as `complete` showed the user a
       * finished-looking turn with no text, so an empty (or whitespace-only)
       * response is now an explicit, retryable error instead.
       */
      const finishEmpty = () => {
        if (canSilentRetry()) {
          // The error card's "Try again" runs once silently before the card is
          // shown; only a second empty answer surfaces it.
          pendingSilentRetry = true;
          clearJob();
          return;
        }
        if (isBrowserRuntime() || hasRealErrorSurface) {
          // Keep the turn, but as an explicit error: the user keeps the
          // surrounding conversation and gets a message they can act on.
          patchMessage(threadId, replyId, (m) => ({
            ...m,
            content: '',
            status: 'error',
            error: emptyResponseError,
            ...(hasPdfAttachment ? { pdfReading: false } : {}),
            ...(webSearch
              ? {
                  search: {
                    status: 'error' as const,
                    ...(m.search?.sources ? { sources: m.search.sources } : {}),
                    error: { code: 'empty_response', message: emptyResponseError.message },
                  },
                }
              : {}),
          }));
        } else {
          // Test/SSR runtime: no toast surface, so drop the placeholder turn
          // rather than leaving an empty message that looks finished.
          setState((s) => ({
            ...s,
            conversations: {
              ...s.conversations,
              [threadId]: (s.conversations[threadId] ?? []).filter((m) => m.id !== replyId),
            },
          }));
        }
        clearJob();
        setLastError(emptyResponseError);
        onErrorRef.current?.(emptyResponseError);
      };

      /**
       * True when the turn already carries a first-class failure. A web-search
       * or research turn that failed reports through `search.status` /
       * `research.status` and deliberately streams no answer text, so the
       * empty-answer rule must not overwrite that honest error.
       */
      const alreadyFailed = () => {
        const message = (stateRef.current.conversations[threadId] ?? []).find(
          (candidate) => candidate.id === replyId,
        );
        return Boolean(
          message?.error ||
          message?.search?.status === 'error' ||
          message?.research?.status === 'error',
        );
      };

      const finish = () => {
        flushPendingDelta();
        sealThought();
        if (generationRef.current !== gen || errored) return;
        const visibleText = prefixFilter ? providerText : accumulatedText;
        if (deepResearch) {
          // A research stream must end in a terminal `complete`/`error` event
          // from the server. If it closes without one (platform kill, dropped
          // connection), the panel must not stay frozen on a planning/running
          // state forever.
          const current = (stateRef.current.conversations[threadId] ?? []).find(
            (candidate) => candidate.id === replyId,
          );
          const research = current?.research;
          if (
            research &&
            (research.status === 'planning' ||
              research.status === 'running' ||
              research.status === 'verifying' ||
              research.status === 'synthesizing')
          ) {
            const interrupted = {
              code: 'interrupted',
              message: DEEP_RESEARCH_INTERRUPTED_MESSAGE,
            };
            patchMessage(threadId, replyId, (m) => ({
              ...m,
              status: 'error',
              error: interrupted,
              research: {
                ...initialResearchState(),
                ...(m.research ?? {}),
                status: 'error' as const,
                error: interrupted,
                sources: researchSources(),
                completedAt: new Date().toISOString(),
              },
            }));
            clearJob();
            return;
          }
        }
        if (!visibleText.trim() && !alreadyFailed()) {
          finishEmpty();
          return;
        }
        if (!visibleText.trim()) {
          // Nothing was generated, but the turn already explains why.
          clearJob();
          return;
        }
        patchMessage(threadId, replyId, (m) => ({
          ...m,
          status: 'complete',
          // With a speculative prefix shown, the final answer is exactly what the
          // server sent (which may be shorter than the speculation, or differ from it).
          ...(prefixFilter ? { content: providerText } : {}),
        }));
        if (prefixFilter) accumulatedText = providerText;
        clearJob();
        const meta = metas[0];
        if (meta) {
          setTelemetry(meta);
          return;
        }
        const promptTokens = estimateMessagesTokens(base);
        const completionTokens = estimateTokens(accumulatedText);
        setTelemetry({
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          latencyMs: Math.max(0, Date.now() - startedAt),
          mode: 'synthesizer',
        });
      };

      const requestHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        ...(temporary ? { 'x-kavora-private-chat': '1' } : {}),
      };
      if (speculativeHit) {
        Object.assign(requestHeaders, speculationHeaders(speculativeHit));
      }
      // Legacy payload attachments (image previews and native PDF bytes)
      // exceed the ordinary chat body cap; the route only raises it when this
      // request actually carries one. Storage references need no raise.
      if (attachments.some((attachment) => !isStorageBackedAttachment(attachment))) {
        requestHeaders[ATTACHMENT_BODY_HEADER] = '1';
      }
      // The plugin runtime only binds credentials to a verified Supabase user.
      // Guest turns remain anonymous; an expired session is refreshed by the
      // shared helper before its bearer token is attached, and a stored session
      // that cannot be refreshed is reported instead of silently downgrading to
      // a guest turn (which is what left connected plugins unusable from chat).
      // The guest check stays synchronous so an anonymous turn still reaches
      // fetch without yielding; only a stored session can need a refresh.
      const auth = !temporary && readStoredSession()
        ? await sessionAuthorization()
        : { state: 'guest' as const, header: null };
      console.info('[chat] request auth', { state: auth.state });
      if (auth.state === 'refresh-failed') {
        console.warn(
          '[chat] stored session could not be refreshed; connected plugins are unavailable for this turn',
        );
      }
      if (auth.header) requestHeaders.Authorization = auth.header;
      let preference = parseStoredSettings({});
      try {
        const cached = localStorage.getItem(SETTINGS_CACHE_KEY);
        if (cached) preference = parseStoredSettings(JSON.parse(cached).data);
      } catch {
        /* Ignore a malformed local cache. */
      }
      const combinedSystemInstructions = temporary ? '' : buildSystemInstructionsWithMemory(
        [systemInstructions, preference.chat.systemInstructions].filter(Boolean).join('\n\n'),
      );

      controller.signal.addEventListener('abort', clearWatchdogs, { once: true });

      try {
        if (webSearch || deepResearch) resetIdleWatchdog();
        else startFirstByteWatchdog();
        // Directly uploaded files (any kind) already live in private Storage:
        // only their opaque ids cross this request, so 30 MB never becomes
        // Base64 in the browser. Legacy payload attachments keep their
        // existing shape, and native PDFs omit the duplicate extracted text
        // to leave room for the original Base64.
        const storageAttachmentIds = attachments
          .filter((attachment) => isStorageBackedAttachment(attachment))
          .map((attachment) => attachment.id);
        const chatAttachments = attachments
          .filter((attachment) => !storageAttachmentIds.includes(attachment.id))
          .map((attachment) => {
            if (attachment.kind !== 'pdf' || !attachment.pdfBase64) return attachment;
            return {
              id: attachment.id,
              name: attachment.name,
              mimeType: attachment.mimeType,
              size: attachment.size,
              kind: attachment.kind,
              pdfBase64: attachment.pdfBase64,
              ...(attachment.pageCount === undefined ? {} : { pageCount: attachment.pageCount }),
              ...(attachment.truncated ? { truncated: true } : {}),
            };
          });
        // Deep research runs on its own SSE endpoint; single-turn chat stays on /api/chat.
        const endpoint = deepResearch ? '/api/research' : '/api/chat';
        const requestBody = deepResearch
          ? {
              mode: 'deep-research' as const,
              query: prompt,
              modelId,
              extendedThinking: extended,
            }
          : {
              messages: history,
              ...(generationArgs.githubReview ? { githubReview: generationArgs.githubReview } : {}),
              modelId,
              responseStyle: preference.chat.responseStyle,
              extendedThinking: extended,
              ...(webSearch ? { webSearch: true } : {}),
              ...(combinedSystemInstructions
                ? { systemInstructions: combinedSystemInstructions }
                : {}),
              // The chat boundary re-validates every field; Storage references
              // are hydrated server-side from private Storage, PDFs go to
              // Gemini, and other documents become extracted-text context.
              ...(chatAttachments.length ? { attachments: chatAttachments } : {}),
              ...(storageAttachmentIds.length ? { attachmentIds: storageAttachmentIds } : {}),
            };
        const chatInit: RequestInit = {
          method: 'POST',
          headers: requestHeaders,
          body: JSON.stringify(requestBody),
          signal: controller.signal,
        };
        const sendChat = () => raceWithAbort(fetch(endpoint, chatInit), controller.signal);
        // A cold deploy, a dropped keep-alive, or a transient 5xx used to end the
        // turn with "Could not reach the server." even though one retry succeeds.
        // Retry once, only before any stream content, and never for 400/429.
        const retryAllowed = () =>
          canRetryRequest() && generationRef.current === gen && !controller.signal.aborted;
        let response: Response;
        try {
          response = await sendChat();
          if (!response.ok && response.status >= 500 && retryAllowed()) {
            await delayUnlessAborted(controller.signal, STREAM_RETRY_DELAY_MS);
            if (generationRef.current !== gen) return;
            response = await sendChat();
          }
        } catch (fetchError) {
          const retryable = fetchError instanceof TypeError && retryAllowed();
          if (!retryable) throw fetchError;
          await delayUnlessAborted(controller.signal, STREAM_RETRY_DELAY_MS);
          if (generationRef.current !== gen) return;
          response = await sendChat();
        }

        if (generationRef.current !== gen || controller.signal.aborted) return;

        // Explicit non-search client/rate-limit rejections (400 / 429) must not fabricate a local answer.
        if (
          !webSearch &&
          (response.status === 429 || response.status === 400 || response.status === 409 || response.status === 410)
        ) {
          const errorInfo = await readErrorDetails(response);
          if (generationRef.current !== gen || controller.signal.aborted) return;
          setState((s) => ({
            ...s,
            conversations: {
              ...s.conversations,
              [threadId]: (s.conversations[threadId] ?? []).filter((m) => m.id !== replyId),
            },
          }));
          clearJob();
          setLastError(errorInfo);
          onErrorRef.current?.(errorInfo);
          return;
        }

        const contentType = response.headers.get('content-type') ?? '';
        if (!response.ok || !response.body || !contentType.includes('text/event-stream')) {
          if (webSearch) throw new SearchRequestFailed(await searchRequestFailureCode(response));
          if (deepResearch) throw new DeepResearchRequestFailed(response.ok ? 0 : response.status);
          // A server-side failure explains itself when it can: a model timeout
          // must read as a timeout, not as an unreachable server.
          const failure = response.ok
            ? undefined
            : await readChatFailureMessage(response, extended);
          throw new ChatStreamUnavailable(response.ok ? 0 : response.status, failure);
        }

        if (webSearch || deepResearch) resetIdleWatchdog();
        await readSseStream(
          response,
          controller.signal,
          (event) => {
            if (controller.signal.aborted || generationRef.current !== gen || errored) return;
            markFirstFrame();
            if ((event as { type: string }).type === 'error') {
              flushPendingDelta();
              errored = true;
              clearWatchdogs();
              const raw = event as {
                type: string;
                code?: unknown;
                message?: unknown;
                error?: { code?: unknown; message?: unknown };
              };
              const code =
                typeof raw.code === 'string' && raw.code.trim()
                  ? raw.code.trim()
                  : typeof raw.error?.code === 'string' && raw.error.code.trim()
                    ? raw.error.code.trim()
                    : 'stream_error';
              const serverMessage =
                typeof raw.message === 'string' && raw.message.trim()
                  ? raw.message.trim()
                  : typeof raw.error?.message === 'string' && raw.error.message.trim()
                    ? raw.error.message.trim()
                    : 'Something went wrong while generating the response.';
              // The route's typed budget code is rendered with the client's
              // wording, which knows whether Think longer was on this turn.
              const message =
                code === 'model_timeout' ? modelTimeoutMessage(extended) : serverMessage;
              const nextError = { code, message };
              if (canSilentRetry()) {
                // The error card's "Try again" runs once silently before the
                // card is shown; only a second failure surfaces it.
                pendingSilentRetry = true;
                clearJob();
                controller.abort(new DOMException(message, 'AbortError'));
                return;
              }
              // A turn that failed mid-thought keeps its transcript: seal the
              // block first so the trace stays visible behind its header.
              sealThought();
              // With speculation shown, only the server's actual text is kept as the failed answer.
              patchMessage(threadId, replyId, (m) => ({
                ...m,
                status: 'error',
                error: nextError,
                ...(hasPdfAttachment ? { pdfReading: false } : {}),
                ...(deepResearch
                  ? {
                      research: {
                        ...initialResearchState(),
                        ...(m.research ?? {}),
                        status: 'error' as const,
                        error: nextError,
                        sources: researchSources(),
                      },
                    }
                  : {}),
                ...(prefixFilter ? { content: providerText } : {}),
              }));
              clearJob();
              controller.abort(new DOMException(message, 'AbortError'));
              return;
            }
            switch (event.type) {
              case 'status': {
                // The named pre-first-token wait, in fixed server copy. Later
                // phases replace earlier ones, and nothing is shown once the
                // turn has text of its own.
                if (receivedText) break;
                const { phase, message: statusMessage, elapsedMs } = event;
                if (
                  (phase !== 'waiting' && phase !== 'still-waiting' && phase !== 'slow') ||
                  typeof statusMessage !== 'string' ||
                  !statusMessage.trim()
                ) {
                  break;
                }
                const copy = statusMessage.trim();
                const waitedMs =
                  typeof elapsedMs === 'number' && Number.isFinite(elapsedMs)
                    ? Math.max(0, elapsedMs)
                    : 0;
                flushPendingDelta();
                patchMessage(threadId, replyId, (m) => {
                  if (receivedText) return m;
                  return { ...m, statusLine: { phase, message: copy, elapsedMs: waitedMs } };
                });
                break;
              }
              case 'thought_start':
                clearStatusLine();
                if (!deepResearch && (extended || webSearch) && thoughtStartedAt === null) {
                  thoughtStartedAt = Date.now();
                }
                break;
              case 'thought_delta':
                if (deepResearch || (!extended && !webSearch)) break;
                clearPdfReading();
                flushPendingDelta();
                scheduleThought(event.content);
                break;
              case 'thought_end':
                if (deepResearch || (!extended && !webSearch)) break;
                flushPendingDelta();
                sealThought();
                break;
              case 'reasoning':
                clearStatusLine();
                flushPendingDelta();
                patchMessage(threadId, replyId, (m) => ({
                  ...m,
                  thoughts: [...(m.thoughts ?? []), event.step],
                }));
                break;
              case 'tool_start': {
                // A plugin tool really started: name it so the turn shows
                // "Checking GitHub…" instead of an unexplained wait.
                const activity = readToolStart(event);
                if (!activity) break;
                clearStatusLine();
                flushPendingDelta();
                activeToolNames.add(activity.name);
                resetIdleWatchdog();
                setPendingTool(activity);
                patchMessage(threadId, replyId, (m) => ({
                  ...m,
                  tools: [
                    ...(m.tools ?? []).filter((tool) => tool.name !== activity.name),
                    activity,
                  ],
                }));
                break;
              }
              case 'tool_result': {
                const result = readToolResult(event);
                if (!result) break;
                flushPendingDelta();
                activeToolNames.delete(result.name);
                resetIdleWatchdog();
                setPendingTool((current) =>
                  current && current.name === result.name && result.state !== 'running'
                    ? null
                    : current,
                );
                patchMessage(threadId, replyId, (m) => ({
                  ...m,
                  tools: settleToolActivity(m.tools, result),
                }));
                break;
              }
              case 'delta': {
                const content = event.content;
                if (!content) break;
                clearStatusLine();
                clearPdfReading();
                providerText += content;
                if (prefixFilter) {
                  const visible = prefixFilter(content);
                  if (speculativeJobRef.current)
                    speculativeJobRef.current.providerText = providerText;
                  if (prefixFilter.diverged) {
                    // The real answer differs from the speculation: replace the
                    // speculative text with exactly what the server has sent.
                    flushPendingDelta();
                    accumulatedText = providerText;
                    receivedText = true;
                    patchMessage(threadId, replyId, (m) => ({ ...m, content: providerText }));
                    break;
                  }
                  // The server echoed the speculation (fully or in part): it is confirmed.
                  receivedText = true;
                  if (!visible) break; // still inside the already-rendered prefix
                  accumulatedText += visible;
                  scheduleDelta(visible);
                  break;
                }
                receivedText = true;
                accumulatedText += content;
                scheduleDelta(content);
                break;
              }
              case 'meta':
                metas.push({ ...event.usage });
                setTelemetry(event.usage);
                break;
              case 'search': {
                flushPendingDelta();
                const parsed = sanitizeSearchState(event);
                if (!parsed) break;
                // An error without a usable code still gets an honest, retryable message.
                const next: SearchState =
                  parsed.status === 'error' && !parsed.error
                    ? {
                        ...parsed,
                        error: {
                          code: 'provider_error',
                          message: WEB_SEARCH_ERROR_MESSAGES.provider_error,
                        },
                      }
                    : parsed;
                patchMessage(threadId, replyId, (m) => ({
                  ...m,
                  search: { ...next, sources: next.sources ?? m.search?.sources },
                }));
                break;
              }
              case 'plan':
              case 'hop_start':
              case 'source_read':
              case 'disproof_start':
              case 'progress':
              case 'verifying':
              case 'verified_claims':
              case 'complete': {
                flushPendingDelta();
                const drEvent = sanitizeDeepResearchEvent(event);
                if (!drEvent) break;
                switch (drEvent.type) {
                  case 'plan':
                    mergeResearch((current) => ({
                      ...current,
                      status: 'running',
                      runId: drEvent.runId,
                      hop: 1,
                      hopLabel: 'Hop 1 · Plan & parallel search',
                      subQueries: drEvent.subQueries.map((q) => ({ ...q })),
                      domains: [],
                      searchesUsed: 0,
                      sourcesRead: 0,
                    }));
                    break;
                  case 'hop_start': {
                    const label =
                      drEvent.skipped && drEvent.reason
                        ? `${drEvent.label} — ${drEvent.reason}`
                        : drEvent.skipped
                          ? `${drEvent.label} (skipped)`
                          : drEvent.label;
                    mergeResearch((current) => ({
                      ...current,
                      status: 'running',
                      hop: drEvent.hop,
                      hopLabel: label,
                    }));
                    break;
                  }
                  case 'source_read': {
                    if (drEvent.ok && drEvent.citationIndex > 0) {
                      deepSources.set(drEvent.citationIndex, {
                        title: drEvent.title || drEvent.domain,
                        url: drEvent.url,
                        domain: drEvent.domain,
                        snippet: drEvent.snippet ?? '',
                        ...(drEvent.publishedAt ? { publishedAt: drEvent.publishedAt } : {}),
                      });
                    }
                    mergeResearch((current) => {
                      const domains = [...(current.domains ?? [])];
                      if (drEvent.ok) {
                        const entry = {
                          domain: drEvent.domain,
                          title: drEvent.title || drEvent.domain,
                          citationIndex: drEvent.citationIndex,
                          status: 'read' as const,
                          ...(drEvent.branchId ? { branchId: drEvent.branchId } : {}),
                        };
                        const existing = domains.findIndex(
                          (item) => item.citationIndex === drEvent.citationIndex,
                        );
                        if (existing >= 0) domains[existing] = entry;
                        else domains.push(entry);
                      }
                      return {
                        ...current,
                        domains,
                        sourcesRead: deepSources.size,
                        sources: researchSources(),
                      };
                    });
                    break;
                  }
                  case 'disproof_start':
                    mergeResearch((current) => ({
                      ...current,
                      status: 'running',
                      hop: 3,
                      hopLabel: 'Hop 3 · Adversarial disproof (counter-queries)',
                    }));
                    break;
                  case 'progress':
                    mergeResearch((current) => ({
                      ...current,
                      // Heartbeats carry a human-readable stage; the run stays in flight.
                      hopLabel: drEvent.message,
                      ...(drEvent.hop === undefined ? {} : { hop: drEvent.hop }),
                      ...(drEvent.sourcesRead === undefined
                        ? {}
                        : { sourcesRead: drEvent.sourcesRead }),
                      ...(drEvent.searchesUsed === undefined
                        ? {}
                        : { searchesUsed: drEvent.searchesUsed }),
                    }));
                    break;
                  case 'verifying':
                    mergeResearch((current) => ({
                      ...current,
                      status: 'verifying',
                      hopLabel: 'Verifying claims against fetched pages',
                    }));
                    break;
                  case 'verified_claims':
                    patchMessage(threadId, replyId, (m) => ({
                      ...m,
                      verifiedClaims: drEvent.claims,
                    }));
                    mergeResearch((current) => ({
                      ...current,
                      status: 'synthesizing',
                      hopLabel: 'Writing the brief',
                      verifiedCount: drEvent.summary.verified,
                      conflictCount: drEvent.summary.conflicting,
                      unverifiedCount: drEvent.summary.unverified,
                      sources: researchSources(),
                    }));
                    break;
                  case 'complete':
                    mergeResearch((current) => ({
                      ...current,
                      // `incomplete` marks a brief the model stopped writing early:
                      // it is shown, but never as a finished research report.
                      status: drEvent.incomplete ? ('partial' as const) : ('complete' as const),
                      hopLabel: undefined,
                      searchesUsed: drEvent.searchesUsed,
                      sourcesRead: drEvent.sourcesRead,
                      stoppedEarly: drEvent.stoppedEarly,
                      ...(drEvent.incomplete ? { synthesisIncomplete: true } : {}),
                      completedAt: new Date().toISOString(),
                      sources: researchSources(),
                    }));
                    break;
                  case 'error':
                    mergeResearch((current) => ({
                      ...current,
                      status: 'error',
                      error: { code: drEvent.code, message: drEvent.message },
                    }));
                    break;
                }
                break;
              }
              case 'done':
                flushPendingDelta();
                sealThought();
                clearStatusLine();
                break;
            }
          },
          () => {
            // SSE comments (`: ready`, `: ping`) are intentionally not data
            // frames, but prove the server is alive while plugins are being
            // discovered. Every received comment frame resets the active
            // watchdog — the first-byte deadline before the first data event,
            // then the idle window (also for non-thinking turns) afterwards.
            if (hasFirstFrame || webSearch || deepResearch) resetIdleWatchdog();
            else startFirstByteWatchdog();
          },
        );

        if (errored || controller.signal.aborted || generationRef.current !== gen) return;
        finish();
      } catch (error) {
        flushPendingDelta();
        sealThought();
        clearStatusLine();
        if (generationRef.current !== gen) return;
        clearPdfReading();
        if (errored) {
          clearJob();
          return;
        }
        if (timedOut) {
          if (canSilentRetry()) {
            // The error card's "Try again" runs once silently before the card
            // is shown; only a second timeout surfaces it.
            pendingSilentRetry = true;
            clearJob();
            return;
          }
          const researchTimeout = {
            code: 'timeout',
            message: DEEP_RESEARCH_TIMEOUT_MESSAGE,
          };
          if (deepResearch) {
            // A research run that never reached a terminal event must not stay
            // frozen on "Planning the research · 0/6 searches". Move it to an
            // explicit, retryable error with whatever sources were collected;
            // keep any partial brief text that did arrive.
            patchMessage(threadId, replyId, (m) => ({
              ...m,
              status: 'error',
              error: researchTimeout,
              ...(prefixFilter ? { content: providerText } : {}),
              research: {
                ...initialResearchState(),
                ...(m.research ?? {}),
                status: 'error' as const,
                error: researchTimeout,
                sources: researchSources(),
                completedAt: new Date().toISOString(),
              },
            }));
          } else if (receivedText) {
            patchMessage(threadId, replyId, (m) => ({
              ...m,
              status: 'stopped',
              ...(hasPdfAttachment ? { pdfReading: false } : {}),
              ...(prefixFilter ? { content: providerText } : {}),
            }));
          } else if (hasPdfAttachment) {
            patchMessage(threadId, replyId, (m) => ({
              ...m,
              status: 'error',
              error: PDF_READ_TIMEOUT_ERROR,
              pdfReading: false,
              ...(prefixFilter ? { content: providerText } : {}),
            }));
          } else if (webSearch) {
            patchMessage(threadId, replyId, (m) => ({
              ...m,
              status: 'error',
              error: { code: 'timeout', message: WEB_SEARCH_ERROR_MESSAGES.timeout },
              search: {
                status: 'error',
                ...(m.search?.sources ? { sources: m.search.sources } : {}),
                error: { code: 'timeout', message: WEB_SEARCH_ERROR_MESSAGES.timeout },
              },
            }));
          } else {
            patchMessage(threadId, replyId, (m) => ({
              ...m,
              status: 'error',
              error: { code: 'timeout', message: 'The server took too long to respond.' },
              ...(prefixFilter ? { content: providerText } : {}),
            }));
          }
          clearJob();
          return;
        }
        if (controller.signal.aborted) {
          // If aborted externally after partial text, keep partial progress stopped cleanly.
          if (receivedText) {
            patchMessage(threadId, replyId, (m) => ({
              ...m,
              status: 'stopped',
              ...(prefixFilter ? { content: providerText } : {}),
            }));
          }
          clearJob();
          return;
        }
        if (receivedText) {
          // The stream broke mid-response: keep the partial answer.
          finish();
          return;
        }
        if (webSearch) {
          // A search turn must never fall back to an ungrounded local answer.
          const code: WebSearchErrorCode =
            error instanceof SearchRequestFailed
              ? error.code
              : typeof navigator !== 'undefined' && navigator.onLine === false
                ? 'offline'
                : 'network_error';
          patchMessage(threadId, replyId, (m) => ({
            ...m,
            search: {
              status: 'error',
              ...(m.search?.sources ? { sources: m.search.sources } : {}),
              error: { code, message: WEB_SEARCH_ERROR_MESSAGES[code] },
            },
          }));
          finish();
          return;
        }
        if (deepResearch) {
          // Deep research turns must never fall back to an ungrounded local answer either.
          const researchError = {
            code: error instanceof DeepResearchRequestFailed ? 'request_failed' : 'network_error',
            message:
              error instanceof DeepResearchRequestFailed
                ? error.message
                : typeof navigator !== 'undefined' && navigator.onLine === false
                  ? 'You appear to be offline. Reconnect and retry the research run.'
                  : 'Deep research could not reach the server. Please try again.',
          };
          patchMessage(threadId, replyId, (m) => ({
            ...m,
            status: 'error',
            error: researchError,
            research: {
              ...initialResearchState(),
              ...(m.research ?? {}),
              status: 'error' as const,
              error: researchError,
              sources: researchSources(),
            },
          }));
          finish();
          return;
        }
        if (isBrowserRuntime()) {
          if (canSilentRetry()) {
            // The error card's "Try again" runs once silently before the card
            // is shown; only a second failure surfaces it.
            pendingSilentRetry = true;
            clearJob();
            return;
          }
          patchMessage(threadId, replyId, (m) => ({
            ...m,
            status: 'error',
            error: {
              // A response the server actually sent carries its own typed
              // reason; only a failed fetch is a network failure.
              code: error instanceof ChatStreamUnavailable ? error.code : 'network',
              message:
                error instanceof ChatStreamUnavailable
                  ? error.message
                  : 'Could not reach the server.',
            },
            ...(prefixFilter ? { content: providerText } : {}),
          }));
          clearJob();
          return;
        }
        // Test runtime only: fall back to local streaming synthesis if thread still exists.
        if (abortRef.current === controller) abortRef.current = null;
        job.current = null;
        const stillExists = Boolean(stateRef.current.conversations[threadId]);
        if (!stillExists) {
          clearJob();
          return;
        }
        setState((s) => ({
          ...s,
          conversations: {
            ...s.conversations,
            [threadId]: (s.conversations[threadId] ?? []).filter((m) => m.id !== replyId),
          },
        }));
        runLocalStream(threadId, prompt, extended, base);
      } finally {
        setPendingTool(null);
        controller.signal.removeEventListener('abort', clearWatchdogs);
        clearWatchdogs();
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId);
        }
        if (abortRef.current === controller) abortRef.current = null;
        if (speculativeJobRef.current?.messageId === replyId) speculativeJobRef.current = null;
        if (generationRef.current === gen && flushStreamRef.current === flushPendingDelta) {
          flushStreamRef.current = null;
        }
        if (pendingSilentRetry) {
          // The silent retry starts only after this attempt fully unwinds, so
          // the old attempt's cleanup can never clear the new attempt's job.
          void runSseStreamRef.current?.(generationArgs, true);
        }
      }
    },
    [clearJob, patchMessage, runLocalStream, setState, temporary],
  );
  runSseStreamRef.current = runSseStream;

  const rejectUnavailableModel = useCallback((modelId: string) => {
    const error: WorkspaceError = {
      code: 'model_unavailable',
      message: `${modelId} is no longer available. Select another model before sending; your saved history is unchanged.`,
    };
    setLastError(error);
    onErrorRef.current?.(error);
  }, []);

  const startGeneration = useCallback(
    (args: StartGenerationArgs) => {
      const modelId = normalizeModelSelectionId(args.modelId);
      if (!modelId || !isModelSelectionAvailable(modelId)) {
        rejectUnavailableModel(args.modelId);
        return;
      }
      const generationArgs = { ...args, modelId };
      if (
        generationArgs.githubReview ||
        generationArgs.webSearch ||
        generationArgs.deepResearch ||
        shouldUseSse(transportRef.current)
      )
        void runSseStream(generationArgs);
      else runLocalStream(generationArgs.threadId, generationArgs.prompt, generationArgs.extended, generationArgs.base);
    },
    [rejectUnavailableModel, runLocalStream, runSseStream],
  );

  const send = useCallback(
    (
      input: string | { prompt: string; githubReview: string },
      extended: boolean,
      webSearch = false,
      speculativeHit?: SpeculationHit,
      deepResearch = false,
      attachments: ProcessedAttachment[] = [],
    ) => {
      if (temporary && (typeof input !== 'string' || webSearch || deepResearch || attachments.length || speculativeHit)) return false;
      const content = typeof input === 'string' ? input : input.prompt;
      // One turn at a time. `job.current` covers the SSE path; `streaming` is
      // the superset that also covers the local fallback, so a double Enter can
      // never duplicate a turn or interleave two streams.
      if (!content.trim() || job.current || streaming || content.length > 20000) return false;
      const current = stateRef.current;
      const selectedModelId = normalizeModelSelectionId(current.modelId);
      if (!selectedModelId || !isModelSelectionAvailable(selectedModelId)) {
        rejectUnavailableModel(current.modelId);
        return false;
      }
      const prompt = content.trim();
      const threadId = current.activeId ?? crypto.randomUUID();
      // Display metadata only. Thumbnails live in memory for this session and
      // are stripped before the snapshot is persisted (see workspace-storage).
      const sentAttachments: MessageAttachment[] = attachments
        .slice(0, MAX_ATTACHMENTS)
        .map((attachment) => ({
          id: attachment.id,
          name: sanitizeAttachmentName(attachment.name),
          kind: attachment.kind,
          size: attachment.size,
          mimeType: attachment.mimeType,
          ...(attachment.imageDataUrl ? { previewUrl: attachment.imageDataUrl } : {}),
          // Files uploaded straight to Storage carry only an opaque id; the
          // durable thread keeps display metadata, never the reference itself.
          ...(isStorageBackedAttachment(attachment) ? { storageBacked: true as const } : {}),
        }));
      const userMessageId = crypto.randomUUID();
      if (attachments.length) {
        // Oldest turns are dropped first: this only backs Retry, and the most
        // recent turns are the ones anyone retries.
        const retained = attachmentPayloads.current;
        retained.delete(userMessageId);
        retained.set(
          userMessageId,
          attachments.map((attachment) => stampAttachment({ ...attachment })),
        );
        let bytes = 0;
        for (const [id, kept] of retained) {
          bytes += kept.reduce(
            (sum, attachment) =>
              sum +
              (attachment.pdfBase64?.length ??
                attachment.imageDataUrl?.length ??
                attachment.content?.length ??
                0),
            0,
          );
          if (bytes > ATTACHMENT_REPLAY_BYTES) retained.delete(id);
        }
        while (retained.size > ATTACHMENT_REPLAY_TURNS) {
          const oldest = retained.keys().next().value;
          if (oldest === undefined) break;
          retained.delete(oldest);
        }
      }
      const base = [
        ...(current.conversations[threadId] ?? []),
        {
          id: userMessageId,
          role: 'user' as const,
          content: prompt,
          ...(webSearch ? { webSearch: true } : {}),
          ...(deepResearch ? { deepResearch: true } : {}),
          ...(sentAttachments.length ? { attachments: sentAttachments } : {}),
        },
      ];
      setState((s) => ({
        ...s,
        activeId: threadId,
        threads: s.threads.some((t) => t.id === threadId)
          ? s.threads.map((t) =>
              t.id === threadId
                ? {
                    ...t,
                    updatedAt: new Date().toISOString(),
                    title:
                      t.title === 'Untitled thread' || t.title === 'New thread'
                        ? prompt.slice(0, 48)
                        : t.title,
                  }
                : t,
            )
          : [
              {
                id: threadId,
                title: prompt.slice(0, 48),
                group: 'Today',
                updatedAt: new Date().toISOString(),
                modelId: s.modelId,
              },
              ...s.threads,
            ],
      }));
      startGeneration({
        threadId,
        prompt,
        extended,
        base,
        modelId: current.modelId,
        systemInstructions: current.settings.systemInstructions,
        webSearch,
        deepResearch,
        ...(typeof input === 'string' ? {} : { githubReview: input.githubReview }),
        ...(attachments.length ? { attachments } : {}),
        speculativeHit,
      });
      return true;
    },
    [rejectUnavailableModel, setState, startGeneration, streaming, temporary],
  );

  const revise = useCallback(
    (messageId: string, content?: string, extended?: boolean) => {
      const current = stateRef.current;
      if (!current.activeId || job.current) return;
      const messages = current.conversations[current.activeId] ?? [];
      const index = messages.findIndex((m) => m.id === messageId);
      const userIndex = messages[index]?.role === 'user' ? index : index - 1;
      if (userIndex < 0 || messages[userIndex]?.role !== 'user') return;
      // A retried or edited turn keeps its files. Processed payloads live only
      // in memory (never in storage), so a recent turn from this session can be
      // replayed. After a reload, or once a turn ages out of the small retained
      // window, the retry goes out as text only — never as invented file data.
      // Photos replay as their opaque Storage ids (the server re-verifies owner
      // and expiry); an expired upload fails loudly instead of retrying silently.
      const replayAttachments = retryableAttachmentPayloads(
        attachmentPayloads.current.get(messages[userIndex]!.id) ?? [],
      );
      const base = messages.slice(0, userIndex + 1);
      if (content !== undefined) base[userIndex] = { ...base[userIndex]!, content };
      startGeneration({
        threadId: current.activeId,
        prompt: base[userIndex]!.content,
        extended: extended ?? current.settings.defaultExtendedThinking,
        base,
        modelId: current.modelId,
        systemInstructions: current.settings.systemInstructions,
        // Edits and retries keep the mode the turn was originally sent with.
        webSearch: base[userIndex]!.webSearch === true,
        deepResearch: base[userIndex]!.deepResearch === true,
        ...(replayAttachments.length ? { attachments: replayAttachments } : {}),
      });
    },
    [startGeneration],
  );

  const branch = useCallback(
    (messageId: string) => {
      const current = stateRef.current;
      if (!current.activeId) return;
      const messages = current.conversations[current.activeId] ?? [];
      const index = messages.findIndex((m) => m.id === messageId);
      if (index < 0) return;
      const id = crypto.randomUUID();
      setState((s) => ({
        ...s,
        activeId: id,
        threads: [
          {
            id,
            title: `Branch · ${s.threads.find((t) => t.id === s.activeId)?.title ?? 'Conversation'}`,
            group: 'Today',
            modelId: s.modelId,
            updatedAt: new Date().toISOString(),
          },
          ...s.threads,
        ],
        conversations: {
          ...s.conversations,
          [id]: messages
            .slice(0, index + 1)
            .map((m) => ({ ...m, status: m.status === 'streaming' ? 'stopped' : m.status })),
        },
      }));
    },
    [setState],
  );

  const newThread = useCallback(() => {
    navigationRef.current += 1;
    setState((s) => (s.activeId === null ? s : { ...s, activeId: null }));
  }, [setState]);

  const updateSettings = useCallback(
    (patch: Partial<WorkspaceSettings>) => {
      setState((s) => ({ ...s, settings: { ...s.settings, ...patch } }));
    },
    [setState],
  );

  const clearDemoThreads = useCallback(() => {
    stop();
    setCleanModeState(true);
    setState((s) => stripDemoThreads(s));
    setTelemetry(null);
  }, [setState, stop]);

  const reset = useCallback(() => {
    stop();
    setCleanModeState(false);
    setState(initialState());
    setStorageError(false);
    setTelemetry(null);
    setLastError(null);
  }, [setState, stop]);

  return {
    state,
    setState,
    ready,
    historyReady,
    storageError,
    streaming,
    pendingTool,
    telemetry,
    lastError,
    activeProvider,
    cleanMode,
    isLiveMode,
    modeLabel,
    updateSettings,
    send,
    stop,
    steerResearch,
    revise,
    branch,
    newThread,
    clearDemoThreads,
    reset,
  };
}
