import {
  attachmentKind,
  isAttachmentUuid,
  validateStorageAttachmentIds,
} from '@/features/attachments/contracts';
import {
  findAttachmentRecord,
  updateAttachmentProcessing,
  updateAttachmentStatus,
} from '@/server/attachments/records';
import { needsProcessing, processStoredAttachment } from '@/server/attachments/processing';
import { verifyAttachmentContent } from '@/server/attachments/process';
import { getOwner, withOwnerCookie } from '@/server/identity/owner';
import { isSameOriginRequest, crossOriginRejectionResponse } from '@/lib/same-origin';
import {
  chatRateLimiter,
  contentLengthExceeds,
  getClientKey,
  payloadTooLargeResponse,
  rateLimitResponse,
  readJsonBody,
} from '@/lib/ai/rate-limit';
import {
  getObjectInfo,
  isSafeObjectPath,
  isStorageConfigured,
  downloadObjectWindow,
} from '@/server/supabase/storage';
import { resolveAttachmentLimits } from '@/server/attachments/limits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/**
 * Verification is a bounded window read plus two metadata calls, but the
 * processing pass (text extraction, media metadata, an audio transcript) can
 * take real time — keep it well inside Vercel's ceiling while never touching
 * the chat route's budget.
 */
export const maxDuration = 120;
/** One opaque id per file; this route never receives file bytes. */
const COMPLETE_REQUEST_MAX_BYTES = 8 * 1024;

export type CompletedAttachment = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: string;
  processingStatus: 'ready' | 'partial' | 'failed' | 'pending';
  processingError?: string;
  meta?: Record<string, unknown>;
};

