/**
 * Owner-scoped hydration of directly uploaded photos.
 *
 * The browser only ever sends opaque attachment ids. This module resolves each
 * id to an owner-scoped metadata row, downloads the private object with the
 * server-only service_role credential, verifies that the bytes really are an
 * allowed raster image, and normalizes them through the same
 * `normalizeImageForVision()` the Base64 upload path uses. The result is the
 * existing `PreparedAttachment` shape, in the user's original order, so the AI
 * engine and every provider serializer stay unchanged.
 *
 * Normalized bytes never go back to the browser and are never written to
 * workspace storage.
 */
import {
  IMAGE_HYDRATION_CONCURRENCY,
  MAX_IMAGE_ATTACHMENT_BYTES,
  MAX_VISION_IMAGES,
  isAllowedStorageImageMime,
  isAttachmentUuid,
  sanitizeAttachmentName,
  type PreparedAttachment,
} from '@/features/attachments/contracts';
import { findAttachmentRecords, type EphemeralAttachmentRecord } from '@/server/attachments/records';
import { normalizeImageForVision } from '@/server/attachments/vision';
import { downloadObject, isSafeObjectPath, sniffImageMime } from '@/server/supabase/storage';

export type HydrationErrorCode =
  | 'ATTACHMENT_REFERENCE_INVALID'
  | 'ATTACHMENT_NOT_FOUND'
  | 'ATTACHMENT_EXPIRED'
  | 'ATTACHMENT_NOT_UPLOADED'
  | 'ATTACHMENT_TOO_LARGE'
  | 'ATTACHMENT_CONTENT_INVALID'
  | 'ATTACHMENT_UNREADABLE'
  | 'ATTACHMENT_STORE_UNAVAILABLE';

export class ImageHydrationError extends Error {
  constructor(
    message: string,
    readonly code: HydrationErrorCode,
  ) {
    super(message);
    this.name = 'ImageHydrationError';
  }
}

/** Recoverable messages: the user can act on every one of these. */
export const HYDRATION_MESSAGES: Record<HydrationErrorCode, string> = {
  ATTACHMENT_REFERENCE_INVALID: 'One of the attached photos has an invalid reference.',
  ATTACHMENT_NOT_FOUND: 'One of the attached photos is no longer available. Attach it again.',
  ATTACHMENT_EXPIRED: 'An attached photo expired. Attach it again to continue.',
  ATTACHMENT_NOT_UPLOADED: 'An attached photo did not finish uploading. Retry the upload before sending.',
  ATTACHMENT_TOO_LARGE: 'An attached photo is larger than the supported 10 MiB limit.',
  ATTACHMENT_CONTENT_INVALID: 'An attached photo is not a supported image format.',
  ATTACHMENT_UNREADABLE: 'An attached photo could not be decoded. Try attaching it again.',
  ATTACHMENT_STORE_UNAVAILABLE: 'Photo storage is temporarily unavailable. Please try again.',
};

export type HydrateImageOptions = {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  now?: () => number;
};

const MAX_IMAGE_BYTES = MAX_IMAGE_ATTACHMENT_BYTES;
/** Allow a tiny amount of slack for container overhead around the declared size. */
const SIZE_TOLERANCE = 0;

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]!);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Resolve the browser's photo references into model-ready attachments, in the
 * order the user attached them.
 *
 * Every failure is fatal for the turn: sending a subset while the user believes
 * all photos were read is the exact bug this pipeline exists to prevent.
 */
