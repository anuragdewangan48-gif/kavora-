import { processAttachments, AttachmentProcessingError } from '@/server/attachments/process';
import { MAX_ATTACHMENT_REQUEST_BYTES } from '@/features/attachments/contracts';
import { crossOriginRejectionResponse, isSameOriginRequest } from '@/lib/same-origin';
import {
  chatRateLimiter,
  contentLengthExceeds,
  getClientKey,
  payloadTooLargeResponse,
  rateLimitResponse,
  readJsonBody,
} from '@/lib/ai/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;
/** Base64 attachment JSON is bounded to the 4 MiB per-request budget. */
export const ATTACHMENT_REQUEST_MAX_BYTES = MAX_ATTACHMENT_REQUEST_BYTES;
/**
 * Photos no longer travel through this route: the browser uploads them directly
 * to the private `kavora-ephemeral-attachments` bucket with a short-lived signed
 * URL from `/api/attachments/sign`, then `/api/attachments/complete` verifies
 * the stored object. This route keeps handling documents (PDF, Office, text,
 * archives) with the unchanged 4 MiB JSON budget. The body handler still accepts
 * images so older clients and direct API callers keep working; their limits are
 * the shared image limits rather than the document limits.
 */

function errorResponse(message: string, code: string, status: number): Response {
  return Response.json(
    { error: { code, message } },
    { status, headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function POST(request: Request): Promise<Response> {
  if (!isSameOriginRequest(request)) return crossOriginRejectionResponse();
  if (contentLengthExceeds(request, ATTACHMENT_REQUEST_MAX_BYTES)) {
    return payloadTooLargeResponse('Each attachment request must be 4 MiB or less.');
  }
  const limit = await chatRateLimiter.checkAsync(getClientKey(request));
  if (!limit.allowed) {
    const response = rateLimitResponse(limit, 'Too many attachment requests. Please wait and try again.');
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }
  const parsed = await readJsonBody(request, ATTACHMENT_REQUEST_MAX_BYTES);
  if (!parsed.ok) {
    if (parsed.status === 413) {
      return payloadTooLargeResponse('Each attachment request must be 4 MiB or less.');
    }
    return errorResponse('Request body must contain valid JSON.', 'INVALID_JSON', 400);
  }
  try {
    const raw =
      parsed.value && typeof parsed.value === 'object' && 'attachments' in parsed.value
        ? (parsed.value as { attachments: unknown }).attachments
        : undefined;
    const attachments = await processAttachments(raw);
    return Response.json({ attachments }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const safe =
      error instanceof AttachmentProcessingError
        ? error
        : new AttachmentProcessingError('Attachment processing failed.');
    const status = safe.code.includes('TOO_LARGE')
      ? 413
      : safe.code === 'ATTACHMENT_UNREADABLE'
        ? 422
        : 400;
    return errorResponse(safe.message, safe.code, status);
  }
}
