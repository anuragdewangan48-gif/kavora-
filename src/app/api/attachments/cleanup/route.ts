import { timingSafeEqual } from 'node:crypto';
import {
  ATTACHMENT_CLEANUP_BATCH,
  deleteExpiredAttachments,
  isAttachmentStoreConfigured,
  listExpiredAttachments,
} from '@/server/attachments/records';
import { isStorageConfigured, removeObjects } from '@/server/supabase/storage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/** Bounded work per invocation so the cron job stays inside its budget. */
const CLEANUP_MAX_BATCHES = 5;

/**
 * Protected, owner-independent expiry sweep for ephemeral photos.
 *
 * Vercel Cron invokes this with `Authorization: Bearer $CRON_SECRET`. It is not
 * a public endpoint: without a matching secret it answers 401 and does nothing.
 * The sweep is two-phase so a Storage failure never orphans an object — the
 * object is deleted first, then the metadata row that referenced it.
 */
function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return false;
  const header = request.headers.get('authorization')?.trim() ?? '';
  const expected = `Bearer ${secret}`;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function unauthorized(): Response {
  return Response.json(
    { error: { code: 'UNAUTHORIZED', message: 'A cron secret is required.' } },
    { status: 401, headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function GET(request: Request): Promise<Response> {
  if (!authorized(request)) return unauthorized();
  if (!isAttachmentStoreConfigured() || !isStorageConfigured()) {
    return Response.json(
      { error: { code: 'STORAGE_UNAVAILABLE', message: 'Photo storage is not configured.' } },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  let deletedRows = 0;
  let deletedObjects = 0;
  let batches = 0;
  const failures: string[] = [];

  for (let index = 0; index < CLEANUP_MAX_BATCHES; index += 1) {
    const expired = await listExpiredAttachments(ATTACHMENT_CLEANUP_BATCH);
    if (!expired.ok) {
      failures.push('list_unavailable');
      break;
    }
    if (expired.data.length === 0) break;
    batches += 1;
    const removed = await removeObjects(expired.data.map((entry) => entry.objectPath));
    if (!removed.ok) {
      // Keep the metadata so the next run retries the object deletion.
      failures.push('storage_delete_failed');
      break;
    }
    deletedObjects += removed.removed;
    deletedRows += await deleteExpiredAttachments(expired.data.map((entry) => entry.id));
    if (expired.data.length < ATTACHMENT_CLEANUP_BATCH) break;
  }

  return Response.json(
    { deletedObjects, deletedRows, batches, failures },
    { status: 200, headers: { 'Cache-Control': 'no-store' } },
  );
}
