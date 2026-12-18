import type {
  Message,
  MessageAttachment,
  MessageToolActivity,
  Thread,
  WorkspaceSettings,
  WorkspaceSnapshot,
} from '@/types/workspace';
import { sanitizeAttachmentName, type AttachmentKind } from '@/features/attachments/contracts';
import { initialConversations, initialThreads } from '@/lib/mock-threads';
import { sanitizeSearchState } from '@/lib/web-search-client';
import { WEB_SEARCH_ERROR_MESSAGES, type SearchState } from '@/types/web-search';
import { sanitizeResearchState, sanitizeVerifiedClaims } from '@/types/deep-research';
import { DEFAULT_AUTOMATIC_MODEL_ID, normalizeModelSelectionId } from '@/lib/models';
export const STORAGE_KEY = 'kavora.workspace.v1';

/** Upper bound for custom system instructions kept in local storage. */
export const MAX_SYSTEM_INSTRUCTIONS = 8000;

export const DEFAULT_SETTINGS: WorkspaceSettings = {
  systemInstructions: '',
  defaultExtendedThinking: false,
};

/**
 * A quiet, empty starting workspace: no seeded demo threads, no marketing copy.
 * Kept compatible with `parseWorkspace` so it can be persisted and reloaded.
 */
export function createDefaultSnapshot(): WorkspaceSnapshot {
  return {
    version: 1,
    threads: [],
    conversations: {},
    activeId: null,
    modelId: DEFAULT_AUTOMATIC_MODEL_ID,
    settings: { ...DEFAULT_SETTINGS },
  };
}

/** Stable id of the single empty thread a fresh browser session starts with. */
export const FRESH_THREAD_ID = 'new-thread';

/** Built-in fake threads that must never appear to real browser users. */
export const DEMO_THREAD_IDS = new Set<string>([
  'thread-1',
  'thread-2',
  'thread-3',
  'thread-4',
  'thread-5',
  'thread-welcome',
  'thread-architecture',
  'thread-design-tokens',
  'thread-sprint-plan',
  ...initialThreads.map((thread) => thread.id),
]);

export const DEMO_THREAD_TITLES = new Set<string>(
  [
    'product launch roadmap',
    'writing that sounds like me',
    'write a typed roadmap for a small team',
    'plan a calmer workweek',
    'production api architecture review',
    ...initialThreads.map((thread) => thread.title),
  ].map((title) => title.trim().toLowerCase()),
);

const DEMO_THREAD_ID_LIST = new Set<string>([
  ...DEMO_THREAD_IDS,
  ...initialThreads.map((thread) => thread.id),
]);

/** True when a thread's id or trimmed, case-insensitive title is a demo filler. */
export function isDemoThread(thread: { id: string; title: string }): boolean {
  if (!thread) return false;
  const id = typeof thread.id === 'string' ? thread.id.trim() : '';
  const title = typeof thread.title === 'string' ? thread.title.trim().toLowerCase() : '';
  return DEMO_THREAD_ID_LIST.has(id) || (title.length > 0 && DEMO_THREAD_TITLES.has(title));
}

/** True outside Vitest/Jest, i.e. in a real browser or Next.js server runtime. */
export function isBrowserRuntime(): boolean {
  try {
    if ('__vitest_environment__' in globalThis) return false;
    if (typeof process !== 'undefined' && process.env) {
      if (process.env.VITEST) return false;
      if (process.env.NODE_ENV === 'test') return false;
    }
    return true;
  } catch {
    return true;
  }
}

/**
 * A thread is demo filler when its id or title is a built-in demo and the user
 * has not messaged in it (messages still equal the seeded fixtures, or are empty).
 */
function isUneditedDemoThread(thread: Thread, messages: Message[]): boolean {
  if (!isDemoThread(thread)) return false;
  const seeded = initialConversations[thread.id] ?? [];
  return messages.length === 0 || JSON.stringify(messages) === JSON.stringify(seeded);
}

