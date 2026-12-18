/**
 * Kavora server-side database repository.
 *
 * A dependency-free, transactional storage engine for threads, messages, and
 * the audit log. It backs the REST layer in `src/app/api/threads`, so every
 * mutation is validated up front and committed atomically against a cloned
 * state: a failed request never leaves partial rows behind.
 *
 * Storage
 * - Request routes use the owner-scoped PostgREST adapter when Supabase is
 *   configured; persistent write failures are returned to the caller.
 * - In-memory storage is reserved for tests and local development without
 *   Supabase. Local JSON persistence is opt-in with `KAVORA_DB_PATH`; it is
 *   never treated as a production or serverless durability mechanism.
 *
 * Concurrency
 * - Threads and messages carry a monotonic `version` counter. Callers may pass
 *   `expectedVersion` (or an `If-Match` header on threads) to receive a 409
 *   instead of clobbering a newer write.
 *
 * The module also exports the small HTTP adapter helpers shared by the route
 * handlers so both endpoints keep one error contract without duplicating
 * transport plumbing across the backend boundary.
 */
import { randomUUID } from 'node:crypto';
import { MODELS, DEFAULT_AUTOMATIC_MODEL_ID } from '@/lib/models';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import {
  isPostgrestConfigured,
  loadPostgrestRepositoryRecords,
  PostgrestStorageError,
  replacePostgrestRepositoryRecords,
} from '@/server/db/postgrest';

/* -------------------------------------------------------------------------- */
/* Limits and enumerations                                                    */
/* -------------------------------------------------------------------------- */

export const REPOSITORY_SCHEMA_VERSION = 2;
/** @deprecated Legacy path constant; no longer used as a persistence default. */
export const DEFAULT_PERSIST_PATH = '/tmp/kavora-db.json';
export const MAX_THREAD_REQUEST_BYTES = 16 * 1024 * 1024;
export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;
export const MAX_TITLE_LENGTH = 200;
export const MAX_MESSAGE_LENGTH = 32_000;
export const MAX_QUERY_LENGTH = 200;
export const MAX_ID_LENGTH = 200;
export const MAX_MESSAGES_PER_REQUEST = 50;
export const MAX_THOUGHTS = 32;
export const MAX_THOUGHT_LENGTH = 2_000;
export const MAX_THREADS = 10_000;
export const MAX_MESSAGES_PER_THREAD = 2_000;
export const MAX_AUDIT_ENTRIES = 1_000;
export const MAX_WAL_ENTRIES = 250;

export const THREAD_GROUPS = ['Pinned', 'Today', 'Previous 7 Days'] as const;
export type ThreadGroup = (typeof THREAD_GROUPS)[number];

export const SERVER_MODEL_IDS = [...MODELS.map((model) => model.id), 'kavora', 'kavora-pro', 'kavora-light'] as const;
export type ServerModelId = (typeof SERVER_MODEL_IDS)[number];

export const SERVER_MODEL_ALIASES: Record<string, ServerModelId> = {
  kavora: 'kavora',
  'kavora-pro': 'kavora-pro',
  'kavora-light': 'kavora-light',
  pro: 'kavora-pro',
  light: 'kavora-light',
  ...Object.fromEntries(MODELS.map((model) => [model.id, model.id])),
};

export const MESSAGE_ROLES = ['user', 'assistant', 'system', 'tool'] as const;
export type ServerMessageRole = (typeof MESSAGE_ROLES)[number];

export const MESSAGE_STATUSES = ['complete', 'streaming', 'stopped'] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

export const AUDIT_ACTIONS = [
  'thread.create',
  'thread.branch',
  'thread.update',
  'thread.delete',
  'message.append',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

const THREAD_GROUP_LOOKUP = new Map<string, ThreadGroup>(
  THREAD_GROUPS.map((group) => [group.toLowerCase(), group]),
);

/* -------------------------------------------------------------------------- */
/* Entities                                                                   */
/* -------------------------------------------------------------------------- */

/** A conversation thread row. `version` is the optimistic-concurrency token. */
export interface ServerThread {
  id: string;
  ownerId: string;
  title: string;
  group: ThreadGroup;
  /** Current catalog/profile ID, or a retired ID retained for readable history. */
  modelId: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** Set when the thread was branched; the source message is the branch point. */
  branchedFrom: { threadId: string; messageId: string | null } | null;
}

/** One ordered conversation turn. */
export interface ServerMessage {
  id: string;
  ownerId: string;
  threadId: string;
  /** Model selected when written; retired IDs remain valid historical metadata. */
  modelId?: string;
  role: ServerMessageRole;
  content: string;
  thoughts: string[];
  status: MessageStatus;
  /** 1-based position within the thread. */
  sequence: number;
  version: number;
  createdAt: string;
  /** Raw chain-of-thought transcript streamed before the answer, when the turn had one. */
  thought?: string;
  /** Milliseconds the <thought> phase ran. */
  thoughtMs?: number;
}

export interface AuditLogEntry {
  id: string;
  at: string;
  action: AuditAction;
  entity: 'thread' | 'message';
  entityId: string;
  threadId: string | null;
  version: number;
  detail: Record<string, string | number | boolean | null>;
}

/** Bounded operation log persisted alongside the snapshot for diagnostics. */
export interface WalEntry {
  seq: number;
  at: string;
  action: string;
  entityId: string;
  threadId: string | null;
}

/* -------------------------------------------------------------------------- */
/* API projections                                                            */
/* -------------------------------------------------------------------------- */

export interface ThreadSummary extends Omit<ServerThread, 'ownerId'> {
  messageCount: number;
  matchScore?: number;
  snippet?: string;
}

export interface ThreadPage {
  items: ThreadSummary[];
  nextCursor: string | null;
  hasMore: boolean;
  total: number;
  limit: number;
}

export type PublicServerMessage = Omit<ServerMessage, 'ownerId'>;

export interface ThreadDetail {
  thread: ThreadSummary;
  messages: PublicServerMessage[];
}

export interface ThreadWriteResult {
  thread: ThreadSummary;
  messages: PublicServerMessage[];
}

export interface DeleteThreadResult {
  deleted: true;
  threadId: string;
  messagesDeleted: number;
}

export interface AuditLogPage {
  items: AuditLogEntry[];
  total: number;
}

export interface DatabaseStats {
  schemaVersion: number;
  threads: number;
  messages: number;
  auditEntries: number;
  walEntries: number;
  indexes: { threads: number };
  persistence: { enabled: boolean; path: string | null; lastError: string | null };
}

/* -------------------------------------------------------------------------- */
/* Validation                                                                 */
/* -------------------------------------------------------------------------- */

export interface ValidationIssue {
  path: string;
  code: string;
  message: string;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; issues: ValidationIssue[] };

export type RepositoryErrorStatus = 400 | 404 | 409 | 422 | 500 | 503;

/** Error raised by the repository with an HTTP-ready status and code. */
export class RepositoryError extends Error {
  readonly status: RepositoryErrorStatus;
  readonly code: string;
  readonly details?: ValidationIssue[];

  constructor(
    status: RepositoryErrorStatus,
    code: string,
    message: string,
    details?: ValidationIssue[],
  ) {
    super(message);
    this.name = 'RepositoryError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function pushIssue(issues: ValidationIssue[], path: string, code: string, message: string): void {
  issues.push({ path, code, message });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface StringRule {
  max: number;
  trim?: boolean;
}

/** Validate a required string; returns null and records an issue when invalid. */
function validateString(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  rule: StringRule,
): string | null {
  if (value === undefined || value === null) {
    pushIssue(issues, path, 'required', `${path} is required.`);
    return null;
  }
  if (typeof value !== 'string') {
    pushIssue(issues, path, 'invalid_type', `${path} must be a string.`);
    return null;
  }
  if (value.length > rule.max) {
    pushIssue(issues, path, 'too_large', `${path} must be at most ${rule.max} characters.`);
    return null;
  }
  const normalized = rule.trim === false ? value : value.trim();
  if (normalized.length === 0) {
    pushIssue(issues, path, 'too_small', `${path} must not be empty.`);
    return null;
  }
  return normalized;
}

/** Validate an optional string; absent values return null without an issue. */
function validateOptionalString(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  rule: StringRule,
): string | null {
  if (value === undefined || value === null) return null;
  return validateString(value, path, issues, rule);
}

/** Elapsed thinking time in ms: bounded so a hostile payload cannot bloat rows. */
const MAX_THOUGHT_MS = 24 * 60 * 60 * 1000;

function validateThoughtDuration(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    pushIssue(issues, path, 'invalid_type', `${path} must be a non-negative number.`);
    return undefined;
  }
  if (value > MAX_THOUGHT_MS) {
    pushIssue(issues, path, 'too_large', `${path} must be at most ${MAX_THOUGHT_MS}.`);
    return undefined;
  }
  return value;
}

function validateEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
  issues: ValidationIssue[],
): T | null {
  if (value === undefined || value === null) {
    pushIssue(issues, path, 'required', `${path} is required.`);
    return null;
  }
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    pushIssue(issues, path, 'invalid_value', `${path} must be one of: ${allowed.join(', ')}.`);
    return null;
  }
  return value as T;
}

function validateOptionalEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
  issues: ValidationIssue[],
): T | null {
  if (value === undefined || value === null) return null;
  return validateEnum(value, allowed, path, issues);
}

function validateStringArray(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  rule: { maxItems: number; maxLength: number },
): string[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    pushIssue(issues, path, 'invalid_type', `${path} must be an array of strings.`);
    return null;
  }
  if (value.length > rule.maxItems) {
    pushIssue(issues, path, 'too_large', `${path} must contain at most ${rule.maxItems} items.`);
    return null;
  }
  const result: string[] = [];
  let valid = true;
  value.forEach((entry, index) => {
    const item = validateString(entry, `${path}[${index}]`, issues, { max: rule.maxLength });
    if (item === null) valid = false;
    else result.push(item);
  });
  return valid ? result : null;
}

export function normalizeServerModelId(value: string): ServerModelId | null {
  return SERVER_MODEL_ALIASES[value.trim().toLowerCase()] ?? null;
}

/** Historical reads are deliberately wider than new model selections. */
function isStoredServerModelId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= 128 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

/* -------------------------------------------------------------------------- */
/* Request payload parsing                                                    */
/* -------------------------------------------------------------------------- */

export interface MessageInput {
  role: ServerMessageRole;
  content: string;
  thoughts: string[];
  status: MessageStatus;
  /** Raw chain-of-thought transcript streamed before the answer, when the turn had one. */
  thought?: string;
  /** Milliseconds the <thought> phase ran. */
  thoughtMs?: number;
}

export interface BranchFromInput {
  threadId: string;
  fromMessageId: string | null;
  title: string | null;
}

export interface CreateThreadInput {
  title: string | null;
  group: ThreadGroup | null;
  modelId: ServerModelId | null;
  messages: MessageInput[];
  branchFrom: BranchFromInput | null;
}

export interface UpdateThreadInput {
  title: string | null;
  group: ThreadGroup | null;
  modelId: ServerModelId | null;
  messages: MessageInput[];
  expectedVersion: number | null;
}

export interface NormalizedThreadQuery {
  q: string;
  group: ThreadGroup | null;
  limit: number;
  cursor: string | null;
}

function validateMessageInput(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): MessageInput | null {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'invalid_type', `${path} must be an object.`);
    return null;
  }
  const before = issues.length;
  const role = validateEnum(value.role, MESSAGE_ROLES, `${path}.role`, issues);
  const content = validateString(value.content, `${path}.content`, issues, {
    max: MAX_MESSAGE_LENGTH,
    trim: false,
  });
  const thoughts =
    validateStringArray(value.thoughts, `${path}.thoughts`, issues, {
      maxItems: MAX_THOUGHTS,
      maxLength: MAX_THOUGHT_LENGTH,
    }) ?? [];
  const status =
    validateOptionalEnum(value.status, MESSAGE_STATUSES, `${path}.status`, issues) ?? 'complete';
  // Optional raw chain-of-thought fields: bounded like the answer itself, and
  // an empty transcript is treated as absent rather than invalid.
  const thought =
    value.thought === undefined || value.thought === null || value.thought === ''
      ? undefined
      : (validateOptionalString(value.thought, `${path}.thought`, issues, {
          max: MAX_MESSAGE_LENGTH,
          trim: false,
        }) ?? undefined);
  const thoughtMs = validateThoughtDuration(value.thoughtMs, `${path}.thoughtMs`, issues);
  if (issues.length > before || role === null || content === null) return null;
  return {
    role,
    content,
    thoughts,
    status,
    ...(thought === undefined ? {} : { thought }),
    ...(thoughtMs === undefined ? {} : { thoughtMs }),
  };
}

function validateMessageList(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  options: { required: boolean },
): MessageInput[] {
  if (value === undefined || value === null) {
    if (options.required) pushIssue(issues, path, 'too_small', `${path} must not be empty.`);
    return [];
  }
  if (!Array.isArray(value)) {
    pushIssue(issues, path, 'invalid_type', `${path} must be an array.`);
    return [];
  }
  if (options.required && value.length === 0) {
    pushIssue(issues, path, 'too_small', `${path} must not be empty.`);
    return [];
  }
  if (value.length > MAX_MESSAGES_PER_REQUEST) {
    pushIssue(
      issues,
      path,
      'too_large',
      `${path} must contain at most ${MAX_MESSAGES_PER_REQUEST} messages.`,
    );
    return [];
  }
  const messages: MessageInput[] = [];
  value.forEach((entry, index) => {
    const message = validateMessageInput(entry, `${path}[${index}]`, issues);
    if (message) messages.push(message);
  });
  return messages;
}

function validateExpectedVersion(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    pushIssue(issues, path, 'invalid_value', `${path} must be a positive integer.`);
    return null;
  }
  return value;
}

/** Validate an untrusted `POST /api/threads` payload. */
export function parseCreateThreadInput(payload: unknown): ValidationResult<CreateThreadInput> {
  if (!isRecord(payload)) {
    return {
      ok: false,
      issues: [{ path: '', code: 'invalid_type', message: 'Request body must be a JSON object.' }],
    };
  }
  const issues: ValidationIssue[] = [];
  const title = validateOptionalString(payload.title, 'title', issues, { max: MAX_TITLE_LENGTH });
  const group = validateOptionalEnum(payload.group, THREAD_GROUPS, 'group', issues);
  const modelIdValue = validateOptionalString(payload.modelId, 'modelId', issues, { max: 60 });
  const modelId = modelIdValue === null ? null : normalizeServerModelId(modelIdValue);
  if (modelIdValue !== null && modelId === null) {
    pushIssue(
      issues,
      'modelId',
      'invalid_value',
      `modelId must be a current catalog ID or kavora, kavora-pro, kavora-light (or pro/light).`,
    );
  }
  const messages = validateMessageList(payload.messages, 'messages', issues, { required: false });
  let branchFrom: BranchFromInput | null = null;
  if (payload.branchFrom !== undefined) {
    if (!isRecord(payload.branchFrom)) {
      pushIssue(issues, 'branchFrom', 'invalid_type', 'branchFrom must be an object.');
    } else {
      const branch = payload.branchFrom;
      const threadId = validateString(branch.threadId, 'branchFrom.threadId', issues, {
        max: MAX_ID_LENGTH,
      });
      const fromMessageId = validateOptionalString(
        branch.fromMessageId,
        'branchFrom.fromMessageId',
        issues,
        { max: MAX_ID_LENGTH },
      );
      const branchTitle = validateOptionalString(branch.title, 'branchFrom.title', issues, {
        max: MAX_TITLE_LENGTH,
      });
      if (threadId !== null) branchFrom = { threadId, fromMessageId, title: branchTitle };
    }
    if (messages.length > 0) {
      pushIssue(
        issues,
        'messages',
        'conflicting_fields',
        'A branched thread copies its source messages; do not send messages with branchFrom.',
      );
    }
  }
  if (branchFrom === null && title === null) {
    pushIssue(issues, 'title', 'required', 'title is required when creating a thread.');
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: { title, group, modelId, messages, branchFrom } };
}

/** Validate an untrusted `PATCH /api/threads/[id]` payload. */
export function parseUpdateThreadInput(payload: unknown): ValidationResult<UpdateThreadInput> {
  if (!isRecord(payload)) {
    return {
      ok: false,
      issues: [{ path: '', code: 'invalid_type', message: 'Request body must be a JSON object.' }],
    };
  }
  const issues: ValidationIssue[] = [];
  const title = validateOptionalString(payload.title, 'title', issues, { max: MAX_TITLE_LENGTH });
  const group = validateOptionalEnum(payload.group, THREAD_GROUPS, 'group', issues);
  const modelIdValue = validateOptionalString(payload.modelId, 'modelId', issues, { max: 60 });
  const modelId = modelIdValue === null ? null : normalizeServerModelId(modelIdValue);
  if (modelIdValue !== null && modelId === null) {
    pushIssue(
      issues,
      'modelId',
      'invalid_value',
      'modelId must be a current catalog ID or kavora, kavora-pro, kavora-light (or pro/light).',
    );
  }
  const single =
    payload.message === undefined ? null : validateMessageInput(payload.message, 'message', issues);
  const many =
    payload.messages === undefined
      ? null
      : validateMessageList(payload.messages, 'messages', issues, { required: true });
  if (single !== null && many !== null) {
    pushIssue(
      issues,
      'messages',
      'conflicting_fields',
      'Send either message or messages, not both.',
    );
    if (issues.length > 0) return { ok: false, issues };
  }
  const messages = [...(single ? [single] : []), ...(many ?? [])].slice(
    0,
    MAX_MESSAGES_PER_REQUEST,
  );
  const expectedVersion = validateExpectedVersion(
    payload.expectedVersion,
    'expectedVersion',
    issues,
  );
  const hasMutation =
    title !== null || group !== null || modelId !== null || single !== null || many !== null;
  const hasMessageField = payload.message !== undefined || payload.messages !== undefined;
  if (!hasMutation && !hasMessageField) {
    pushIssue(
      issues,
      '',
      'empty_patch',
      'Provide at least one of title, group, modelId, message, or messages.',
    );
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: { title, group, modelId, messages, expectedVersion } };
}

