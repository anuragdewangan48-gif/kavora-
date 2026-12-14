import {
  isAllowedStorageImageMime,
  isAttachmentUuid,
  validateImageAttachmentIds,
} from '@/features/attachments/contracts';
import {
  findAttachmentRecord,
  updateAttachmentStatus,
} from '@/server/attachments/records';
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
  downloadObject,
  getObjectInfo,
  isSafeObjectPath,
  isStorageConfigured,
  sniffImageMime,
} from '@/server/supabase/storage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/** One opaque id per photo; this route never receives image bytes. */
const COMPLETE_REQUEST_MAX_BYTES = 8 * 1024;

export type CompletedImageAttachment = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
};

function errorResponse(message: string, code: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * POST /api/attachments/complete
 *
 * Verifies one finished direct upload before Kavora treats the photo as ready.
 * A browser's "upload succeeded" is never trusted on its own: the record must
 * belong to this owner, be unexpired, and the stored object must exist with the
 * declared byte size and an image payload detected from its actual bytes.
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
    return respond(errorResponse('Photo storage is not configured on this deployment.', 'STORAGE_UNAVAILABLE', 503));
  }

  const value = parsed.value as { id?: unknown; ids?: unknown } | null;
  const rawIds = Array.isArray(value?.ids) ? value.ids : value?.id !== undefined ? [value.id] : undefined;
  const validated = validateImageAttachmentIds(rawIds);
  if (!validated.ok || validated.ids.length === 0) {
    return respond(errorResponse(validated.ok ? 'Provide the uploaded photo id.' : validated.message, 'INVALID_ATTACHMENTS', 400));
  }

  const completed: CompletedImageAttachment[] = [];
  for (const id of validated.ids) {
    if (!isAttachmentUuid(id)) {
      return respond(errorResponse('That photo reference is invalid.', 'INVALID_ATTACHMENTS', 400));
    }
    const found = await findAttachmentRecord(id, owner.ownerId);
    if (!found.ok) {
      return respond(errorResponse('Photo storage is temporarily unavailable. Please try again.', 'STORAGE_UNAVAILABLE', 503));
    }
    const record = found.data;
    // Unknown, foreign and deleted ids are all reported identically.
    if (!record) {
      return respond(errorResponse('That photo upload could not be found. Attach it again.', 'ATTACHMENT_NOT_FOUND', 404));
    }
    if (Date.parse(record.expiresAt) <= Date.now()) {
      return respond(errorResponse('That photo upload expired. Attach it again.', 'ATTACHMENT_EXPIRED', 410));
    }
    if (!isAllowedStorageImageMime(record.mimeType) || !isSafeObjectPath(record.objectPath)) {
      return respond(errorResponse('That photo upload is not a supported image.', 'INVALID_IMAGE_TYPE', 400));
    }
    const info = await getObjectInfo(record.objectPath);
    if (!info) {
      return respond(
        errorResponse(
          'The photo did not finish uploading. Retry the upload.',
          'ATTACHMENT_NOT_UPLOADED',
          409,
        ),
      );
    }
    if (info.size !== record.sizeBytes) {
      return respond(
        errorResponse(
          'The uploaded photo size does not match what was sent. Retry the upload.',
          'ATTACHMENT_SIZE_MISMATCH',
          409,
        ),
      );
    }
    // Read the first bytes back so the stored object's real format is verified,
    // not just its declared MIME type. The whole object is already size-checked.
    const bytes = await downloadObject(record.objectPath, { maxBytes: record.sizeBytes });
    if (!bytes || bytes.length !== record.sizeBytes) {
      return respond(
        errorResponse('The photo could not be verified after upload. Retry the upload.', 'ATTACHMENT_NOT_UPLOADED', 409),
      );
    }
    const sniffed = sniffImageMime(bytes);
    if (!sniffed || !isAllowedStorageImageMime(sniffed)) {
      return respond(errorResponse('The uploaded file is not a supported image.', 'INVALID_IMAGE_TYPE', 400));
    }
    const updated = await updateAttachmentStatus(record.id, owner.ownerId, 'uploaded');
    if (!updated.ok) {
      return respond(errorResponse('Photo storage is temporarily unavailable. Please try again.', 'STORAGE_UNAVAILABLE', 503));
    }
    completed.push({
      id: record.id,
      name: record.originalName,
      mimeType: sniffed,
      size: record.sizeBytes,
    });
  }

  return respond(
    Response.json({ attachments: completed }, { status: 200, headers: { 'Cache-Control': 'no-store' } }),
  );
}
