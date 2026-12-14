/**
 * Owner-scoped metadata for directly uploaded attachments (any kind).
 *
 * Every operation goes through PostgREST with the service_role credential and
 * always scopes by `owner_id`, so one guest can never read, complete, hydrate or
 * delete another guest's upload. The table has RLS enabled with no grants for
 * `anon`/`authenticated`; the browser can only reach it through the routes in
 * `src/app/api/attachments/`.
 */
import type { StoredObjectInfo } from '@/server/supabase/storage';
import { resolveSecureSupabaseUrl } from '@/server/supabase/url-policy';
import {
  attachmentKind,
  isAttachmentUuid,
  type AttachmentKind,
} from '@/features/attachments/contracts';

export const EXPIRED_ATTACHMENTS_RPC = 'kavora_expired_attachments';
export const OWNER_USAGE_RPC = 'kavora_owner_attachment_bytes';

const EPHEMERAL_ATTACHMENTS_TABLE = 'kavora_ephemeral_attachments';
/** Owner-independent expiry sweep batch, kept small so one cron run stays bounded. */
export const ATTACHMENT_CLEANUP_BATCH = 100;
/** Bounded fallback scan when the usage RPC is unavailable. */
const USAGE_FALLBACK_LIMIT = 1000;

export type EphemeralAttachmentStatus = 'pending' | 'uploaded' | 'used';
/**
 * Processing lifecycle of a verified upload. `pending` means "verified or not,
 * the expensive pass has not run yet"; hydration treats it as "process now,
 * bounded", so a crash between verify and process never wedges a turn.
 */
export type AttachmentProcessingStatus = 'pending' | 'ready' | 'partial' | 'failed';

export type EphemeralAttachmentRecord = {
  id: string;
  ownerId: string;
  objectPath: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  status: EphemeralAttachmentStatus;
  mediaKind: AttachmentKind;
  processingStatus: AttachmentProcessingStatus;
  processingError: string | null;
  processedContent: string | null;
  processedMeta: Record<string, unknown> | null;
  clientKey: string | null;
  createdAt: string;
  expiresAt: string;
};

type Config = { url: string; key: string };

function config(): Config | null {
  const url = resolveSecureSupabaseUrl(process.env);
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  return url && key ? { url, key } : null;
}

export function isAttachmentStoreConfigured(): boolean {
  return config() !== null;
}

/**
 * True when the private photo bucket is actually provisioned.
 *
 * A migration replay against a database without Supabase Storage (the CI
 * harness, a plain Postgres) skips bucket creation on purpose, and production
 * may run this code before the migration is applied. Signing an upload URL in
 * that state would hand the browser a URL for a missing bucket, so the sign
 * route treats "cannot confirm the bucket" as "storage is unavailable".
 */