function parseLimitParam(raw: string | null, issues: ValidationIssue[]): number {
  if (raw === null || raw.trim().length === 0) return DEFAULT_PAGE_SIZE;
  if (!/^\d+$/.test(raw.trim())) {
    pushIssue(issues, 'limit', 'invalid_value', 'limit must be a positive integer.');
    return DEFAULT_PAGE_SIZE;
  }
  const limit = Number.parseInt(raw, 10);
  if (limit < 1 || limit > MAX_PAGE_SIZE) {
    pushIssue(issues, 'limit', 'out_of_range', `limit must be between 1 and ${MAX_PAGE_SIZE}.`);
    return DEFAULT_PAGE_SIZE;
  }
  return limit;
}

function parseCursorParam(raw: string | null, issues: ValidationIssue[]): string | null {
  if (raw === null) return null;
  if (raw.length === 0 || raw.length > 4_096) {
    pushIssue(issues, 'cursor', 'invalid_value', 'cursor must be a non-empty opaque string.');
    return null;
  }
  return raw;
}

function parseSearchParam(raw: string | null, issues: ValidationIssue[]): string {
  if (raw === null) return '';
  const trimmed = raw.trim();
  if (trimmed.length > MAX_QUERY_LENGTH) {
    pushIssue(issues, 'q', 'too_large', `q must be at most ${MAX_QUERY_LENGTH} characters.`);
    return '';
  }
  return trimmed;
}

function parseGroupParam(raw: string | null, issues: ValidationIssue[]): ThreadGroup | null {
  if (raw === null) return null;
  const group = THREAD_GROUP_LOOKUP.get(raw.trim().toLowerCase());
  if (!group) {
    pushIssue(
      issues,
      'group',
      'invalid_value',
      `group must be one of: ${THREAD_GROUPS.join(', ')}.`,
    );
    return null;
  }
  return group;
}

/** Validate `GET /api/threads` query parameters. */
export function parseThreadQuery(params: URLSearchParams): ValidationResult<NormalizedThreadQuery> {
  const issues: ValidationIssue[] = [];
  const q = parseSearchParam(params.get('q'), issues);
  const group = parseGroupParam(params.get('group'), issues);
  const limit = parseLimitParam(params.get('limit'), issues);
  const cursor = parseCursorParam(params.get('cursor'), issues);
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: { q, group, limit, cursor } };
}

/* -------------------------------------------------------------------------- */
/* Full-text search                                                           */
/* -------------------------------------------------------------------------- */

const TOKEN_PATTERN = /[\p{L}\p{N}_]+/gu;

/** Lowercased word tokens; single-character tokens are noise for this corpus. */
export function tokenizeText(text: string): string[] {
  if (!text) return [];
  return (text.toLowerCase().match(TOKEN_PATTERN) ?? []).filter((token) => token.length > 1);
}

interface SearchHit {
  id: string;
  score: number;
  matchedTerms: number;
}

/**
 * Small inverted index with TF-IDF scoring. It is derived state: rebuilt from
 * the committed snapshot after every transaction so a rolled-back mutation can
 * never leave stale search results behind.
 */
class InvertedIndex {
  private readonly documents = new Map<string, Map<string, number>>();
  private readonly ownerByDocument = new Map<string, string>();
  private readonly postings = new Map<string, Set<string>>();

  get size(): number {
    return this.documents.size;
  }

  clear(): void {
    this.documents.clear();
    this.ownerByDocument.clear();
    this.postings.clear();
  }

  setDocument(id: string, text: string, ownerId: string): void {
    this.deleteDocument(id);
    const frequencies = new Map<string, number>();
    for (const token of tokenizeText(text)) {
      frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
    }
    this.documents.set(id, frequencies);
    this.ownerByDocument.set(id, ownerId);
    for (const token of frequencies.keys()) {
      let posting = this.postings.get(token);
      if (!posting) {
        posting = new Set<string>();
        this.postings.set(token, posting);
      }
      posting.add(id);
    }
  }

  deleteDocument(id: string): void {
    const frequencies = this.documents.get(id);
    if (!frequencies) return;
    for (const token of frequencies.keys()) {
      const posting = this.postings.get(token);
      if (!posting) continue;
      posting.delete(id);
      if (posting.size === 0) this.postings.delete(token);
    }
    this.documents.delete(id);
    this.ownerByDocument.delete(id);
  }

  search(query: string, ownerId: string): Map<string, SearchHit> {
    const terms = [...new Set(tokenizeText(query))];
    const hits = new Map<string, SearchHit>();
    if (terms.length === 0) return hits;
    const ownedDocuments = [...this.documents.keys()].filter(
      (id) => this.ownerByDocument.get(id) === ownerId,
    );
    const documentCount = Math.max(1, ownedDocuments.length);
    const matched = new Map<string, number>();
    for (const term of terms) {
      const posting = this.postings.get(term);
      if (!posting) continue;
      const ownedPosting = [...posting].filter((id) => this.ownerByDocument.get(id) === ownerId);
      if (ownedPosting.length === 0) continue;
      const inverseDocumentFrequency = Math.log(1 + documentCount / ownedPosting.length);
      for (const id of ownedPosting) {
        const frequency = this.documents.get(id)?.get(term) ?? 0;
        const hit = hits.get(id) ?? { id, score: 0, matchedTerms: 0 };
        hit.score += (1 + Math.log(frequency)) * inverseDocumentFrequency;
        hit.matchedTerms += 1;
        hits.set(id, hit);
        matched.set(id, (matched.get(id) ?? 0) + 1);
      }
    }
    // AND semantics: a document must contain every query term. Ranked search
    // over partial matches would surface rows the user did not ask for.
    for (const [id, count] of matched) {
      if (count < terms.length) hits.delete(id);
    }
    return hits;
  }
}

/** Build a short excerpt around the first matching term. */
export function buildSearchSnippet(
  text: string,
  terms: readonly string[],
  maxLength = 160,
): string {
  // Split/join keeps this linear; `\s+` backtracks pathologically on long code.
  const normalized = text.split(/\s/).filter(Boolean).join(' ');
  if (!normalized) return '';
  const lower = normalized.toLowerCase();
  let index = -1;
  for (const term of terms) {
    const found = lower.indexOf(term);
    if (found >= 0 && (index < 0 || found < index)) index = found;
  }
  if (index < 0) return normalized.slice(0, maxLength);
  const start = Math.max(0, index - 40);
  const end = Math.min(normalized.length, start + maxLength);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < normalized.length ? '…' : '';
  return `${prefix}${normalized.slice(start, end)}${suffix}`;
}

/* -------------------------------------------------------------------------- */
/* Cursor pagination                                                          */
/* -------------------------------------------------------------------------- */

interface PageCursor {
  v: 1;
  sig: string;
  updatedAt: string;
  id: string;
}

function encodePageCursor(cursor: PageCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodePageCursor(raw: string, signature: string): PageCursor {
  const invalid = (): never => {
    throw new RepositoryError(
      400,
      'INVALID_CURSOR',
      'The cursor is invalid or does not match the current filters.',
    );
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return invalid();
  }
  if (!isRecord(parsed) || parsed.v !== 1 || parsed.sig !== signature) return invalid();
  const { updatedAt, id } = parsed;
  if (
    typeof updatedAt !== 'string' ||
    !Number.isFinite(Date.parse(updatedAt)) ||
    typeof id !== 'string' ||
    id.length === 0
  ) {
    return invalid();
  }
  return { v: 1, sig: signature, updatedAt, id };
}

function compareByRecency(
  a: { updatedAt: string; id: string },
  b: { updatedAt: string; id: string },
): number {
  const byTime = b.updatedAt.localeCompare(a.updatedAt);
  return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
}

function isAfterCursor(item: { updatedAt: string; id: string }, cursor: PageCursor): boolean {
  if (item.updatedAt !== cursor.updatedAt) return item.updatedAt < cursor.updatedAt;
  return item.id > cursor.id;
}

interface Page<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
  total: number;
}