function createFreshThread(modelId: string): Thread {
  return {
    id: FRESH_THREAD_ID,
    title: 'New thread',
    group: 'Today',
    modelId,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Remove unedited demo threads from a snapshot. If no real thread remains, the
 * result holds exactly one clean, empty "New thread" so the sidebar starts quiet.
 */
export function stripDemoThreadsForBrowser(snapshot: WorkspaceSnapshot): WorkspaceSnapshot {
  const threads = snapshot.threads.filter(
    (thread) => !isUneditedDemoThread(thread, snapshot.conversations[thread.id] ?? []),
  );
  const fresh = threads.length === 0 ? createFreshThread(snapshot.modelId) : null;
  const kept = fresh ? [fresh] : threads;
  const conversations = Object.fromEntries(
    kept.map(({ id }) => [id, fresh ? [] : (snapshot.conversations[id] ?? [])]),
  );
  const activeId = kept.some(({ id }) => id === snapshot.activeId)
    ? snapshot.activeId
    : (kept[0]?.id ?? null);
  return { ...snapshot, threads: kept, conversations, activeId };
}

/**
 * Purge demo threads from whatever is already persisted. In a real browser the
 * cleaned snapshot is written straight back to `localStorage`, so a stale seed
 * from an earlier visit can never reappear. Under Vitest nothing is rewritten,
 * which keeps the demo fixtures available to the test suites.
 */
export function purgeDemoThreadsFromStorage(storage: Storage): WorkspaceSnapshot | null {
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = parseWorkspace(raw);
    if (!parsed) return null;
    const cleaned = stripDemoThreadsForBrowser(parsed);
    if (cleaned !== parsed && isBrowserRuntime()) {
      try {
        storage.setItem(STORAGE_KEY, JSON.stringify(cleaned));
      } catch {
        // Quota or private-mode failures must not break hydration.
      }
    }
    return cleaned;
  } catch {
    return null;
  }
}

const text = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 100000;

/**
 * Validate persisted settings. Missing settings fall back to defaults so
 * older snapshots keep loading; malformed settings fail the whole parse
 * (consistent with the strict snapshot validator).
 */
function isSettings(value: unknown): value is WorkspaceSettings {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const settings = value as Partial<WorkspaceSettings>;
  return (
    typeof settings.systemInstructions === 'string' &&
    settings.systemInstructions.length <= MAX_SYSTEM_INSTRUCTIONS &&
    typeof settings.defaultExtendedThinking === 'boolean'
  );
}
const ATTACHMENT_KINDS: readonly AttachmentKind[] = [
  'image',
  'pdf',
  'document',
  'spreadsheet',
  'presentation',
  'archive',
  'text',
  'audio',
  'video',
];

/**
 * Keep only the display fields of a persisted attachment. Thumbnails are
 * deliberately dropped: a processed image is a multi-megabyte data URL that
 * would blow the localStorage quota, and it can always be re-derived by
 * re-sending the file. A chip keeps the turn readable after a reload.
 */
function sanitizeMessageAttachments(value: unknown): MessageAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const attachments = value.slice(0, 24).flatMap((entry): MessageAttachment[] => {
    if (!entry || typeof entry !== 'object') return [];
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== 'string' || !item.id.trim() || item.id.length > 100) return [];
    if (typeof item.name !== 'string') return [];
    if (typeof item.size !== 'number' || !Number.isFinite(item.size) || item.size < 0) return [];
    if (typeof item.mimeType !== 'string' || item.mimeType.length > 200) return [];
    if (!ATTACHMENT_KINDS.includes(item.kind as AttachmentKind)) return [];
    return [
      {
        id: item.id.slice(0, 100),
        name: sanitizeAttachmentName(item.name),
        kind: item.kind as AttachmentKind,
        size: Math.round(item.size),
        mimeType: item.mimeType.slice(0, 200),
      },
    ];
  });
  return attachments.length ? attachments : undefined;
}