export async function isEphemeralBucketReady(
  options: { fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  const settings = config();
  if (!settings) return false;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  try {
    const response = await fetchImpl(`${settings.url}/rest/v1/rpc/kavora_ephemeral_attachment_bucket_ready`, {
      method: 'POST',
      headers: { ...headers(settings.key), 'Content-Type': 'application/json' },
      body: '{}',
      cache: 'no-store',
      redirect: 'error',
      signal: signal(),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return false;
    }
    // PostgREST returns the scalar directly.
    return (await response.json()) === true;
  } catch {
    return false;
  }
}

function signal(parent?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(10_000);
  return parent ? AbortSignal.any([parent, deadline]) : deadline;
}

function headers(key: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

type Row = {
  id: string;
  owner_id: string;
  object_path: string;
  original_name: string;
  mime_type: string;
  size_bytes: number | string;
  status: EphemeralAttachmentStatus;
  media_kind?: string | null;
  processing_status?: string | null;
  processing_error?: string | null;
  processed_content?: string | null;
  processed_meta?: Record<string, unknown> | null;
  client_key?: string | null;
  created_at: string;
  expires_at: string;
};

const MEDIA_KINDS: readonly AttachmentKind[] = [
  'image', 'pdf', 'document', 'spreadsheet', 'presentation', 'archive', 'text', 'audio', 'video',
];
const PROCESSING_STATUSES: readonly AttachmentProcessingStatus[] = ['pending', 'ready', 'partial', 'failed'];

/** Every read below asks for the complete column list in one place. */
const RECORD_COLUMNS =
  'id,owner_id,object_path,original_name,mime_type,size_bytes,status,media_kind,processing_status,processing_error,processed_content,processed_meta,client_key,created_at,expires_at';

function toRecord(row: Row): EphemeralAttachmentRecord | null {
  const sizeBytes = typeof row.size_bytes === 'string' ? Number(row.size_bytes) : row.size_bytes;
  if (!isAttachmentUuid(row.id) || !row.owner_id || !row.object_path) return null;
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return null;
  if (!['pending', 'uploaded', 'used'].includes(row.status)) return null;
  // `media_kind` is authoritative when present; rows written before that
  // column existed derive the kind from the stored name + MIME so an image is
  // never mis-routed through the document pipeline.
  const mediaKind = MEDIA_KINDS.includes(row.media_kind as AttachmentKind)
    ? (row.media_kind as AttachmentKind)
    : (attachmentKind(row.original_name, row.mime_type) ?? 'document');
  const processingStatus = PROCESSING_STATUSES.includes(
    row.processing_status as AttachmentProcessingStatus,
  )
    ? (row.processing_status as AttachmentProcessingStatus)
    : 'pending';
  const processedContent =
    typeof row.processed_content === 'string' && row.processed_content.length
      ? row.processed_content.slice(0, 1_000_000)
      : null;
  const processedMeta =
    row.processed_meta && typeof row.processed_meta === 'object' && !Array.isArray(row.processed_meta)
      ? (row.processed_meta as Record<string, unknown>)
      : null;
  return {
    id: row.id,
    ownerId: row.owner_id,
    objectPath: row.object_path,
    originalName: row.original_name,
    mimeType: row.mime_type,
    sizeBytes,
    status: row.status,
    mediaKind,
    processingStatus,
    processingError:
      typeof row.processing_error === 'string' && row.processing_error
        ? row.processing_error.slice(0, 600)
        : null,
    processedContent,
    processedMeta,
    clientKey: typeof row.client_key === 'string' && row.client_key ? row.client_key.slice(0, 100) : null,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export type StoreResult<T> = { ok: true; data: T } | { ok: false; error: 'unavailable' | 'conflict' };

/** Insert one `pending` row; the caller has already minted the signed upload URL. */
export async function insertAttachmentRecord(
  record: EphemeralAttachmentRecord,
): Promise<StoreResult<EphemeralAttachmentRecord>> {
  const settings = config();
  if (!settings) return { ok: false, error: 'unavailable' };
  try {
    const response = await fetch(`${settings.url}/rest/v1/${EPHEMERAL_ATTACHMENTS_TABLE}`, {
      method: 'POST',
      headers: headers(settings.key, { Prefer: 'return=representation' }),
      body: JSON.stringify([
        {
          id: record.id,
          owner_id: record.ownerId,
          object_path: record.objectPath,
          original_name: record.originalName,
          mime_type: record.mimeType,
          size_bytes: record.sizeBytes,
          status: 'pending',
          media_kind: record.mediaKind,
          processing_status: 'pending',
          ...(record.clientKey ? { client_key: record.clientKey } : {}),
          expires_at: record.expiresAt,
        },
      ]),
      cache: 'no-store',
      redirect: 'error',
      signal: signal(),
    });
    if (response.status === 409) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, error: 'conflict' };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, error: 'unavailable' };
    }
    const rows = (await response.json()) as Row[];
    const saved = rows.map(toRecord).find((row): row is EphemeralAttachmentRecord => row !== null);
    return { ok: true, data: saved ?? record };
  } catch {
    return { ok: false, error: 'unavailable' };
  }
}

/**
 * Find the owner's record for a client-supplied idempotency key. Retrying a
 * sign request with the same key re-uses the same row and object path instead
 * of registering a duplicate upload.
 */
export async function findAttachmentRecordByKey(
  ownerId: string,
  clientKey: string,
): Promise<StoreResult<EphemeralAttachmentRecord | null>> {
  const settings = config();
  if (!settings) return { ok: false, error: 'unavailable' };
  if (!ownerId || !clientKey) return { ok: true, data: null };
  const query = `select=${RECORD_COLUMNS}&client_key=eq.${encodeURIComponent(
    clientKey,
  )}&owner_id=eq.${encodeURIComponent(ownerId)}&limit=1`;
  try {
    const response = await fetch(`${settings.url}/rest/v1/${EPHEMERAL_ATTACHMENTS_TABLE}?${query}`, {
      headers: headers(settings.key),
      cache: 'no-store',
      redirect: 'error',
      signal: signal(),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, error: 'unavailable' };
    }
    const rows = (await response.json()) as Row[];
    const record = Array.isArray(rows)
      ? rows.map(toRecord).find((row): row is EphemeralAttachmentRecord => row !== null)
      : null;
    return { ok: true, data: record ?? null };
  } catch {
    return { ok: false, error: 'unavailable' };
  }
}

/** Read one record, scoped to its owner. A foreign or unknown id reads as `null`. */
export async function findAttachmentRecord(
  id: string,
  ownerId: string,
): Promise<StoreResult<EphemeralAttachmentRecord | null>> {
  const settings = config();
  if (!settings) return { ok: false, error: 'unavailable' };
  if (!isAttachmentUuid(id) || !ownerId) return { ok: true, data: null };
  const query = `select=${RECORD_COLUMNS}&id=eq.${encodeURIComponent(
    id,
  )}&owner_id=eq.${encodeURIComponent(ownerId)}&limit=1`;
  try {
    const response = await fetch(`${settings.url}/rest/v1/${EPHEMERAL_ATTACHMENTS_TABLE}?${query}`, {
      headers: headers(settings.key),
      cache: 'no-store',
      redirect: 'error',
      signal: signal(),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, error: 'unavailable' };
    }
    const rows = (await response.json()) as Row[];
    const record = Array.isArray(rows) ? rows.map(toRecord).find((row): row is EphemeralAttachmentRecord => row !== null) : null;
    return { ok: true, data: record ?? null };
  } catch {
    return { ok: false, error: 'unavailable' };
  }
}

/**
 * Read many records for one owner in a single query, still owner-scoped. Unknown
 * ids simply do not come back, so the caller decides what a missing id means.
 */
export async function findAttachmentRecords(
  ids: string[],
  ownerId: string,
): Promise<StoreResult<EphemeralAttachmentRecord[]>> {
  const settings = config();
  if (!settings) return { ok: false, error: 'unavailable' };
  if (ids.length === 0) return { ok: true, data: [] };
  if (!ownerId) return { ok: true, data: [] };
  const unique = [...new Set(ids.filter(isAttachmentUuid))];
  if (unique.length === 0) return { ok: true, data: [] };
  const list = unique.map((id) => encodeURIComponent(id)).join(',');
  const query = `select=${RECORD_COLUMNS}&id=in.(${list})&owner_id=eq.${encodeURIComponent(
    ownerId,
  )}`;
  try {
    const response = await fetch(`${settings.url}/rest/v1/${EPHEMERAL_ATTACHMENTS_TABLE}?${query}`, {
      headers: headers(settings.key),
      cache: 'no-store',
      redirect: 'error',
      signal: signal(),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, error: 'unavailable' };
    }
    const rows = (await response.json()) as Row[];
    const records = Array.isArray(rows)
      ? rows.map(toRecord).filter((row): row is EphemeralAttachmentRecord => row !== null)
      : [];
    return { ok: true, data: records };
  } catch {
    return { ok: false, error: 'unavailable' };
  }
}

/** Mark a verified upload as ready (`uploaded`) or as consumed by a chat turn (`used`). */
export async function updateAttachmentStatus(
  id: string,
  ownerId: string,
  status: EphemeralAttachmentStatus,
): Promise<StoreResult<boolean>> {
  const settings = config();
  if (!settings) return { ok: false, error: 'unavailable' };
  if (!isAttachmentUuid(id) || !ownerId) return { ok: true, data: false };
  try {
    const response = await fetch(
      `${settings.url}/rest/v1/${EPHEMERAL_ATTACHMENTS_TABLE}?id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(ownerId)}`,
      {
        method: 'PATCH',
        headers: headers(settings.key, { Prefer: 'return=minimal' }),
        body: JSON.stringify({ status }),
        cache: 'no-store',
        redirect: 'error',
        signal: signal(),
      },
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: true, data: false };
    }
    await response.body?.cancel().catch(() => undefined);
    return { ok: true, data: true };
  } catch {
    return { ok: false, error: 'unavailable' };
  }
}

/**
 * Persist the outcome of the bounded processing pass. Content is capped well
 * under the column's CHECK so an over-long extraction can never fail the write
 * after the fact; the caller truncates first.
 */
export async function updateAttachmentProcessing(
  id: string,
  ownerId: string,
  update: {
    status: AttachmentProcessingStatus;
    error?: string | null;
    content?: string | null;
    meta?: Record<string, unknown> | null;
  },
): Promise<StoreResult<boolean>> {
  const settings = config();
  if (!settings || !isAttachmentUuid(id) || !ownerId) return { ok: false, error: 'unavailable' };
  const body: Record<string, unknown> = { processing_status: update.status };
  body.processing_error = update.error ? update.error.slice(0, 600) : null;
  if (update.content !== undefined) body.processed_content = update.content;
  if (update.meta !== undefined) body.processed_meta = update.meta;
  try {
    const response = await fetch(
      `${settings.url}/rest/v1/${EPHEMERAL_ATTACHMENTS_TABLE}?id=eq.${encodeURIComponent(
        id,
      )}&owner_id=eq.${encodeURIComponent(ownerId)}`,
      {
        method: 'PATCH',
        headers: headers(settings.key, { Prefer: 'return=minimal' }),
        body: JSON.stringify(body),
        cache: 'no-store',
        redirect: 'error',
        signal: signal(),
      },
    );
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return { ok: true, data: true };
    return { ok: false, error: 'unavailable' };
  } catch {
    return { ok: false, error: 'unavailable' };
  }
}

/**
 * Combined bytes of one owner's not-yet-expired uploads — the quota numerator.
 * Prefers the indexed `security definer` RPC; falls back to a bounded row scan
 * so a database missing the RPC degrades to a slightly less exact check rather
 * than taking uploads down entirely. Both paths fail closed on transport errors.
 */
export async function ownerStorageUsage(ownerId: string): Promise<StoreResult<number>> {
  const settings = config();
  if (!settings || !ownerId) return { ok: false, error: 'unavailable' };
  try {
    const response = await fetch(`${settings.url}/rest/v1/rpc/${OWNER_USAGE_RPC}`, {
      method: 'POST',
      headers: headers(settings.key, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ p_owner: ownerId }),
      cache: 'no-store',
      redirect: 'error',
      signal: signal(),
    });
    if (response.ok) {
      const value: unknown = await response.json();
      const bytes = typeof value === 'string' ? Number(value) : value;
      if (typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0) {
        return { ok: true, data: Math.round(bytes) };
      }
    } else {
      await response.body?.cancel().catch(() => undefined);
    }
  } catch {
    /* fall through to the bounded scan */
  }
  try {
    const query = `select=size_bytes&owner_id=eq.${encodeURIComponent(
      ownerId,
    )}&expires_at=gt.${new Date().toISOString()}&limit=${USAGE_FALLBACK_LIMIT}`;
    const response = await fetch(`${settings.url}/rest/v1/${EPHEMERAL_ATTACHMENTS_TABLE}?${query}`, {
      headers: headers(settings.key),
      cache: 'no-store',
      redirect: 'error',
      signal: signal(),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, error: 'unavailable' };
    }
    const rows = (await response.json()) as Array<{ size_bytes?: number | string }>;
    if (!Array.isArray(rows)) return { ok: false, error: 'unavailable' };
    const total = rows.reduce((sum, row) => {
      const size = typeof row.size_bytes === 'string' ? Number(row.size_bytes) : row.size_bytes;
      return sum + (typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : 0);
    }, 0);
    return { ok: true, data: total };
  } catch {
    return { ok: false, error: 'unavailable' };
  }
}

