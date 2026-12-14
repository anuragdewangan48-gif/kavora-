import { randomUUID } from 'node:crypto';
import {
  ATTACHMENT_EXPIRY_MS,
  ATTACHMENT_MIME_BY_EXTENSION,
  extensionOf,
  isAllowedStorageUploadMime,
  normalizedMimeType,
  sanitizeAttachmentName,
  validateAttachment,
  type AttachmentKind,
  type SignedImageUpload,
} from '@/features/attachments/contracts';
import {
  countPendingUploads,
  deleteAttachmentRecord,
  findAttachmentRecordByKey,
  insertAttachmentRecord,
  isEphemeralBucketReady,
  ownerStorageUsage,
} from '@/server/attachments/records';
import { resolveAttachmentLimits } from '@/server/attachments/limits';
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
  removeObjects,
} from '@/server/supabase/storage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/** Signing is cheap; only metadata crosses this route, never file bytes. */
const SIGN_REQUEST_MAX_BYTES = 64 * 1024;

type SignRequestItem = { name?: unknown; size?: unknown; type?: unknown; uploadKey?: unknown };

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
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/rtf': '.rtf',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'text/csv': '.csv',
  'text/tab-separated-values': '.tsv',
  'application/zip': '.zip',
  'application/epub+zip': '.epub',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
  'audio/webm': '.weba',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'video/x-matroska': '.mkv',
};

/**
 * Derive the stored extension from the allowed MIME type, never from the
 * user's filename: the object key is server-owned.
 */
function storageExtension(name: string, mimeType: string): string {
  const mapped = EXTENSION_BY_MIME[mimeType];
  if (mapped) return mapped;
  const extension = extensionOf(name);
  return /^\.[a-z0-9]{1,5}$/.test(extension) ? extension : '.bin';
}

/**
 * Resolve the MIME that will be stored for this file. A browser-reported type
 * wins when it is on the allowlist; otherwise the filename's extension may
 * supply it (browsers often report `application/octet-stream` for archives and
 * media). Content sniffing at `/api/attachments/complete` is the real gate —
 * this only decides what the bucket will accept.
 */
function allowedMimeFor(name: string, type: string): string | null {
  const reported = normalizedMimeType(name, type);
  if (isAllowedStorageUploadMime(reported)) return reported;
  const derived = ATTACHMENT_MIME_BY_EXTENSION[extensionOf(name)];
  if (derived && isAllowedStorageUploadMime(derived)) return derived;
  return null;
}

const UPLOAD_KEY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

