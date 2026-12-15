/**
 * Private PostgREST persistence for the server-side thread repository.
 *
 * This intentionally uses the server Supabase credentials directly instead of
 * the UI-facing anon client. Reads are version-checked and mutations are sent
 * to a single Postgres RPC so a failed request cannot leave a partially saved
 * thread or message set behind.
 */
import { resolveSecureSupabaseUrl } from '@/server/supabase/url-policy';

export interface RepositoryRecords {
  threads: unknown[];
  messages: unknown[];
}

export interface LoadedRepositoryRecords extends RepositoryRecords {
  revision: number;
}

export type PostgrestStorageErrorKind = 'unavailable' | 'conflict';

/** Safe, secret-free storage failure for the route adapter to translate. */
export class PostgrestStorageError extends Error {
  readonly kind: PostgrestStorageErrorKind;

  constructor(kind: PostgrestStorageErrorKind) {
    super(
      kind === 'conflict'
        ? 'The repository changed while this request was being processed.'
        : 'Persistent storage is unavailable.',
    );
    this.name = 'PostgrestStorageError';
    this.kind = kind;
  }
}

interface SupabaseConfig {
  url: string;
  key: string;
}

interface PostgrestRow {
  owner_id?: string | null;
  payload?: unknown;
}

interface RevisionRow {
  revision?: number | string;
}

const TABLES = {
  threads: 'kavora_threads',
  messages: 'kavora_messages',
} as const;
const VERSION_TABLE = 'kavora_repository_versions';
const REPLACE_RPC = 'kavora_replace_thread_records';
const PAGE_SIZE = 1_000;
const MAX_ROWS_PER_TABLE = 100_000;
const MAX_SNAPSHOT_ATTEMPTS = 3;
const UPSTREAM_TIMEOUT_MS = 10_000;
export interface PostgrestRequestOptions {
  signal?: AbortSignal;
}

function upstreamSignal(parent?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

function getConfig(): SupabaseConfig | null {
  // Accept either documented name so readiness checks (which already accept
  // `SUPABASE_URL`) and persistence agree: hosts like Vercel often carry only
  // the server-side `SUPABASE_URL`, which must not read as "unconfigured".
  // HTTPS is required in production (loopback HTTP only in dev/test) so the
  // service-role key is never sent over plain HTTP.
  const url = resolveSecureSupabaseUrl(process.env);
  // Server-side persistence requires the service_role key. The anon key must
  // never be used here: direct table access is revoked from anon/authenticated
  // by the migrations (service_role-only grants), so falling back to it would
  // silently break persistence instead of degrading to in-memory storage.
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  return url && key ? { url, key } : null;
}

/** Whether URL and a server-side Supabase key are present in this process. */
export function isPostgrestConfigured(): boolean {
  return getConfig() !== null;
}

function scopeKey(ownerId: string): string {
  return `owner:${ownerId}`;
}

function authHeaders(key: string): HeadersInit {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
  };
}

async function fetchResponse(
  url: URL | string,
  init: RequestInit,
  parentSignal?: AbortSignal,
): Promise<Response> {
  try {
    return await fetch(url, {
      cache: 'no-store',
      redirect: 'error',
      ...init,
      signal: upstreamSignal(parentSignal),
    });
  } catch {
    throw new PostgrestStorageError('unavailable');
  }
}

async function throwForFailedResponse(response: Response): Promise<void> {
  if (response.ok) return;
  if (response.status === 409) throw new PostgrestStorageError('conflict');
  if (response.status === 400) {
    // PostgREST exposes SQLSTATE 40001 for the compare-and-swap check. Inspect
    // only this code; database details and response text are never surfaced.
    try {
      const body: unknown = await response.clone().json();
      if (
        typeof body === 'object' &&
        body !== null &&
        'code' in body &&
        (body as { code?: unknown }).code === '40001'
      ) {
        throw new PostgrestStorageError('conflict');
      }
    } catch (error) {
      if (error instanceof PostgrestStorageError) throw error;
    }
  }
  throw new PostgrestStorageError('unavailable');
}

function ownerFilter(ownerId: string): string {
  // Owner ids are server-issued UUIDs. Do not wrap them in a quoted PostgREST
  // value: production PostgREST treats `eq."uuid"` as a literal value in this
  // text column, so rows written by the replacement RPC are invisible to the
  // next request even when it carries the same owner cookie.
  return `eq.${ownerId}`;
}