/** How many unfinished (`pending`) uploads the owner currently holds. */
export async function countPendingUploads(ownerId: string): Promise<StoreResult<number>> {
  const settings = config();
  if (!settings || !ownerId) return { ok: false, error: 'unavailable' };
  try {
    const query = `select=id&owner_id=eq.${encodeURIComponent(ownerId)}&status=eq.pending&limit=1`;
    const response = await fetch(`${settings.url}/rest/v1/${EPHEMERAL_ATTACHMENTS_TABLE}?${query}`, {
      headers: { ...headers(settings.key), Prefer: 'count=exact' },
      cache: 'no-store',
      redirect: 'error',
      signal: signal(),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, error: 'unavailable' };
    }
    // `content-range: 0-0/N` (or `*/N`) carries the exact total; a stripped
    // header falls back to counting the bounded page that was returned.
    const range = response.headers.get('content-range') ?? '';
    const total = Number(range.split('/')[1]);
    if (Number.isFinite(total) && total >= 0) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: true, data: total };
    }
    const rows = (await response.json().catch(() => null)) as unknown;
    return { ok: true, data: Array.isArray(rows) ? rows.length : 0 };
  } catch {
    return { ok: false, error: 'unavailable' };
  }
}

/** Delete one owner-scoped metadata row (used when signing fails halfway). */
export async function deleteAttachmentRecord(id: string, ownerId: string): Promise<boolean> {
  const settings = config();
  if (!settings || !isAttachmentUuid(id) || !ownerId) return false;
  try {
    const response = await fetch(
      `${settings.url}/rest/v1/${EPHEMERAL_ATTACHMENTS_TABLE}?id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(ownerId)}`,
      {
        method: 'DELETE',
        headers: headers(settings.key, { Prefer: 'return=minimal' }),
        cache: 'no-store',
        redirect: 'error',
        signal: signal(),
      },
    );
    await response.body?.cancel().catch(() => undefined);
    return response.ok;
  } catch {
    return false;
  }
}

