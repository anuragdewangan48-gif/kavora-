import { randomUUID } from 'node:crypto';
import {
  ATTACHMENT_EXPIRY_MS,
  MAX_IMAGE_ATTACHMENTS,
  MAX_TOTAL_IMAGE_ATTACHMENT_BYTES,
  extensionOf,
  imageAttachmentErrors,
  isAllowedStorageImageMime,
  normalizedMimeType,
  sanitizeAttachmentName,
  validateAttachment,
  type SignedImageUpload,
} from '@/features/attachments/contracts';
import { insertAttachmentRecord, isEphemeralBucketReady } from '@/server/attachments/records';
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
  createSignedUploadUrl,
  isSafeObjectPath,
  isStorageConfigured,
} from '@/server/supabase/storage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/** Signing is cheap; only metadata crosses this route, never a photo. */
const SIGN_REQUEST_MAX_BYTES = 64 * 1024;

type SignRequestItem = { name?: unknown; size?: unknown; type?: unknown };

function errorResponse(message: string, code: string, status: number): Response {
  return Response.json(
    { error: { code, message } },
    { status, headers: { 'Cache-Control': 'no-store' } },
  );
}

const EXTENSION_BY_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/avif': '.avif',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
};

/**
 * Derive the stored extension from the allowed MIME type, never from the
 * user's filename: the object key is server-owned.
 */
function storageExtension(name: string, mimeType: string): string {
  const mapped = EXTENSION_BY_MIME[mimeType];
  if (mapped) return mapped;
  const extension = extensionOf(name);
  return /^\.[a-z0-9]{1,5}$/.test(extension) ? extension : '.img';
}

/**
 * POST /api/attachments/sign
 *
 * Issues one short-lived, path-bound Supabase signed upload URL per photo. The
 * browser uploads the bytes directly to Storage; no image ever transits this
 * route. Metadata (owner, object path, declared size, expiry) is persisted so
 * `/api/attachments/complete` and `/api/chat` can verify the upload later.
 */