const TOOL_STATES: readonly MessageToolActivity['state'][] = [
  'running',
  'succeeded',
  'failed',
  'skipped',
];

/**
 * A plugin activity is display-only: name, provider, label and a terminal-ish
 * state. Everything is bounded and re-derived, so a corrupted (or older) entry
 * can never restore arbitrary text, an unbounded duration, or an unknown state.
 */
function sanitizeToolActivity(value: unknown): MessageToolActivity | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const item = value as Record<string, unknown>;
  const name = typeof item.name === 'string' ? item.name.trim() : '';
  const provider = typeof item.provider === 'string' ? item.provider.trim() : '';
  const label = typeof item.label === 'string' ? item.label.trim() : '';
  if (!name || name.length > 96 || !provider || provider.length > 48) return undefined;
  const state = TOOL_STATES.includes(item.state as MessageToolActivity['state'])
    ? (item.state as MessageToolActivity['state'])
    : 'succeeded';
  const durationMs =
    typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) && item.durationMs >= 0
      ? Math.min(Math.round(item.durationMs), 10 * 60_000)
      : undefined;
  return {
    name,
    provider,
    label: (label || provider).slice(0, 140),
    // A run cannot survive a reload: nothing is executing any more, so a
    // restored "running" entry would spin forever.
    state: state === 'running' ? 'skipped' : state,
    ...(state === 'failed' && typeof item.reason === 'string' && item.reason.trim()
      ? { reason: item.reason.trim().slice(0, 200) }
      : {}),
    ...(durationMs === undefined ? {} : { durationMs }),
  };
}

function sanitizeToolActivities(value: unknown): MessageToolActivity[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const activities = value.slice(0, 24).flatMap((entry) => {
    const activity = sanitizeToolActivity(entry);
    return activity ? [activity] : [];
  });
  return activities.length ? activities : undefined;
}

function isMessage(value: unknown): value is Message {
  if (!value || typeof value !== 'object') return false;
  const m = value as Message;
  return (
    text(m.id) &&
    text(m.content) &&
    ['user', 'assistant'].includes(m.role) &&
    (m.attachments === undefined ||
      (Array.isArray(m.attachments) &&
        m.attachments.every((a) => a && typeof a.id === 'string'))) &&
    (!m.thoughts || (Array.isArray(m.thoughts) && m.thoughts.every(text))) &&
    (m.thought === undefined || text(m.thought)) &&
    (m.thoughtMs === undefined ||
      (typeof m.thoughtMs === 'number' && Number.isFinite(m.thoughtMs) && m.thoughtMs >= 0)) &&
    (m.pdfReading === undefined || typeof m.pdfReading === 'boolean') &&
    (m.tools === undefined || sanitizeToolActivities(m.tools) !== undefined) &&
    (m.webSearch === undefined || typeof m.webSearch === 'boolean') &&
    (m.deepResearch === undefined || typeof m.deepResearch === 'boolean') &&
    (m.search === undefined || sanitizeSearchState(m.search) !== undefined) &&
    (m.research === undefined || sanitizeResearchState(m.research) !== undefined) &&
    (m.verifiedClaims === undefined || Array.isArray(m.verifiedClaims))
  );
}

/**
 * A search that was still running when the workspace was saved cannot resume.
 * Restore it as a retryable interruption instead of an endless spinner.
 */
function restoreSearch(search: SearchState | undefined): SearchState | undefined {
  const sanitized = sanitizeSearchState(search);
  if (!sanitized) return undefined;
  if (sanitized.status === 'searching' || sanitized.status === 'synthesizing') {
    return {
      status: 'error',
      ...(sanitized.sources ? { sources: sanitized.sources } : {}),
      error: { code: 'interrupted', message: WEB_SEARCH_ERROR_MESSAGES.interrupted },
    };
  }
  return sanitized;
}

