import { isAttachmentUuid } from '@/features/attachments/contracts';
import { deleteAttachmentRecord, findAttachmentRecord } from '@/server/attachments/records';
import { getOwner, withOwnerCookie } from '@/server/identity/owner';
import { isSameOriginRequest, crossOriginRejectionResponse } from '@/lib/same-origin';
import {
  chatRateLimiter,
  getClientKey,
  rateLimitResponse,
} from '@/lib/ai/rate-limit';
import { isStorageConfigured, removeObjects } from '@/server/supabase/storage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Next.js hands dynamic route params to the handler as a promise. Tests call
 * these handlers directly and may pass a plain object, so accept both shapes.
 */
export type AttachmentRouteParams = { id: string } | Promise<{ id: string }>;

function errorResponse(message: string, code: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * DELETE /api/attachments/[id]
 *
 * Cancels or removes one owner-scoped upload: the Storage object is deleted
 * first (so a failure can never orphan a file), then the metadata row. A
 * foreign or unknown id answers exactly like a missing one — this route never
 * reveals whether someone else's asset exists.
 */
export async function DELETE(
  request: Request,
  context: { params: AttachmentRouteParams },
): Promise<Response> {
  if (!isSameOriginRequest(request)) return crossOriginRejectionResponse();
  const limit = await chatRateLimiter.checkAsync(getClientKey(request));
  if (!limit.allowed) {
    const response = rateLimitResponse(limit, 'Too many requests. Please wait and try again.');
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }
  const params = await context.params;
  const rawId = typeof params?.id === 'string' ? params.id.trim() : '';
  if (!isAttachmentUuid(rawId)) {
    return errorResponse('That file reference is invalid.', 'INVALID_ATTACHMENTS', 400);
  }

  const owner = await getOwner(request);
  const respond = (response: Response) => withOwnerCookie(response, owner);

  if (!isStorageConfigured()) {
    return respond(errorResponse('Attachment storage is not configured on this deployment.', 'STORAGE_UNAVAILABLE', 503));
  }

  const found = await findAttachmentRecord(rawId, owner.ownerId);
  if (!found.ok) {
    return respond(errorResponse('File storage is temporarily unavailable. Please try again.', 'STORAGE_UNAVAILABLE', 503));
  }
  const record = found.data;
  if (!record) {
    // Unknown and foreign ids are indistinguishable on purpose.
    return respond(errorResponse('That upload could not be found.', 'ATTACHMENT_NOT_FOUND', 404));
  }

  const removed = await removeObjects([record.objectPath]);
  if (!removed.ok) {
    // Keep the row so the delete can be retried and the expiry sweep still
    // owns the object; never leave metadata claiming a file that is gone.
    return respond(errorResponse('That upload could not be removed right now. Try again.', 'STORAGE_UNAVAILABLE', 503));
  }
  const deleted = await deleteAttachmentRecord(record.id, owner.ownerId);
  if (!deleted) {
    return respond(errorResponse('That upload could not be removed right now. Try again.', 'STORAGE_UNAVAILABLE', 503));
  }
  return respond(Response.json({ ok: true }, { status: 200, headers: { 'Cache-Control': 'no-store' } }));
}