async function readRevision(
  config: SupabaseConfig,
  ownerId: string,
  options: PostgrestRequestOptions,
): Promise<number> {
  const url = new URL(`${config.url}/rest/v1/${VERSION_TABLE}`);
  url.searchParams.set('select', 'revision');
  url.searchParams.set('scope_key', `eq.${scopeKey(ownerId)}`);
  url.searchParams.set('limit', '1');
  const response = await fetchResponse(url, { headers: authHeaders(config.key) }, options.signal);
  await throwForFailedResponse(response);
  let rows: unknown;
  try {
    rows = await response.json();
  } catch {
    throw new PostgrestStorageError('unavailable');
  }
  if (!Array.isArray(rows) || rows.length > 1) {
    throw new PostgrestStorageError('unavailable');
  }
  if (rows.length === 0) return 0;
  const row = rows[0] as RevisionRow;
  const revision = Number(row?.revision);
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new PostgrestStorageError('unavailable');
  }
  return revision;
}

async function readTable(
  config: SupabaseConfig,
  table: string,
  ownerId: string,
  options: PostgrestRequestOptions,
): Promise<unknown[]> {
  const result: unknown[] = [];
  let offset = 0;
  while (true) {
    const url = new URL(`${config.url}/rest/v1/${table}`);
    url.searchParams.set('select', 'owner_id,payload');
    url.searchParams.set('owner_id', ownerFilter(ownerId));
    url.searchParams.set('order', 'id.asc');
    url.searchParams.set('limit', String(PAGE_SIZE));
    url.searchParams.set('offset', String(offset));
    const response = await fetchResponse(
      url,
      {
        headers: { ...authHeaders(config.key), Prefer: 'count=exact' },
      },
      options.signal,
    );
    await throwForFailedResponse(response);
    let rows: unknown;
    try {
      rows = await response.json();
    } catch {
      throw new PostgrestStorageError('unavailable');
    }
    if (!Array.isArray(rows)) throw new PostgrestStorageError('unavailable');
    if (result.length + rows.length > MAX_ROWS_PER_TABLE)
      throw new PostgrestStorageError('unavailable');
    for (const row of rows) {
      if (typeof row !== 'object' || row === null || !('payload' in row)) {
        throw new PostgrestStorageError('unavailable');
      }
      const stored = row as PostgrestRow;
      if (stored.owner_id !== ownerId) throw new PostgrestStorageError('unavailable');
      result.push(stored.payload);
    }

    const contentRange = response.headers.get('content-range');
    const range = contentRange?.match(/^(\d+)-(\d+)\/(\d+|\*)$/);
    if (range) {
      const returnedEnd = Number(range[2]);
      const total = range[3] === '*' ? null : Number(range[3]);
      if (rows.length === 0 || (total !== null && returnedEnd + 1 >= total)) break;
      const nextOffset = returnedEnd + 1;
      if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset) {
        throw new PostgrestStorageError('unavailable');
      }
      offset = nextOffset;
      continue;
    }

    if (rows.length < PAGE_SIZE) break;
    offset += rows.length;
  }
  return result;
}

/**
 * Load one consistent owner partition. The version is checked before and after
 * the paged reads; a concurrent writer causes a bounded retry instead of
 * returning a mixed or stale snapshot that could overwrite newer rows.
 */
export async function loadPostgrestRepositoryRecords(
  ownerId: string,
  options: PostgrestRequestOptions = {},
): Promise<LoadedRepositoryRecords> {
  const config = getConfig();
  if (!config) throw new PostgrestStorageError('unavailable');

  for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt += 1) {
    const before = await readRevision(config, ownerId, options);
    const [threads, messages] = await Promise.all([
      readTable(config, TABLES.threads, ownerId, options),
      readTable(config, TABLES.messages, ownerId, options),
    ]);
    const after = await readRevision(config, ownerId, options);
    if (before === after) return { revision: after, threads, messages };
  }
  throw new PostgrestStorageError('conflict');
}

/** Atomically replace one owner partition if its snapshot revision is current. */
export async function replacePostgrestRepositoryRecords(
  records: RepositoryRecords,
  expectedRevision: number,
  ownerId: string,
  options: PostgrestRequestOptions = {},
): Promise<number> {
  const config = getConfig();
  if (!config) throw new PostgrestStorageError('unavailable');
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new PostgrestStorageError('unavailable');
  }

  const response = await fetchResponse(
    `${config.url}/rest/v1/rpc/${REPLACE_RPC}`,
    {
      method: 'POST',
      headers: {
        ...authHeaders(config.key),
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        p_owner_id: ownerId,
        p_scope_key: scopeKey(ownerId),
        p_expected_revision: expectedRevision,
        p_threads: records.threads,
        p_messages: records.messages,
      }),
    },
    options.signal,
  );
  await throwForFailedResponse(response);
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new PostgrestStorageError('unavailable');
  }
  const revision = Number(value);
  if (!Number.isSafeInteger(revision) || revision !== expectedRevision + 1) {
    throw new PostgrestStorageError('unavailable');
  }
  return revision;
}