export async function POST(request: Request): Promise<Response> {
  if (!isSameOriginRequest(request)) return crossOriginRejectionResponse();
  if (contentLengthExceeds(request, SIGN_REQUEST_MAX_BYTES)) {
    return payloadTooLargeResponse('Photo metadata requests must be 64 KB or less.');
  }
  const limit = await chatRateLimiter.checkAsync(getClientKey(request));
  if (!limit.allowed) {
    const response = rateLimitResponse(limit, 'Too many photo uploads. Please wait and try again.');
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }
  const parsed = await readJsonBody(request, SIGN_REQUEST_MAX_BYTES);
  if (!parsed.ok) {
    if (parsed.status === 413) return payloadTooLargeResponse('Photo metadata requests must be 64 KB or less.');
    return errorResponse('Request body must contain valid JSON.', 'INVALID_JSON', 400);
  }

  const owner = await getOwner(request);
  const respond = (response: Response) => withOwnerCookie(response, owner);

  if (!isStorageConfigured()) {
    return respond(
      errorResponse(
        'Photo storage is not configured on this deployment.',
        'STORAGE_UNAVAILABLE',
        503,
      ),
    );
  }
  // The bucket is created by the migration only where Supabase Storage exists.
  // Never hand out an upload URL for a bucket that was never provisioned.
  if (!(await isEphemeralBucketReady())) {
    return respond(
      errorResponse(
        'Photo uploads are not available on this deployment yet.',
        'STORAGE_UNAVAILABLE',
        503,
      ),
    );
  }

  const files =
    parsed.value && typeof parsed.value === 'object' && 'files' in parsed.value
      ? (parsed.value as { files: unknown }).files
      : undefined;
  if (!Array.isArray(files) || files.length === 0) {
    return respond(errorResponse('Provide the photos to upload.', 'INVALID_ATTACHMENTS', 400));
  }
  if (files.length > MAX_IMAGE_ATTACHMENTS) {
    // Never silently drop the 11th photo.
    return respond(
      errorResponse(
        `Attach up to ${MAX_IMAGE_ATTACHMENTS} photos per message. Remove ${
          files.length - MAX_IMAGE_ATTACHMENTS
        } before uploading.`,
        'TOO_MANY_IMAGES',
        400,
      ),
    );
  }

  const accepted: Array<{ name: string; mimeType: string; size: number }> = [];
  for (const item of files as SignRequestItem[]) {
    if (!item || typeof item !== 'object') {
      return respond(errorResponse('Photo metadata is malformed.', 'INVALID_ATTACHMENTS', 400));
    }
    const name = sanitizeAttachmentName(typeof item.name === 'string' ? item.name : 'photo');
    const size = typeof item.size === 'number' ? item.size : Number.NaN;
    const type = typeof item.type === 'string' ? item.type : '';
    const validation = validateAttachment({ name, size, type });
    if (!validation.ok) {
      return respond(errorResponse(validation.message, 'INVALID_ATTACHMENTS', 400));
    }
    if (validation.kind !== 'image') {
      return respond(
        errorResponse(
          `${name} is not a photo. Documents use the normal attachment upload.`,
          'INVALID_ATTACHMENTS',
          400,
        ),
      );
    }
    const mimeType = normalizedMimeType(name, type);
    if (!isAllowedStorageImageMime(mimeType)) {
      return respond(
        errorResponse(
          `${name} has an unsupported image format. Convert it to JPEG, PNG, WebP, HEIC, AVIF, GIF, BMP or TIFF.`,
          'INVALID_IMAGE_TYPE',
          400,
        ),
      );
    }
    accepted.push({ name, mimeType, size });
  }

  const budgetErrors = imageAttachmentErrors(accepted);
  if (budgetErrors.length) {
    return respond(errorResponse(budgetErrors[0]!, 'IMAGE_BUDGET_EXCEEDED', 400));
  }
  const totalBytes = accepted.reduce((sum, file) => sum + file.size, 0);
  if (totalBytes > MAX_TOTAL_IMAGE_ATTACHMENT_BYTES) {
    return respond(
      errorResponse('Photos must total 50 MiB or less.', 'IMAGE_BUDGET_EXCEEDED', 413),
    );
  }

  const inserted: string[] = [];
  const uploads: SignedImageUpload[] = [];
  try {
    for (const file of accepted) {
      const id = randomUUID();
      // Server-generated path: owner-scoped, random, and never client-supplied.
      const objectPath = `owners/${owner.ownerId}/${id}${storageExtension(file.name, file.mimeType)}`;
      if (!isSafeObjectPath(objectPath)) {
        throw new Error('unsafe path');
      }
      const expiresAt = new Date(Date.now() + ATTACHMENT_EXPIRY_MS).toISOString();
      const record = await insertAttachmentRecord({
        id,
        ownerId: owner.ownerId,
        objectPath,
        originalName: file.name,
        mimeType: file.mimeType,
        sizeBytes: file.size,
        status: 'pending',
        createdAt: new Date().toISOString(),
        expiresAt,
      });
      if (!record.ok) {
        return respond(
          errorResponse(
            'Photo uploads are temporarily unavailable. Please try again.',
            'STORAGE_UNAVAILABLE',
            503,
          ),
        );
      }
      inserted.push(id);
      const signed = await createSignedUploadUrl(objectPath);
      if (!signed) {
        return respond(
          errorResponse(
            'Photo uploads are temporarily unavailable. Please try again.',
            'STORAGE_UNAVAILABLE',
            503,
          ),
        );
      }
      uploads.push({
        id,
        objectPath,
        signedUrl: signed.signedUrl,
        token: signed.token,
        expiresAt,
      });
    }
  } catch {
    return respond(
      errorResponse('Photo uploads are temporarily unavailable. Please try again.', 'STORAGE_UNAVAILABLE', 503),
    );
  }

  return respond(
    Response.json(
      { uploads },
      { status: 200, headers: { 'Cache-Control': 'no-store' } },
    ),
  );
}