function paginate<T extends { id: string; updatedAt: string }>(
  items: readonly T[],
  limit: number,
  cursor: string | null,
  signature: string,
): Page<T> {
  const sorted = [...items].sort(compareByRecency);
  const total = sorted.length;
  let start = 0;
  if (cursor) {
    const point = decodePageCursor(cursor, signature);
    const index = sorted.findIndex((item) => isAfterCursor(item, point));
    start = index < 0 ? sorted.length : index;
  }
  const window = sorted.slice(start, start + limit);
  const hasMore = start + window.length < sorted.length;
  const last = window.at(-1);
  const nextCursor =
    hasMore && last
      ? encodePageCursor({ v: 1, sig: signature, updatedAt: last.updatedAt, id: last.id })
      : null;
  return { items: window, nextCursor, hasMore, total };
}

/* -------------------------------------------------------------------------- */
/* Persisted document validation                                              */
/* -------------------------------------------------------------------------- */

interface DatabaseState {
  schemaVersion: number;
  threads: Record<string, ServerThread>;
  messages: Record<string, ServerMessage>;
  messageOrder: Record<string, string[]>;
  auditLog: AuditLogEntry[];
  wal: WalEntry[];
  meta: { createdAt: string; updatedAt: string; transaction: number };
}

interface PersistedDocument {
  schemaVersion: number;
  persistedAt: string;
  state: DatabaseState;
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isServerThread(value: unknown): value is ServerThread {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.ownerId === 'string' &&
    value.ownerId.length > 0 &&
    typeof value.title === 'string' &&
    THREAD_GROUPS.includes(value.group as ThreadGroup) &&
    isStoredServerModelId(value.modelId) &&
    typeof value.version === 'number' &&
    Number.isInteger(value.version) &&
    value.version >= 1 &&
    isIsoTimestamp(value.createdAt) &&
    isIsoTimestamp(value.updatedAt) &&
    (value.branchedFrom === null ||
      (isRecord(value.branchedFrom) &&
        typeof value.branchedFrom.threadId === 'string' &&
        (value.branchedFrom.messageId === null ||
          typeof value.branchedFrom.messageId === 'string')))
  );
}

function isServerMessage(value: unknown): value is ServerMessage {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.ownerId === 'string' &&
    value.ownerId.length > 0 &&
    typeof value.threadId === 'string' &&
    (value.modelId === undefined || isStoredServerModelId(value.modelId)) &&
    MESSAGE_ROLES.includes(value.role as ServerMessageRole) &&
    typeof value.content === 'string' &&
    Array.isArray(value.thoughts) &&
    value.thoughts.every((thought) => typeof thought === 'string') &&
    MESSAGE_STATUSES.includes(value.status as MessageStatus) &&
    typeof value.sequence === 'number' &&
    Number.isInteger(value.sequence) &&
    value.sequence >= 1 &&
    typeof value.version === 'number' &&
    Number.isInteger(value.version) &&
    value.version >= 1 &&
    isIsoTimestamp(value.createdAt) &&
    (value.thought === undefined || typeof value.thought === 'string') &&
    (value.thoughtMs === undefined ||
      (typeof value.thoughtMs === 'number' && Number.isFinite(value.thoughtMs)))
  );
}

function isAuditLogEntry(value: unknown): value is AuditLogEntry {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    isIsoTimestamp(value.at) &&
    AUDIT_ACTIONS.includes(value.action as AuditAction) &&
    ['thread', 'message'].includes(value.entity as string) &&
    typeof value.entityId === 'string' &&
    (value.threadId === null || typeof value.threadId === 'string') &&
    typeof value.version === 'number' &&
    typeof value.detail === 'object' &&
    value.detail !== null
  );
}

function isWalEntry(value: unknown): value is WalEntry {
  if (!isRecord(value)) return false;
  return (
    typeof value.seq === 'number' &&
    Number.isInteger(value.seq) &&
    value.seq >= 1 &&
    isIsoTimestamp(value.at) &&
    typeof value.action === 'string' &&
    typeof value.entityId === 'string' &&
    (value.threadId === null || typeof value.threadId === 'string')
  );
}

function isDatabaseState(value: unknown): value is DatabaseState {
  if (!isRecord(value)) return false;
  if (value.schemaVersion !== REPOSITORY_SCHEMA_VERSION) return false;
  // Legacy in-memory documents persisted before the Artifact feature was
  // removed still carry an `artifacts` record. It is ignored, never read, and
  // never written back.
  if (!isRecord(value.threads) || !isRecord(value.messages)) {
    return false;
  }
  if (!isRecord(value.messageOrder)) return false;
  if (!Array.isArray(value.auditLog) || !Array.isArray(value.wal)) return false;
  if (!isRecord(value.meta) || !isIsoTimestamp(value.meta.createdAt)) return false;
  if (!isIsoTimestamp(value.meta.updatedAt)) return false;
  if (typeof value.meta.transaction !== 'number') return false;

  const threads: ServerThread[] = [];
  for (const thread of Object.values(value.threads)) {
    if (!isServerThread(thread)) return false;
    threads.push(thread);
  }
  const threadIds = new Set(threads.map((thread) => thread.id));
  const threadsById = new Map(threads.map((thread) => [thread.id, thread]));
  const messages: ServerMessage[] = [];
  for (const message of Object.values(value.messages)) {
    if (!isServerMessage(message)) return false;
    messages.push(message);
  }
  const messagesById = new Map(messages.map((message) => [message.id, message]));

  for (const message of messages) {
    const thread = threadsById.get(message.threadId);
    if (!thread || thread.ownerId !== message.ownerId) return false;
  }
  const orderEntries = Object.entries(value.messageOrder);
  if (orderEntries.length !== threadIds.size) return false;
  for (const [threadId, order] of orderEntries) {
    const thread = threadsById.get(threadId);
    if (!thread || !Array.isArray(order)) return false;
    if (
      !order.every((id) => {
        const message = typeof id === 'string' ? messagesById.get(id) : undefined;
        return message?.threadId === threadId && message.ownerId === thread.ownerId;
      })
    ) {
      return false;
    }
    if (new Set(order).size !== order.length) return false;
  }
  const auditLog: AuditLogEntry[] = [];
  for (const entry of value.auditLog) {
    if (!isAuditLogEntry(entry)) return false;
    auditLog.push(entry);
  }
  const wal: WalEntry[] = [];
  for (const entry of value.wal) {
    if (!isWalEntry(entry)) return false;
    wal.push(entry);
  }
  // Duplicate audit ids would corrupt the append-only log contract.
  if (hasDuplicateIds(auditLog)) return false;
  if (auditLog.length > MAX_AUDIT_ENTRIES || wal.length > MAX_WAL_ENTRIES) return false;
  return true;
}

/** True when two rows share an id, which strict persisted documents never allow. */
function hasDuplicateIds(entries: readonly { id: string }[]): boolean {
  return new Set(entries.map((entry) => entry.id)).size !== entries.length;
}

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

interface DraftMutations {
  changed: boolean;
}

export interface RepositoryOptions {
  /** Absolute path for JSON persistence, or null to stay in memory only. */
  persistPath?: string | null;
  /** Injectable clock (epoch milliseconds) so tests can control ordering. */
  now?: () => number;
}

function createEmptyState(timestamp: string): DatabaseState {
  return {
    schemaVersion: REPOSITORY_SCHEMA_VERSION,
    threads: {},
    messages: {},
    messageOrder: {},
    auditLog: [],
    wal: [],
    meta: { createdAt: timestamp, updatedAt: timestamp, transaction: 0 },
  };
}

function defaultPersistPath(): string | null {
  if (process.env.KAVORA_DB_DISABLE_PERSISTENCE === '1') return null;
  if (process.env.NODE_ENV !== 'development') return null;
  const configuredPath = process.env.KAVORA_DB_PATH?.trim();
  return configuredPath ? configuredPath : null;
}

function cloneState(state: DatabaseState): DatabaseState {
  if (typeof structuredClone === 'function') return structuredClone(state);
  return JSON.parse(JSON.stringify(state)) as DatabaseState;
}

function cloneStateForEmptyThread(state: DatabaseState): DatabaseState {
  // This transaction adds only thread/order entries, metadata, and log entries.
  return {
    ...state,
    threads: { ...state.threads },
    messageOrder: { ...state.messageOrder },
    auditLog: [...state.auditLog],
    wal: [...state.wal],
    meta: { ...state.meta },
  };
}

const LOCAL_REPOSITORY_OWNER_ID = 'local-owner-for-tests-and-dev';