function megabytes(bytes: number): string {
  const mb = bytes / 1_000_000;
  return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`;
}

/**
 * POST /api/attachments/sign
 *
 * Issues short-lived, path-bound Supabase signed upload URLs for a message's
 * files (documents, images, audio and video). The browser uploads the bytes
 * directly to Storage; no file content ever transits this route. Metadata
 * (owner, object path, declared size, media kind, expiry) is persisted so
 * `/api/attachments/complete` and `/api/chat` can verify the upload later.
 *
 * Idempotent: a file that carries an `uploadKey` re-uses its existing pending
 * row and object path on retry, so a retried sign can never register a
 * duplicate upload (and stale bytes from an interrupted attempt are cleared
 * before the fresh URL is issued).
 */
export async function POST(request: Request): Promise<Response> {
  if (!isSameOriginRequest(request)) return crossOriginRejectionResponse();
  if (contentLengthExceeds(request, SIGN_REQUEST_MAX_BYTES)) {
    return payloadTooLargeResponse('Upload metadata requests must be 64 KB or less.');
  }
  const limit = await chatRateLimiter.checkAsync(getClientKey(request));
  if (!limit.allowed) {
    const response = rateLimitResponse(limit, 'Too many uploads. Please wait and try again.');
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }
  const parsed = await readJsonBody(request, SIGN_REQUEST_MAX_BYTES);
  if (!parsed.ok) {
    if (parsed.status === 413)
      return payloadTooLargeResponse('Upload metadata requests must be 64 KB or less.');
    return errorResponse('Request body must contain valid JSON.', 'INVALID_JSON', 400);
  }

  const owner = await getOwner(request);
  const respond = (response: Response) => withOwnerCookie(response, owner);
  const limits = resolveAttachmentLimits();

  if (!isStorageConfigured()) {
    return respond(
      errorResponse(
        'Attachment storage is not configured on this deployment.',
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
        'File uploads are not available on this deployment yet.',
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
    return respond(errorResponse('Provide the files to upload.', 'INVALID_ATTACHMENTS', 400));
  }
  if (files.length > limits.maxAttachments) {
    // Never silently drop the extra file.
    return respond(
      errorResponse(
        `Attach up to ${limits.maxAttachments} files per message. Remove ${files.length - limits.maxAttachments} before uploading.`,
        'TOO_MANY_ATTACHMENTS',
        400,
      ),
    );
  }

  type AcceptedFile = {
    name: string;
    mimeType: string;
    size: number;
    kind: AttachmentKind;
    uploadKey: string | null;
  };
  const accepted: AcceptedFile[] = [];
  for (const item of files as SignRequestItem[]) {
    if (!item || typeof item !== 'object') {
      return respond(errorResponse('File metadata is malformed.', 'INVALID_ATTACHMENTS', 400));
    }
    const name = sanitizeAttachmentName(typeof item.name === 'string' ? item.name : 'file');
    const size = typeof item.size === 'number' ? item.size : Number.NaN;
    const type = typeof item.type === 'string' ? item.type : '';
    const validation = validateAttachment({ name, size, type });
    if (!validation.ok) {
      return respond(errorResponse(validation.message, 'INVALID_ATTACHMENTS', 400));
    }
    // Operator-tightened per-file cap (never above the shared 30 MB constant).
    if (size > limits.maxFileBytes) {
      return respond(
        errorResponse(
          `File too large. This deployment supports files up to ${megabytes(limits.maxFileBytes)} each.`,
          'ATTACHMENT_TOO_LARGE',
          413,
        ),
      );
    }
    const mimeType = allowedMimeFor(name, type);
    if (!mimeType) {
      return respond(
        errorResponse(
          `${name} has an unsupported format. Convert it to a supported document, image, audio, or video format.`,
          'INVALID_ATTACHMENT_TYPE',
          400,
        ),
      );
    }
    let uploadKey: string | null = null;
    if (item.uploadKey !== undefined && item.uploadKey !== null && item.uploadKey !== '') {
      if (typeof item.uploadKey !== 'string' || !UPLOAD_KEY_PATTERN.test(item.uploadKey)) {
        return respond(errorResponse('The upload key is invalid.', 'INVALID_ATTACHMENTS', 400));
      }
      uploadKey = item.uploadKey;
    }
    accepted.push({ name, mimeType, size, kind: validation.kind, uploadKey });
  }

  const imageCount = accepted.filter((file) => file.kind === 'image').length;
  if (imageCount > limits.maxImageAttachments) {
    return respond(
      errorResponse(
        `Attach up to ${limits.maxImageAttachments} photos per message. Remove ${imageCount - limits.maxImageAttachments} before uploading.`,
        'TOO_MANY_IMAGES',
        400,
      ),
    );
  }
  const totalBytes = accepted.reduce((sum, file) => sum + file.size, 0);
  if (totalBytes > limits.maxTotalBytes) {
    return respond(
      errorResponse(
        `Attachments must total ${megabytes(limits.maxTotalBytes)} or less.`,
        'ATTACHMENTS_TOO_LARGE',
        413,
      ),
    );
  }

  // Idempotent reuse: resolve upload keys first so quota and pending checks
  // only count rows that would actually be created.
  const reused = new Map<
    number,
    import('@/server/attachments/records').EphemeralAttachmentRecord
  >();
  for (const [index, file] of accepted.entries()) {
    if (!file.uploadKey) continue;
    const found = await findAttachmentRecordByKey(owner.ownerId, file.uploadKey);
    if (!found.ok) {
      return respond(
        errorResponse(
          'Uploads are temporarily unavailable. Please try again.',
          'STORAGE_UNAVAILABLE',
          503,
        ),
      );
    }
    const record = found.data;
    if (!record) continue;
    const expired = Date.parse(record.expiresAt) <= Date.now();
    if (expired) {
      // Clear the stale row (and its object) so the retry registers cleanly.
      await removeObjects([record.objectPath]).catch(() => ({ ok: false, removed: 0 }));
      await deleteAttachmentRecord(record.id, owner.ownerId);
      continue;
    }
    if (
      record.sizeBytes !== file.size ||
      record.mimeType !== file.mimeType ||
      record.originalName !== file.name
    ) {
      return respond(
        errorResponse(
          `The upload key for ${file.name} was already used for a different file.`,
          'UPLOAD_KEY_CONFLICT',
          409,
        ),
      );
    }
    reused.set(index, record);
  }

  const newFiles = accepted.filter((_, index) => !reused.has(index));
  if (newFiles.length > 0) {
    // Quota: combined bytes of this owner's live uploads plus the new rows.
    const usage = await ownerStorageUsage(owner.ownerId);
    if (!usage.ok) {
      return respond(
        errorResponse(
          'Uploads are temporarily unavailable. Please try again.',
          'STORAGE_UNAVAILABLE',
          503,
        ),
      );
    }
    const newBytes = newFiles.reduce((sum, file) => sum + file.size, 0);
    if (usage.data + newBytes > limits.ownerQuotaBytes) {
      return respond(
        errorResponse(
          `You've used ${megabytes(usage.data)} of your ${megabytes(
            limits.ownerQuotaBytes,
          )} attachment storage. Delete some files or wait for older uploads to expire before adding more.`,
          'STORAGE_QUOTA_EXCEEDED',
          413,
        ),
      );
    }
    const pending = await countPendingUploads(owner.ownerId);
    if (!pending.ok) {
      return respond(
        errorResponse(
          'Uploads are temporarily unavailable. Please try again.',
          'STORAGE_UNAVAILABLE',
          503,
        ),
      );
    }
    if (pending.data + newFiles.length > limits.maxPendingUploads) {
      return respond(
        errorResponse(
          `You have ${pending.data} uploads still in progress (limit ${limits.maxPendingUploads}). Wait for them to finish, or remove them and try again.`,
          'PENDING_UPLOAD_LIMIT',
          409,
        ),
      );
    }
  }

  const uploads: SignedImageUpload[] = [];
  try {
    for (const [index, file] of accepted.entries()) {
      const existing = reused.get(index);
      let id: string;
      let objectPath: string;
      let expiresAt: string;
      if (existing) {
        id = existing.id;
        objectPath = existing.objectPath;
        expiresAt = existing.expiresAt;
        if (existing.status !== 'pending') {
          // The prior attempt already verified this object. Let the client
          // re-run completion/processing, but never delete or overwrite bytes.
          uploads.push({ id, objectPath, expiresAt, alreadyUploaded: true });
          continue;
        }
        // An interrupted earlier attempt may have left partial bytes at this
        // pending path; clear them so a fresh PUT starts from zero.
        await removeObjects([objectPath]);
      } else {
        id = randomUUID();
        // Server-generated path: owner-scoped, random, and never client-supplied.
        objectPath = `owners/${owner.ownerId}/${id}${storageExtension(file.name, file.mimeType)}`;
        if (!isSafeObjectPath(objectPath)) {
          throw new Error('unsafe path');
        }
        expiresAt = new Date(Date.now() + ATTACHMENT_EXPIRY_MS).toISOString();
        const record = await insertAttachmentRecord({
          id,
          ownerId: owner.ownerId,
          objectPath,
          originalName: file.name,
          mimeType: file.mimeType,
          sizeBytes: file.size,
          status: 'pending',
          mediaKind: file.kind,
          processingStatus: 'pending',
          processingError: null,
          processedContent: null,
          processedMeta: null,
          clientKey: file.uploadKey,
          createdAt: new Date().toISOString(),
          expiresAt,
        });
        if (!record.ok) {
          return respond(
            errorResponse(
              'Uploads are temporarily unavailable. Please try again.',
              'STORAGE_UNAVAILABLE',
              503,
            ),
          );
        }
      }
      const signed = await createSignedUploadUrl(objectPath);
      if (!signed) {
        return respond(
          errorResponse(
            'Uploads are temporarily unavailable. Please try again.',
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
      errorResponse(
        'Uploads are temporarily unavailable. Please try again.',
        'STORAGE_UNAVAILABLE',
        503,
      ),
    );
  }

  return respond(
    Response.json({ uploads }, { status: 200, headers: { 'Cache-Control': 'no-store' } }),
  );
}