/** Same treatment for a deep-research run that was mid-flight at save time. */
function restoreResearch(research: Message['research']): Message['research'] {
  const sanitized = sanitizeResearchState(research);
  if (!sanitized) return undefined;
  if (
    sanitized.status === 'planning' ||
    sanitized.status === 'running' ||
    sanitized.status === 'verifying' ||
    sanitized.status === 'synthesizing'
  ) {
    return {
      ...sanitized,
      status: 'error',
      error: {
        code: 'interrupted',
        message: 'The deep research run was interrupted. Regenerate to start a fresh run.',
      },
    };
  }
  return sanitized;
}
/**
 * Read a persisted selection without confusing history with a new request.
 * Known aliases are canonicalized; a retired ID is retained so the UI can mark
 * it unavailable and require reselection. Only bounded, printable IDs are
 * accepted from storage—this is not a license to send arbitrary IDs upstream.
 */
const MAX_STORED_MODEL_ID_LENGTH = 128;
function storedModelId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  if (
    !id ||
    id.length > MAX_STORED_MODEL_ID_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(id)
  ) {
    return undefined;
  }
  return normalizeModelSelectionId(id) ?? id;
}

export function parseWorkspace(raw: string): WorkspaceSnapshot | null {
  try {
    const value = JSON.parse(raw) as WorkspaceSnapshot;
    if (
      value.version !== 1 ||
      !Array.isArray(value.threads) ||
      !value.conversations ||
      typeof value.conversations !== 'object'
    )
      return null;
    if (
      !value.threads.every(
        (t: Thread) =>
          t &&
          [t.id, t.title, t.updatedAt].every(text) &&
          storedModelId(t.modelId) !== undefined &&
          ['Pinned', 'Today', 'Previous 7 Days'].includes(t.group),
      )
    )
      return null;
    const modelId = storedModelId(value.modelId);
    if (
      modelId === undefined ||
      !(value.activeId === null || value.threads.some((t) => t.id === value.activeId))
    )
      return null;
    if (!isSettings(value.settings)) return null;
    const settings: WorkspaceSettings = value.settings
      ? { ...value.settings }
      : { ...DEFAULT_SETTINGS };
    const threads = value.threads.map((thread) => ({
      ...thread,
      modelId: storedModelId(thread.modelId)!,
    }));
    const conversations: Record<string, Message[]> = {};
    for (const thread of threads) {
      const messages = value.conversations[thread.id] ?? [];
      // Browser storage already bounds the snapshot by bytes. Do not reject
      // a valid history because it crosses an arbitrary message count.
      if (!Array.isArray(messages) || !messages.every(isMessage)) return null;
      conversations[thread.id] = messages.map((m) => {
        const restored: Message = {
          ...m,
          status: m.status === 'streaming' ? 'stopped' : m.status,
        };
        if (restored.pdfReading) restored.pdfReading = false;
        // Snapshots written before the Artifact feature was removed still carry
        // a per-message `artifact`. Drop it instead of failing validation, so a
        // legacy conversation keeps loading as ordinary chat.
        if ('artifact' in restored) delete (restored as { artifact?: unknown }).artifact;
        if (m.attachments !== undefined) {
          const attachments = sanitizeMessageAttachments(m.attachments);
          if (attachments) restored.attachments = attachments;
          else delete restored.attachments;
        }
        if (m.tools !== undefined) {
          const tools = sanitizeToolActivities(m.tools);
          if (tools) restored.tools = tools;
          else delete restored.tools;
        }
        if (m.search !== undefined) restored.search = restoreSearch(m.search);
        if (m.research !== undefined) {
          const restoredResearch = restoreResearch(m.research);
          if (restoredResearch) restored.research = restoredResearch;
          else delete restored.research;
        }
        if (m.verifiedClaims !== undefined) {
          const claims = sanitizeVerifiedClaims(m.verifiedClaims);
          if (claims.length > 0) restored.verifiedClaims = claims;
          else delete restored.verifiedClaims;
        }
        return restored;
      });
    }
    return { ...value, modelId, threads, settings, conversations };
  } catch {
    return null;
  }
}