export type ExpiredAttachment = { id: string; objectPath: string };

/**
 * Owner-independent expiry sweep. Deletion happens in two phases so a Storage
 * failure never leaves an orphaned object behind: list expired rows, delete
 * their objects, then delete the rows that were confirmed gone.
 */
export async function listExpiredAttachments(
  batch = ATTACHMENT_CLEANUP_BATCH,
): Promise<StoreResult<ExpiredAttachment[]>> {
  const settings = config();
  if (!settings) return { ok: false, error: 'unavailable' };
  const size = Math.max(1, Math.min(500, Math.trunc(batch)));
  try {
    // Server-side, service_role-only sweep: one bounded round trip that selects
    // both the ids and their object paths. Keeping it in the database means the
    // cleanup route never has to hold a full table scan, and the RPC is the only
    // caller of `expires_at` ordering so the two can never drift.
    const response = await fetch(`${settings.url}/rest/v1/rpc/${EXPIRED_ATTACHMENTS_RPC}`, {
      method: 'POST',
      headers: { ...headers(settings.key), 'Content-Type': 'application/json' },
      body: JSON.stringify({ batch_size: size }),
      cache: 'no-store',
      redirect: 'error',
      signal: signal(),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, error: 'unavailable' };
    }
    const rows = (await response.json()) as Array<{ id?: unknown; object_path?: unknown }>;
    const expired = (Array.isArray(rows) ? rows : []).flatMap((row) =>
      isAttachmentUuid(row.id) && typeof row.object_path === 'string'
        ? [{ id: row.id, objectPath: row.object_path }]
        : [],
    );
    return { ok: true, data: expired };
  } catch {
    return { ok: false, error: 'unavailable' };
  }
}

/** Remove expired metadata rows by id after their objects were deleted. */
export async function deleteExpiredAttachments(ids: string[]): Promise<number> {
  const settings = config();
  if (!settings) return 0;
  const safe = ids.filter(isAttachmentUuid).slice(0, 500);
  if (safe.length === 0) return 0;
  const list = safe.map((id) => encodeURIComponent(id)).join(',');
  try {
    const response = await fetch(`${settings.url}/rest/v1/${EPHEMERAL_ATTACHMENTS_TABLE}?id=in.(${list})`, {
      method: 'DELETE',
      headers: headers(settings.key, { Prefer: 'return=representation' }),
      cache: 'no-store',
      redirect: 'error',
      signal: signal(),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return 0;
    }
    const rows = (await response.json().catch(() => [])) as unknown;
    return Array.isArray(rows) ? rows.length : safe.length;
  } catch {
    return 0;
  }
}

/** True when the record's declared size matches what Storage actually holds. */
export function storedSizeMatches(record: EphemeralAttachmentRecord, info: StoredObjectInfo): boolean {
  return info.size === record.sizeBytes;
}