export async function hydrateImageAttachments(
  ids: string[],
  ownerId: string,
  options: HydrateImageOptions = {},
): Promise<PreparedAttachment[]> {
  if (ids.length === 0) return [];
  if (ids.length > MAX_VISION_IMAGES) {
    throw new ImageHydrationError(
      `Attach up to ${MAX_VISION_IMAGES} photos per message.`,
      'ATTACHMENT_REFERENCE_INVALID',
    );
  }
  if (ids.some((id) => !isAttachmentUuid(id)) || new Set(ids).size !== ids.length) {
    throw new ImageHydrationError(
      HYDRATION_MESSAGES.ATTACHMENT_REFERENCE_INVALID,
      'ATTACHMENT_REFERENCE_INVALID',
    );
  }
  if (!ownerId) {
    throw new ImageHydrationError(
      HYDRATION_MESSAGES.ATTACHMENT_NOT_FOUND,
      'ATTACHMENT_NOT_FOUND',
    );
  }

  const found = await findAttachmentRecords(ids, ownerId);
  if (!found.ok) {
    throw new ImageHydrationError(
      HYDRATION_MESSAGES.ATTACHMENT_STORE_UNAVAILABLE,
      'ATTACHMENT_STORE_UNAVAILABLE',
    );
  }
  const byId = new Map(found.data.map((record) => [record.id, record]));
  const now = (options.now ?? Date.now)();
  const ordered: EphemeralAttachmentRecord[] = [];
  for (const id of ids) {
    const record = byId.get(id);
    // A cross-owner id is indistinguishable from a missing one on purpose.
    if (!record) {
      throw new ImageHydrationError(HYDRATION_MESSAGES.ATTACHMENT_NOT_FOUND, 'ATTACHMENT_NOT_FOUND');
    }
    const expiresAt = Date.parse(record.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
      throw new ImageHydrationError(HYDRATION_MESSAGES.ATTACHMENT_EXPIRED, 'ATTACHMENT_EXPIRED');
    }
    if (record.status === 'pending') {
      throw new ImageHydrationError(
        HYDRATION_MESSAGES.ATTACHMENT_NOT_UPLOADED,
        'ATTACHMENT_NOT_UPLOADED',
      );
    }
    if (record.sizeBytes > MAX_IMAGE_BYTES) {
      throw new ImageHydrationError(HYDRATION_MESSAGES.ATTACHMENT_TOO_LARGE, 'ATTACHMENT_TOO_LARGE');
    }
    if (!isAllowedStorageImageMime(record.mimeType) || !isSafeObjectPath(record.objectPath)) {
      throw new ImageHydrationError(
        HYDRATION_MESSAGES.ATTACHMENT_CONTENT_INVALID,
        'ATTACHMENT_CONTENT_INVALID',
      );
    }
    ordered.push(record);
  }

  // Bounded concurrency (2) so ten 10 MiB photos never trigger ten concurrent
  // Sharp pipelines inside one serverless invocation.
  return mapWithConcurrency(ordered, IMAGE_HYDRATION_CONCURRENCY, async (record) => {
    const declaredLimit = Math.min(MAX_IMAGE_BYTES + SIZE_TOLERANCE, Math.max(record.sizeBytes, 1) + SIZE_TOLERANCE);
    const bytes = await downloadObject(record.objectPath, {
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      maxBytes: declaredLimit > 0 ? declaredLimit : MAX_IMAGE_BYTES,
    });
    if (!bytes) {
      throw new ImageHydrationError(HYDRATION_MESSAGES.ATTACHMENT_NOT_FOUND, 'ATTACHMENT_NOT_FOUND');
    }
    if (bytes.length !== record.sizeBytes || bytes.length > MAX_IMAGE_BYTES) {
      throw new ImageHydrationError(
        HYDRATION_MESSAGES.ATTACHMENT_CONTENT_INVALID,
        'ATTACHMENT_CONTENT_INVALID',
      );
    }
    // Trust the bytes, not the filename or the stored MIME.
    const sniffed = sniffImageMime(bytes);
    if (!sniffed || !isAllowedStorageImageMime(sniffed)) {
      throw new ImageHydrationError(
        HYDRATION_MESSAGES.ATTACHMENT_CONTENT_INVALID,
        'ATTACHMENT_CONTENT_INVALID',
      );
    }
    let normalized;
    try {
      normalized = await normalizeImageForVision(bytes, sniffed);
    } catch {
      throw new ImageHydrationError(HYDRATION_MESSAGES.ATTACHMENT_UNREADABLE, 'ATTACHMENT_UNREADABLE');
    }
    const name = sanitizeAttachmentName(record.originalName);
    const mimeType = normalized.dataUrl.startsWith('data:image/')
      ? (normalized.dataUrl.slice(5, normalized.dataUrl.indexOf(';')) || 'image/jpeg')
      : 'image/jpeg';
    const prepared: PreparedAttachment = {
      id: record.id,
      name,
      mimeType,
      size: record.sizeBytes,
      kind: 'image',
      imageDataUrl: normalized.dataUrl,
      width: normalized.width,
      height: normalized.height,
      provenance: [
        {
          label: `${name} ${normalized.originalWidth || normalized.width}×${
            normalized.originalHeight || normalized.height
          }, ${normalized.format.toUpperCase()}${
            normalized.frames > 1 ? `, ${normalized.frames} frames` : ''
          }`,
          kind: 'image',
        },
      ],
    };
    return prepared;
  });
}

/**
 * Merge hydrated photos with already-validated document attachments.
 *
 * Order is stable: photos first (in `imageAttachmentIds` order), then the
 * remaining documents in their original request order. The engine builds the
 * image manifest from this array and never re-sorts it.
 */
export function mergeImageAttachments(
  documents: PreparedAttachment[],
  images: PreparedAttachment[],
): PreparedAttachment[] {
  const imageIds = new Set(images.map((image) => image.id));
  return [...images, ...documents.filter((document) => !imageIds.has(document.id))];
}