function resolveOwnerId(ownerId: string | undefined): string {
  if (ownerId !== undefined) {
    const normalized = ownerId.trim();
    if (normalized.length > 0 && normalized.length <= MAX_ID_LENGTH) return normalized;
  }
  if (process.env.NODE_ENV !== 'production') return LOCAL_REPOSITORY_OWNER_ID;
  throw new RepositoryError(503, 'OWNER_REQUIRED', 'An owner identity is required.');
}

function withoutOwner<T extends { ownerId: string }>(record: T): Omit<T, 'ownerId'> {
  const { ownerId: ignoredOwnerId, ...publicRecord } = record;
  void ignoredOwnerId;
  return publicRecord;
}

export class ServerDatabase {
  private state: DatabaseState;
  private readonly persistPath: string | null;
  private readonly now: () => number;
  private lastPersistenceError: string | null = null;
  private readonly threadIndex = new InvertedIndex();
  /** Derived counters, refreshed by `reindex()` on every commit. */
  private readonly messageCountByThread = new Map<string, number>();

  constructor(options: RepositoryOptions = {}) {
    this.persistPath =
      options.persistPath === undefined ? defaultPersistPath() : options.persistPath;
    this.now = options.now ?? Date.now;
    this.state = createEmptyState(this.nowIso());
    this.load();
    this.reindex();
  }

  /* ------------------------------ lifecycle ------------------------------- */

  /** Clear all rows and remove any persisted document. */
  reset(): void {
    if (this.persistPath && existsSync(this.persistPath)) {
      try {
        unlinkSync(this.persistPath);
      } catch (error) {
        this.lastPersistenceError = describeFsError(error);
        throw new RepositoryError(
          503,
          'PERSISTENCE_FAILED',
          'The database could not update persistent storage.',
        );
      }
    }
    this.state = createEmptyState(this.nowIso());
    this.lastPersistenceError = null;
    this.reindex();
  }

  stats(): DatabaseStats {
    return {
      schemaVersion: REPOSITORY_SCHEMA_VERSION,
      threads: Object.keys(this.state.threads).length,
      messages: Object.keys(this.state.messages).length,
      auditEntries: this.state.auditLog.length,
      walEntries: this.state.wal.length,
      indexes: { threads: this.threadIndex.size },
      persistence: {
        enabled: this.persistPath !== null,
        path: this.persistPath,
        lastError: this.lastPersistenceError,
      },
    };
  }

  /** Load validated rows from PostgREST and rebuild derived indexes locally. */
  loadRepositoryRecords(
    records: {
      threads: unknown[];
      messages: unknown[];
    },
    ownerId: string,
  ): void {
    if (!Array.isArray(records.threads) || !Array.isArray(records.messages)) {
      throw new RepositoryError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Persistent storage is unavailable.',
      );
    }

    const timestamp = this.nowIso();
    const state = createEmptyState(timestamp);
    state.threads = Object.create(null) as Record<string, ServerThread>;
    state.messages = Object.create(null) as Record<string, ServerMessage>;
    state.messageOrder = Object.create(null) as Record<string, string[]>;