function errorResponse(message: string, code: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * POST /api/attachments/complete
 *
 * Verifies one finished direct upload before Kavora treats it as ready, then
 * runs (once) the bounded processing pass whose result is cached on the row.
 * A browser's "upload succeeded" is never trusted on its own: the record must
 * belong to this owner, be unexpired, and the stored object must exist with
 * the declared byte size and content that really is the claimed file type —
 * detected from actual bytes, not the filename.
 */
export async function POST(request: Request): Promise<Response> {
  if (!isSameOriginRequest(request)) return crossOriginRejectionResponse();
  if (contentLengthExceeds(request, COMPLETE_REQUEST_MAX_BYTES)) {
    return payloadTooLargeResponse('Upload completion requests must be 8 KB or less.');
  }
  const limit = await chatRateLimiter.checkAsync(getClientKey(request));
  if (!limit.allowed) {
    const response = rateLimitResponse(limit, 'Too many requests. Please wait and try again.');
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }
  const parsed = await readJsonBody(request, COMPLETE_REQUEST_MAX_BYTES);
  if (!parsed.ok) {
    if (parsed.status === 413) return payloadTooLargeResponse('Upload completion requests must be 8 KB or less.');
    return errorResponse('Request body must contain valid JSON.', 'INVALID_JSON', 400);
  }
  const owner = await getOwner(request);
  const respond = (response: Response) => withOwnerCookie(response, owner);

  if (!isStorageConfigured()) {
    return respond(errorResponse('Attachment storage is not configured on this deployment.', 'STORAGE_UNAVAILABLE', 503));
  }

  const limits = resolveAttachmentLimits();
  const value = parsed.value as { id?: unknown; ids?: unknown } | null;
  const rawIds = Array.isArray(value?.ids) ? value.ids : value?.id !== undefined ? [value.id] : undefined;
  const validated = validateStorageAttachmentIds(rawIds, limits.maxAttachments, 'Attachment');
  if (!validated.ok || validated.ids.length === 0) {
    return respond(errorResponse(validated.ok ? 'Provide the uploaded file id.' : validated.message, 'INVALID_ATTACHMENTS', 400));
  }

  const completed: CompletedAttachment[] = [];
  for (const id of validated.ids) {
    if (!isAttachmentUuid(id)) {
      return respond(errorResponse('That file reference is invalid.', 'INVALID_ATTACHMENTS', 400));
    }
    const found = await findAttachmentRecord(id, owner.ownerId);
    if (!found.ok) {
      return respond(errorResponse('File storage is temporarily unavailable. Please try again.', 'STORAGE_UNAVAILABLE', 503));
    }
    const record = found.data;
    // Unknown, foreign and deleted ids are all reported identically.
    if (!record) {
      return respond(errorResponse('That upload could not be found. Attach it again.', 'ATTACHMENT_NOT_FOUND', 404));
    }
    if (Date.parse(record.expiresAt) <= Date.now()) {
      return respond(errorResponse('That upload expired. Attach it again.', 'ATTACHMENT_EXPIRED', 410));
    }
    if (record.sizeBytes > limits.maxFileBytes) {
      return respond(
        errorResponse(
          'That file is larger than the supported upload limit.',
          'ATTACHMENT_TOO_LARGE',
          413,
        ),
      );
    }
    if (!isSafeObjectPath(record.objectPath)) {
      return respond(errorResponse('That upload is not a supported file.', 'INVALID_ATTACHMENT_TYPE', 400));
    }
    // The kind is derived from the stored name + MIME (server-side truth), so
    // a stale `media_kind` column can never mis-route content verification.
    const kind = attachmentKind(record.originalName, record.mimeType);
    if (!kind) {
      return respond(errorResponse('That upload is not a supported file.', 'INVALID_ATTACHMENT_TYPE', 400));
    }
    const info = await getObjectInfo(record.objectPath);
    if (!info) {
      return respond(
        errorResponse(
          'The file did not finish uploading. Retry the upload.',
          'ATTACHMENT_NOT_UPLOADED',
          409,
        ),
      );
    }
    if (info.size !== record.sizeBytes) {
      return respond(
        errorResponse(
          'The uploaded file size does not match what was sent. Retry the upload.',
          'ATTACHMENT_SIZE_MISMATCH',
          409,
        ),
      );
    }
    // Read only the first bytes back so the stored object's real format is
    // verified from its magic numbers — a 30 MB video never gets downloaded
    // just to be checked.
    const head = await downloadObjectWindow(record.objectPath, { maxBytes: 64 * 1024 });
    if (!head) {
      return respond(
        errorResponse('The file could not be verified after upload. Retry the upload.', 'ATTACHMENT_NOT_UPLOADED', 409),
      );
    }
    if (!verifyAttachmentContent(head, record.originalName, kind)) {
      return respond(errorResponse('The uploaded file content does not match its file type.', 'INVALID_ATTACHMENT_TYPE', 400));
    }

    if (record.status === 'pending') {
      const updated = await updateAttachmentStatus(record.id, owner.ownerId, 'uploaded');
      if (!updated.ok) {
        return respond(errorResponse('File storage is temporarily unavailable. Please try again.', 'STORAGE_UNAVAILABLE', 503));
      }
    }

    // Bounded processing pass, idempotent: already-processed rows return their
    // cached outcome, `failed` rows are retried (an upstream blip should not
    // wedge an attachment forever), and `pending` rows run for the first time.
    let outcome: Awaited<ReturnType<typeof processStoredAttachment>> | null = null;
    if (needsProcessing(record)) {
      outcome = await processStoredAttachment(record, {
        signal: request.signal,
        force: record.processingStatus === 'failed',
      });
      // Best-effort cache write: a failed persist simply means hydration runs
      // the same bounded pass again instead of reading the cache.
      await updateAttachmentProcessing(record.id, owner.ownerId, {
        status: outcome.status,
        error: outcome.error,
        content: outcome.content,
        meta: outcome.meta,
      });
    }

    completed.push({
      id: record.id,
      name: record.originalName,
      mimeType: record.mimeType,
      size: record.sizeBytes,
      kind,
      processingStatus: outcome?.status ?? (record.processingStatus === 'pending' ? 'pending' : record.processingStatus),
      ...(outcome?.error ? { processingError: outcome.error } : {}),
      ...(outcome?.meta ? { meta: outcome.meta } : {}),
    });
  }

  return respond(
    Response.json({ attachments: completed }, { status: 200, headers: { 'Cache-Control': 'no-store' } }),
  );
}
