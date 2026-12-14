/**
 * Owner-scoped metadata for directly uploaded photos.
 *
 * Every operation goes through PostgREST with the service_role credential and
 * always scopes by `owner_id`, so one guest can never read, complete, hydrate or
 * delete another guest's upload. The table has RLS enabled with no grants for
 * `anon`/`authenticated`; the browser can only reach it through the routes in
 * `src/app/api/attachments/`.
 */
import type { StoredObjectInfo } from '@/server/supabase/storage';
import { resolveSecureSupabaseUrl } from '@/server/supabase/url-policy';
import { isAttachmentUuid } from '@/features/attachments/contracts';

export const EXPIRED_ATTACHMENTS_RPC = 'kavora_expired_attachments';

const EPHEMERAL_ATTACHMENTS_TABLE = 'kavora_ephemeral_attachments';
/** Owner-independent expiry sweep batch, kept small so one cron run stays bounded. */
export const ATTACHMENT_CLEANUP_BATCH = 100;

export type EphemeralAttachmentStatus = 'pending' | 'uploaded' | 'used';

export type EphemeralAttachmentRecord = {
  id: string;
  ownerId: string;
  objectPath: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  status: EphemeralAttachmentStatus;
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
  created_at: string;
  expires_at: string;
};

function toRecord(row: Row): EphemeralAttachmentRecord | null {
  const sizeBytes = typeof row.size_bytes === 'string' ? Number(row.size_bytes) : row.size_bytes;
  if (!isAttachmentUuid(row.id) || !row.owner_id || !row.object_path) return null;
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return null;
  if (!['pending', 'uploaded', 'used'].includes(row.status)) return null;
  return {
    id: row.id,
    ownerId: row.owner_id,
    objectPath: row.object_path,
    originalName: row.original_name,
    mimeType: row.mime_type,
    sizeBytes,
    status: row.status,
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

/** Read one record, scoped to its owner. A foreign or unknown id reads as `null`. */
export async function findAttachmentRecord(
  id: string,
  ownerId: string,
): Promise<StoreResult<EphemeralAttachmentRecord | null>> {
  const settings = config();
  if (!settings) return { ok: false, error: 'unavailable' };
  if (!isAttachmentUuid(id) || !ownerId) return { ok: true, data: null };
  const query = `select=id,owner_id,object_path,original_name,mime_type,size_bytes,status,created_at,expires_at&id=eq.${encodeURIComponent(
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
  const query = `select=id,owner_id,object_path,original_name,mime_type,size_bytes,status,created_at,expires_at&id=in.(${list})&owner_id=eq.${encodeURIComponent(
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