    for (const value of records.threads) {
      if (!isServerThread(value) || value.ownerId !== ownerId || state.threads[value.id]) {
        throw new RepositoryError(
          503,
          'PERSISTENCE_UNAVAILABLE',
          'Persistent storage is unavailable.',
        );
      }
      state.threads[value.id] = value;
      state.messageOrder[value.id] = [];
    }
    for (const value of records.messages) {
      if (!isServerMessage(value) || value.ownerId !== ownerId || state.messages[value.id]) {
        throw new RepositoryError(
          503,
          'PERSISTENCE_UNAVAILABLE',
          'Persistent storage is unavailable.',
        );
      }
      state.messages[value.id] = value;
      state.messageOrder[value.threadId]?.push(value.id);
    }
    for (const order of Object.values(state.messageOrder)) {
      order.sort((left, right) => {
        const a = state.messages[left];
        const b = state.messages[right];
        return a.sequence - b.sequence || a.id.localeCompare(b.id);
      });
    }
    if (!isDatabaseState(state)) {
      throw new RepositoryError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Persistent storage is unavailable.',
      );
    }
    this.state = state;
    this.lastPersistenceError = null;
    this.reindex();
  }

  /** Return the persisted domain rows; audit and search indexes are derived. */
  exportRepositoryRecords(): {
    threads: ServerThread[];
    messages: ServerMessage[];
  } {
    return {
      threads: Object.values(this.state.threads),
      messages: Object.values(this.state.messages),
    };
  }

  /* ------------------------------- threads -------------------------------- */

  createThread(input: CreateThreadInput): ThreadWriteResult;
  createThread(ownerId: string, input: CreateThreadInput): ThreadWriteResult;
  createThread(
    ownerOrInput: string | CreateThreadInput,
    maybeInput?: CreateThreadInput,
  ): ThreadWriteResult {
    const ownerId = resolveOwnerId(typeof ownerOrInput === 'string' ? ownerOrInput : undefined);
    const input = typeof ownerOrInput === 'string' ? maybeInput : ownerOrInput;
    if (!input) throw new RepositoryError(400, 'INVALID_INPUT', 'Thread input is required.');
    if (
      Object.values(this.state.threads).filter((thread) => thread.ownerId === ownerId).length >=
      MAX_THREADS
    ) {
      throw new RepositoryError(400, 'CAPACITY_EXCEEDED', 'The thread limit has been reached.');
    }
    if (!input.branchFrom && input.messages.length === 0) {
      return this.createEmptyThread(input, ownerId);
    }
    return this.transaction((draft) => {
      const timestamp = this.nowIso();
      draft.changed = true;
      let thread: ServerThread;
      let messages: ServerMessage[] = [];
      // Fix the clock for the whole write so `createdAt` and `updatedAt` agree
      // even when the transaction spans several real milliseconds.
      this.clockOverride = timestamp;

      if (input.branchFrom) {
        // Hide cross-owner source ids as not found before validating message ids.
        this.requireThread(input.branchFrom.threadId, ownerId);
        // Validate the branch point before any row is written so a bad request
        // leaves the transaction completely empty. An existing message owned
        // by someone else is indistinguishable from a missing id to this owner.
        const branchMessageId = input.branchFrom.fromMessageId;
        const branchMessage = branchMessageId ? this.state.messages[branchMessageId] : null;
        if (branchMessage && branchMessage.ownerId !== ownerId) {
          throw new RepositoryError(404, 'MESSAGE_NOT_FOUND', 'The message was not found.');
        }
        const sourceMessages = this.messagesFor(input.branchFrom.threadId, ownerId);
        const cut = this.branchCutIndex(sourceMessages, input.branchFrom.fromMessageId);
        thread = this.buildBranchThread(input, timestamp, ownerId);
        this.state.threads[thread.id] = thread;
        this.state.messageOrder[thread.id] = [];
        this.appendAudit(
          'thread.branch',
          'thread',
          thread.id,
          thread.id,
          {
            sourceThreadId: input.branchFrom.threadId,
            sourceMessageId: input.branchFrom.fromMessageId,
            messagesCopied: cut,
          },
          thread.version,
        );
        const copied = sourceMessages.slice(0, cut).map<MessageInput>((message) => ({
          role: message.role,
          content: message.content,
          thoughts: [...message.thoughts],
          status: message.status,
          ...(message.thought === undefined ? {} : { thought: message.thought }),
          ...(message.thoughtMs === undefined ? {} : { thoughtMs: message.thoughtMs }),
        }));
        messages = this.appendMessagesToThread(thread, copied, ownerId);
      } else {
        if (!input.title) {
          throw new RepositoryError(400, 'MISSING_TITLE', 'A thread title is required.');
        }
        thread = {
          id: randomUUID(),
          ownerId,
          title: input.title,
          group: input.group ?? 'Today',
          modelId: input.modelId ?? DEFAULT_AUTOMATIC_MODEL_ID,
          version: 1,
          createdAt: timestamp,
          updatedAt: timestamp,
          branchedFrom: null,
        };
        this.state.threads[thread.id] = thread;
        this.state.messageOrder[thread.id] = [];
        this.appendAudit(
          'thread.create',
          'thread',
          thread.id,
          thread.id,
          {
            title: thread.title,
            group: thread.group,
          },
          thread.version,
        );
        if (input.messages.length > 0) {
          messages = this.appendMessagesToThread(thread, input.messages, ownerId);
        }
      }

      this.recordOperation('thread.create', thread.id, thread.id);
      return {
        thread: this.summarizeThread(thread),
        messages: messages.map(withoutOwner),
      };
    });
  }

  private createEmptyThread(input: CreateThreadInput, ownerId: string): ThreadWriteResult {
    const title = input.title;
    if (!title) {
      throw new RepositoryError(400, 'MISSING_TITLE', 'A thread title is required.');
    }
    let createdThread: ServerThread | null = null;
    return this.transaction(
      (draft) => {
        const timestamp = this.nowIso();
        draft.changed = true;
        this.clockOverride = timestamp;
        const thread: ServerThread = {
          id: randomUUID(),
          ownerId,
          title,
          group: input.group ?? 'Today',
          modelId: input.modelId ?? DEFAULT_AUTOMATIC_MODEL_ID,
          version: 1,
          createdAt: timestamp,
          updatedAt: timestamp,
          branchedFrom: null,
        };
        createdThread = thread;
        this.state.threads[thread.id] = thread;
        this.state.messageOrder[thread.id] = [];
        this.appendAudit(
          'thread.create',
          'thread',
          thread.id,
          thread.id,
          { title: thread.title, group: thread.group },
          thread.version,
        );
        this.recordOperation('thread.create', thread.id, thread.id);
        return { thread: this.summarizeThread(thread), messages: [] };
      },
      {
        clone: cloneStateForEmptyThread,
        reindex: () => {
          if (!createdThread) {
            throw new Error('Empty-thread transaction did not create a thread.');
          }
          this.threadIndex.setDocument(
            createdThread.id,
            [createdThread.title, createdThread.group].join('\n'),
            createdThread.ownerId,
          );
          this.messageCountByThread.set(createdThread.id, 0);
        },
      },
    );
  }

  listThreads(query: NormalizedThreadQuery): ThreadPage;
  listThreads(ownerId: string, query: NormalizedThreadQuery): ThreadPage;
  listThreads(
    ownerOrQuery: string | NormalizedThreadQuery,
    maybeQuery?: NormalizedThreadQuery,
  ): ThreadPage {
    const ownerId = resolveOwnerId(typeof ownerOrQuery === 'string' ? ownerOrQuery : undefined);
    const query = typeof ownerOrQuery === 'string' ? maybeQuery : ownerOrQuery;
    if (!query) throw new RepositoryError(400, 'INVALID_QUERY', 'Thread query is required.');
    const terms = tokenizeText(query.q);
    const hits = terms.length > 0 ? this.threadIndex.search(query.q, ownerId) : null;
    let threads = Object.values(this.state.threads).filter((thread) => thread.ownerId === ownerId);
    if (query.group) threads = threads.filter((thread) => thread.group === query.group);
    if (hits) threads = threads.filter((thread) => hits.has(thread.id));
    const summaries = threads.map((thread) =>
      this.summarizeThread(thread, hits?.get(thread.id), terms),
    );
    const signature = `threads|${ownerId}|${query.q}|${query.group ?? ''}`;
    const page = paginate(summaries, query.limit, query.cursor, signature);
    return { ...page, limit: query.limit };
  }

  getThreadDetail(threadId: string): ThreadDetail;
  getThreadDetail(ownerId: string, threadId: string): ThreadDetail;
  getThreadDetail(ownerOrThreadId: string, maybeThreadId?: string): ThreadDetail {
    const ownerId = resolveOwnerId(maybeThreadId === undefined ? undefined : ownerOrThreadId);
    const threadId = maybeThreadId ?? ownerOrThreadId;
    const thread = this.requireThread(threadId, ownerId);
    const messages = this.messagesFor(threadId, ownerId);
    return {
      thread: this.summarizeThread(thread),
      messages: messages.map(withoutOwner),
    };
  }

  updateThread(threadId: string, patch: UpdateThreadInput): ThreadWriteResult;
  updateThread(ownerId: string, threadId: string, patch: UpdateThreadInput): ThreadWriteResult;
  updateThread(
    ownerOrThreadId: string,
    threadIdOrPatch: string | UpdateThreadInput,
    maybePatch?: UpdateThreadInput,
  ): ThreadWriteResult {
    const hasOwner = maybePatch !== undefined;
    const ownerId = resolveOwnerId(hasOwner ? ownerOrThreadId : undefined);
    const threadId = hasOwner ? (threadIdOrPatch as string) : ownerOrThreadId;
    const patch = hasOwner ? maybePatch : (threadIdOrPatch as UpdateThreadInput);
    if (!patch) throw new RepositoryError(400, 'INVALID_INPUT', 'Thread patch is required.');
    return this.transaction((draft) => {
      const thread = this.requireThread(threadId, ownerId);
      if (patch.expectedVersion !== null && patch.expectedVersion !== thread.version) {
        throw new RepositoryError(
          409,
          'VERSION_CONFLICT',
          `Thread ${threadId} is at version ${thread.version}, not ${patch.expectedVersion}.`,
        );
      }
      this.clockOverride = this.nowIso();
      const changedFields: string[] = [];
      if (patch.title !== null) {
        thread.title = patch.title;
        changedFields.push('title');
      }
      if (patch.group !== null) {
        thread.group = patch.group;
        changedFields.push('group');
      }
      if (patch.modelId !== null) {
        thread.modelId = patch.modelId;
        changedFields.push('modelId');
      }
      let messages: ServerMessage[] = [];
      const appendedAt = this.nowIso();
      if (patch.messages.length > 0) {
        // Pin the clock so the thread header and its new turns agree even if the
        // transaction spans more than one millisecond.
        this.clockOverride = appendedAt;
        const currentCount = this.messagesFor(threadId, ownerId).length;
        if (currentCount + patch.messages.length > MAX_MESSAGES_PER_THREAD) {
          throw new RepositoryError(
            400,
            'CAPACITY_EXCEEDED',
            `A thread may contain at most ${MAX_MESSAGES_PER_THREAD} messages.`,
          );
        }
        messages = this.appendMessagesToThread(thread, patch.messages, ownerId);
        changedFields.push('messages');
      }
      if (changedFields.length === 0) {
        throw new RepositoryError(400, 'EMPTY_PATCH', 'No thread fields were provided to update.');
      }
      draft.changed = true;
      thread.version += 1;
      thread.updatedAt = messages.length > 0 ? appendedAt : this.nowIso();
      this.appendAudit(
        'thread.update',
        'thread',
        thread.id,
        thread.id,
        {
          fields: changedFields.join(','),
          messagesAppended: messages.length,
        },
        thread.version,
      );
      this.recordOperation('thread.update', thread.id, thread.id);
      return {
        thread: this.summarizeThread(thread),
        messages: messages.map(withoutOwner),
      };
    });
  }

  deleteThread(threadId: string): DeleteThreadResult;
  deleteThread(ownerId: string, threadId: string): DeleteThreadResult;
  deleteThread(ownerOrThreadId: string, maybeThreadId?: string): DeleteThreadResult {
    const ownerId = resolveOwnerId(maybeThreadId === undefined ? undefined : ownerOrThreadId);
    const threadId = maybeThreadId ?? ownerOrThreadId;
    return this.transaction((draft) => {
      const thread = this.requireThread(threadId, ownerId);
      draft.changed = true;
      const messages = this.messagesFor(threadId, ownerId);
      for (const message of messages) {
        delete this.state.messages[message.id];
      }
      delete this.state.messageOrder[threadId];
      delete this.state.threads[threadId];
      this.appendAudit(
        'thread.delete',
        'thread',
        threadId,
        null,
        {
          title: thread.title,
          messagesDeleted: messages.length,
        },
        thread.version,
      );
      this.recordOperation('thread.delete', threadId, null);
      return {
        deleted: true as const,
        threadId,
        messagesDeleted: messages.length,
      };
    });
  }

  /** Create a new thread that copies messages up to and including the branch point. */
  branchThread(
    threadId: string,
    options?: {
      fromMessageId?: string | null;
      title?: string | null;
      group?: ThreadGroup | null;
      modelId?: ServerModelId | null;
    },
  ): ThreadWriteResult;
  branchThread(
    ownerId: string,
    threadId: string,
    options?: {
      fromMessageId?: string | null;
      title?: string | null;
      group?: ThreadGroup | null;
      modelId?: ServerModelId | null;
    },
  ): ThreadWriteResult;
  branchThread(
    ownerOrThreadId: string,
    threadIdOrOptions?:
      | string
      | {
          fromMessageId?: string | null;
          title?: string | null;
          group?: ThreadGroup | null;
          modelId?: ServerModelId | null;
        },
    maybeOptions: {
      fromMessageId?: string | null;
      title?: string | null;
      group?: ThreadGroup | null;
      modelId?: ServerModelId | null;
    } = {},
  ): ThreadWriteResult {
    const hasOwner = typeof threadIdOrOptions === 'string';
    const ownerId = resolveOwnerId(hasOwner ? ownerOrThreadId : undefined);
    const threadId = hasOwner ? threadIdOrOptions : ownerOrThreadId;
    const options = hasOwner ? maybeOptions : (threadIdOrOptions ?? {});
    return this.createThread(ownerId, {
      title: null,
      group: options.group ?? null,
      modelId: options.modelId ?? null,
      messages: [],
      branchFrom: {
        threadId,
        fromMessageId: options.fromMessageId ?? null,
        title: options.title ?? null,
      },
    });
  }

  /* -------------------------------- audit -------------------------------- */

  getAuditLog(options: { limit?: number } = {}): AuditLogPage {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), MAX_AUDIT_ENTRIES);
    return {
      items: this.state.auditLog.slice(-limit).reverse(),
      total: this.state.auditLog.length,
    };
  }

  /* ----------------------------- internals ------------------------------- */

  /**
   * Run a mutation against a cloned snapshot and commit it only on success.
   * The callback reports whether it actually changed rows; a read-only result
   * leaves the committed state untouched.
   */
  private transaction<T>(
    run: (draft: DraftMutations) => T,
    options: {
      clone?: (state: DatabaseState) => DatabaseState;
      reindex?: () => void;
    } = {},
  ): T {
    const previous = this.state;
    const draft = (options.clone ?? cloneState)(previous);
    this.state = draft;
    const previousOverride = this.clockOverride;
    const mutations: DraftMutations = { changed: false };
    try {
      const result = run(mutations);
      if (mutations.changed) {
        this.state.meta.transaction += 1;
        this.state.meta.updatedAt = this.nowIso();
        this.trimLogs();
      }
      if (options.reindex) options.reindex();
      else this.reindex();
      this.persist();
      return result;
    } catch (error) {
      this.state = previous;
      this.reindex();
      throw error;
    } finally {
      this.clockOverride = previousOverride;
    }
  }

  /** Pinned timestamp used while a single write transaction is open. */
  private clockOverride: string | null = null;

  private nowIso(): string {
    return this.clockOverride ?? new Date(this.now()).toISOString();
  }

  private recordOperation(action: string, entityId: string, threadId: string | null): void {
    const previousSeq = this.state.wal.at(-1)?.seq ?? 0;
    this.state.wal.push({
      seq: previousSeq + 1,
      at: this.nowIso(),
      action,
      entityId,
      threadId,
    });
  }

  private appendAudit(
    action: AuditAction,
    entity: AuditLogEntry['entity'],
    entityId: string,
    threadId: string | null,
    detail: AuditLogEntry['detail'],
    version: number,
  ): void {
    this.state.auditLog.push({
      id: randomUUID(),
      at: this.nowIso(),
      action,
      entity,
      entityId,
      threadId,
      version,
      detail,
    });
  }

  private trimLogs(): void {
    if (this.state.auditLog.length > MAX_AUDIT_ENTRIES) {
      this.state.auditLog.splice(0, this.state.auditLog.length - MAX_AUDIT_ENTRIES);
    }
    if (this.state.wal.length > MAX_WAL_ENTRIES) {
      this.state.wal.splice(0, this.state.wal.length - MAX_WAL_ENTRIES);
    }
  }

  private buildBranchThread(
    input: CreateThreadInput,
    timestamp: string,
    ownerId: string,
  ): ServerThread {
    if (!input.branchFrom) {
      throw new RepositoryError(400, 'MISSING_BRANCH', 'A branch source thread is required.');
    }
    const source = this.requireThread(input.branchFrom.threadId, ownerId);
    const title = input.branchFrom.title ?? input.title ?? `${source.title} · branch`;
    return {
      id: randomUUID(),
      ownerId,
      title,
      group: input.group ?? source.group,
      modelId: input.modelId ?? source.modelId,
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
      branchedFrom: {
        threadId: source.id,
        messageId: input.branchFrom.fromMessageId,
      },
    };
  }

  private branchCutIndex(messages: ServerMessage[], fromMessageId: string | null): number {
    if (fromMessageId === null) return messages.length;
    const index = messages.findIndex((message) => message.id === fromMessageId);
    if (index < 0) {
      throw new RepositoryError(
        400,
        'UNKNOWN_MESSAGE',
        `Message ${fromMessageId} does not belong to the source thread.`,
      );
    }
    return index + 1;
  }

  private appendMessagesToThread(
    thread: ServerThread,
    inputs: MessageInput[],
    ownerId: string,
  ): ServerMessage[] {
    if (thread.ownerId !== ownerId) {
      throw new RepositoryError(404, 'THREAD_NOT_FOUND', `Thread ${thread.id} was not found.`);
    }
    const order = this.state.messageOrder[thread.id] ?? [];
    this.state.messageOrder[thread.id] = order;
    const messages: ServerMessage[] = [];
    const timestamp = this.nowIso();
    for (const input of inputs) {
      const messageId = randomUUID();
      const message: ServerMessage = {
        id: messageId,
        ownerId,
        threadId: thread.id,
        modelId: thread.modelId,
        role: input.role,
        content: input.content,
        thoughts: [...input.thoughts],
        status: input.status,
        sequence: order.length + 1,
        version: 1,
        createdAt: timestamp,
        ...(input.thought === undefined ? {} : { thought: input.thought }),
        ...(input.thoughtMs === undefined ? {} : { thoughtMs: input.thoughtMs }),
      };
      this.state.messages[message.id] = message;
      order.push(message.id);
      messages.push(message);
      this.appendAudit(
        'message.append',
        'message',
        message.id,
        thread.id,
        {
          role: message.role,
          sequence: message.sequence,
        },
        message.version,
      );
    }
    if (inputs.length > 0) {
      thread.updatedAt = timestamp;
      this.refreshCounts();
    }
    return messages;
  }

  private messagesFor(threadId: string, ownerId: string): ServerMessage[] {
    const thread = this.state.threads[threadId];
    if (!thread || thread.ownerId !== ownerId) return [];
    const order = this.state.messageOrder[threadId] ?? [];
    const messages: ServerMessage[] = [];
    for (const id of order) {
      const message = this.state.messages[id];
      if (message?.threadId === threadId && message.ownerId === ownerId) messages.push(message);
    }
    return messages;
  }

  private summarizeThread(
    thread: ServerThread,
    hit?: SearchHit,
    terms: readonly string[] = [],
  ): ThreadSummary {
    const summary: ThreadSummary = {
      ...withoutOwner(thread),
      messageCount: this.messageCountByThread.get(thread.id) ?? 0,
    };
    if (hit) {
      summary.matchScore = Number(hit.score.toFixed(4));
      summary.snippet = this.threadSnippet(
        thread,
        this.messagesFor(thread.id, thread.ownerId),
        terms,
      );
    }
    return summary;
  }

  private threadSnippet(
    thread: ServerThread,
    messages: readonly ServerMessage[],
    terms: readonly string[],
  ): string {
    if (terms.length === 0) return '';
    const sources: string[] = [thread.title];
    for (const message of messages) {
      sources.push(message.content);
      sources.push(...message.thoughts);
    }
    for (const source of sources) {
      const lower = source.toLowerCase();
      if (terms.some((term) => lower.includes(term))) {
        return buildSearchSnippet(source, terms);
      }
    }
    return buildSearchSnippet(thread.title, terms);
  }

  private requireThread(threadId: string, ownerId: string): ServerThread {
    const thread = this.state.threads[threadId];
    if (!thread || thread.ownerId !== ownerId) {
      throw new RepositoryError(404, 'THREAD_NOT_FOUND', `Thread ${threadId} was not found.`);
    }
    return thread;
  }

  /** Recompute the per-thread message counters. */
  private refreshCounts(): void {
    this.messageCountByThread.clear();
    for (const thread of Object.values(this.state.threads)) {
      this.messageCountByThread.set(thread.id, 0);
    }
    for (const message of Object.values(this.state.messages)) {
      if (this.state.threads[message.threadId]?.ownerId !== message.ownerId) continue;
      this.messageCountByThread.set(
        message.threadId,
        (this.messageCountByThread.get(message.threadId) ?? 0) + 1,
      );
    }
  }

  private reindex(): void {
    this.threadIndex.clear();
    this.refreshCounts();
    for (const thread of Object.values(this.state.threads)) {
      const parts = [thread.title, thread.group];
      for (const message of this.messagesFor(thread.id, thread.ownerId)) {
        parts.push(message.content, ...message.thoughts);
      }
      this.threadIndex.setDocument(thread.id, parts.join('\n'), thread.ownerId);
    }
  }

  /* ----------------------------- persistence ----------------------------- */

  private load(): void {
    if (!this.persistPath || !existsSync(this.persistPath)) return;
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.persistPath, 'utf8'));
      if (
        !isRecord(parsed) ||
        parsed.schemaVersion !== REPOSITORY_SCHEMA_VERSION ||
        !isDatabaseState(parsed.state)
      ) {
        this.lastPersistenceError = 'Persisted database document failed schema validation.';
        return;
      }
      this.state = parsed.state;
      this.lastPersistenceError = null;
    } catch (error) {
      this.lastPersistenceError = describeFsError(error);
    }
  }

  private persist(): void {
    if (!this.persistPath) return;
    const document: PersistedDocument = {
      schemaVersion: REPOSITORY_SCHEMA_VERSION,
      persistedAt: this.nowIso(),
      state: this.state,
    };
    const tempPath = `${this.persistPath}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(this.persistPath), { recursive: true });
      writeFileSync(tempPath, JSON.stringify(document), 'utf8');
      renameSync(tempPath, this.persistPath);
      this.lastPersistenceError = null;
    } catch (error) {
      this.lastPersistenceError = describeFsError(error);
      try {
        unlinkSync(tempPath);
      } catch {
        // Preserve the original persistence failure.
      }
      throw new RepositoryError(
        503,
        'PERSISTENCE_FAILED',
        'The database could not update persistent storage.',
      );
    }
  }
}

function describeFsError(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown file-system error.';
}

/* -------------------------------------------------------------------------- */
/* HTTP adapter helpers shared by the route handlers                          */
/* -------------------------------------------------------------------------- */

export const NO_STORE_HEADERS: Record<string, string> = { 'Cache-Control': 'no-store' };

/** Parse a request body as JSON without throwing a 500 on malformed input. */
export async function readRequestJson(request: Request): Promise<ValidationResult<unknown>> {
  try {
    return { ok: true, value: await request.json() };
  } catch {
    return {
      ok: false,
      issues: [
        { path: '', code: 'invalid_json', message: 'Request body must contain valid JSON.' },
      ],
    };
  }
}

export type LimitedRequestJsonResult =
  ValidationResult<unknown> | { ok: false; tooLarge: true; issues: ValidationIssue[] };

/**
 * Read a JSON body with a byte ceiling. Content-Length is rejected up front;
 * streaming bodies without it are cancelled as soon as they cross the limit.
 */
export async function readLimitedRequestJson(
  request: Request,
  maxBytes: number,
): Promise<LimitedRequestJsonResult> {
  const tooLarge = (): LimitedRequestJsonResult => ({
    ok: false,
    tooLarge: true,
    issues: [{ path: '', code: 'too_large', message: 'Request body exceeds the allowed size.' }],
  });
  const invalidJson = (): LimitedRequestJsonResult => ({
    ok: false,
    issues: [{ path: '', code: 'invalid_json', message: 'Request body must contain valid JSON.' }],
  });
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) return invalidJson();

  const contentLength = request.headers.get('content-length');
  if (contentLength !== null && /^\d+$/.test(contentLength.trim())) {
    const declaredBytes = Number(contentLength.trim());
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      try {
        await request.body?.cancel();
      } catch {
        // The declared size is already over the cap; cancellation is best-effort.
      }
      return tooLarge();
    }
  }

  if (!request.body) return invalidJson();
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = request.body.getReader();
  } catch {
    return invalidJson();
  }
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      totalBytes += result.value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // The request is already over the cap; cancellation is best-effort.
        }
        return tooLarge();
      }
      chunks.push(result.value);
    }
  } catch {
    return invalidJson();
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) as unknown };
  } catch {
    return invalidJson();
  }
}

/** Build the shared 400 validation envelope. */
export function validationResponse(message: string, issues: ValidationIssue[]): Response {
  return Response.json(
    { error: { code: 'VALIDATION_ERROR', message, details: issues } },
    { status: 400, headers: NO_STORE_HEADERS },
  );
}

/** Build the shared 413 response for an oversized request body. */
export function requestTooLargeResponse(maxBytes: number): Response {
  return Response.json(
    {
      error: {
        code: 'REQUEST_TOO_LARGE',
        message: `Request body must be no larger than ${maxBytes} bytes.`,
      },
    },
    { status: 413, headers: NO_STORE_HEADERS },
  );
}

/** Map repository and unknown failures onto the shared JSON error envelope. */
export function toErrorResponse(error: unknown): Response {
  if (error instanceof RepositoryError) {
    return Response.json(
      {
        error: {
          code: error.code,
          message: error.message,
          ...(error.details ? { details: error.details } : {}),
        },
      },
      { status: error.status, headers: NO_STORE_HEADERS },
    );
  }
  return Response.json(
    {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'The server could not complete the request.',
      },
    },
    { status: 500, headers: NO_STORE_HEADERS },
  );
}

/** Parse an `If-Match` header into an expected version, rejecting malformed values. */
export function parseIfMatchHeader(request: Request): { value: number | null; invalid: boolean } {
  const raw = request.headers.get('if-match');
  if (raw === null || raw.trim().length === 0) return { value: null, invalid: false };
  const normalized = raw.trim().replace(/^W\//, '').replace(/^"|"$/g, '');
  if (!/^\d+$/.test(normalized)) return { value: null, invalid: true };
  const value = Number.parseInt(normalized, 10);
  return value >= 1 ? { value, invalid: false } : { value: null, invalid: true };
}

/* -------------------------------------------------------------------------- */
/* Process-wide singleton                                                     */
/* -------------------------------------------------------------------------- */

const globalStore = globalThis as typeof globalThis & {
  __kavoraDatabase?: ServerDatabase;
};
const postgrestScopeByDatabase = new WeakMap<
  ServerDatabase,
  { ownerId: string; revision: number }
>();

/** Shared repository for the running Node process (survives dev HMR). */
export function getDatabase(): ServerDatabase {
  globalStore.__kavoraDatabase ??= new ServerDatabase();
  return globalStore.__kavoraDatabase;
}

function storageError(error: unknown): RepositoryError {
  if (error instanceof RepositoryError) return error;
  if (error instanceof PostgrestStorageError && error.kind === 'conflict') {
    return new RepositoryError(
      409,
      'PERSISTENCE_CONFLICT',
      'The records changed while this request was being processed. Please retry.',
    );
  }
  return new RepositoryError(
    503,
    'PERSISTENCE_UNAVAILABLE',
    'Persistent storage is unavailable. Please retry shortly.',
  );
}

/**
 * Get a repository snapshot for one HTTP request. Supabase-backed requests
 * always start from the durable database rather than a process-local cache.
 */
export async function getDatabaseForRequest(
  ownerId: string,
  options: { signal?: AbortSignal } = {},
): Promise<ServerDatabase> {
  const normalizedOwnerId = resolveOwnerId(ownerId);
  if (!isPostgrestConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      throw new RepositoryError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Persistent storage is not configured.',
      );
    }
    return getDatabase();
  }

  try {
    const snapshot = await loadPostgrestRepositoryRecords(normalizedOwnerId, options);
    const database = new ServerDatabase({ persistPath: null });
    database.loadRepositoryRecords(snapshot, normalizedOwnerId);
    postgrestScopeByDatabase.set(database, {
      ownerId: normalizedOwnerId,
      revision: snapshot.revision,
    });
    return database;
  } catch (error) {
    throw storageError(error);
  }
}

/** Persist a changed PostgREST-backed snapshot before its HTTP success reply. */
export async function persistDatabase(
  database: ServerDatabase,
  ownerId: string,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  const normalizedOwnerId = resolveOwnerId(ownerId);
  if (!isPostgrestConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      throw new RepositoryError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Persistent storage is not configured.',
      );
    }
    // In local development, ServerDatabase performs any explicitly configured
    // JSON write synchronously as part of its transaction.
    return;
  }

  const scope = postgrestScopeByDatabase.get(database);
  if (!scope || scope.ownerId !== normalizedOwnerId) {
    throw new RepositoryError(503, 'PERSISTENCE_UNAVAILABLE', 'Persistent storage is unavailable.');
  }
  const records = database.exportRepositoryRecords();
  if (
    records.threads.some((thread) => thread.ownerId !== normalizedOwnerId) ||
    records.messages.some((message) => message.ownerId !== normalizedOwnerId)
  ) {
    throw new RepositoryError(503, 'PERSISTENCE_UNAVAILABLE', 'Persistent storage is unavailable.');
  }
  try {
    const nextRevision = await replacePostgrestRepositoryRecords(
      records,
      scope.revision,
      normalizedOwnerId,
      options,
    );
    postgrestScopeByDatabase.set(database, { ownerId: normalizedOwnerId, revision: nextRevision });
  } catch (error) {
    throw storageError(error);
  }
}

/**
 * Replace the process-wide repository. Intended for tests and local tooling:
 * it defaults to memory-only persistence so a test run cannot leak rows into
 * the next process or touch `/tmp`.
 */
export function resetDatabase(options: RepositoryOptions = {}): ServerDatabase {
  const database = new ServerDatabase({ persistPath: null, ...options });
  globalStore.__kavoraDatabase = database;
  return database;
}
