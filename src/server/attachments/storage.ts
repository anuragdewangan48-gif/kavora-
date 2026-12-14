/**
 * Owner-scoped hydration of directly uploaded attachments.
 *
 * The browser only ever sends opaque attachment ids. This module resolves each
 * id to an owner-scoped metadata row and turns it into a model-ready
 * `PreparedAttachment` in the user's original order:
 *
 * - images are downloaded with the server-only service_role credential,
 *   verified from their magic bytes and normalized for vision;
 * - documents, audio and video read the cached result of the bounded
 *   processing pass (run once at `/api/attachments/complete`), falling back to
 *   the same bounded pass inline when the cache is missing;
 * - native PDF bytes ride along only below the provider inline cap.
 *
 * Every failure is fatal for the turn and names the offending file: answering
 * with a subset while the user believes everything was read is the exact
 * failure mode this pipeline exists to prevent. Normalized bytes never go back
 * to the browser and are never written to workspace storage.
 */
import {
  IMAGE_HYDRATION_CONCURRENCY,
  MAX_EXTRACTED_TEXT_CHARS,
  MAX_NATIVE_PDF_BYTES,
  MAX_TOTAL_EXTRACTED_TEXT_CHARS,
  MAX_TOTAL_IMAGE_ATTACHMENT_BYTES,
  isAllowedStorageUploadMime,
  isAttachmentUuid,
  sanitizeAttachmentName,
  type PreparedAttachment,
} from '@/features/attachments/contracts';
import { findAttachmentRecords, type EphemeralAttachmentRecord } from '@/server/attachments/records';
import { processStoredAttachment, type ProcessedMeta } from '@/server/attachments/processing';
import { truncateText } from '@/server/attachments/process';
import { normalizeImageForVision } from '@/server/attachments/vision';
import {
  downloadObject,
  isSafeObjectPath,
  sniffImageMime,
} from '@/server/supabase/storage';
import { isAllowedStorageImageMime } from '@/features/attachments/contracts';
import { resolveAttachmentLimits } from '@/server/attachments/limits';

export type HydrationErrorCode =
  | 'ATTACHMENT_REFERENCE_INVALID'
  | 'ATTACHMENT_NOT_FOUND'
  | 'ATTACHMENT_EXPIRED'
  | 'ATTACHMENT_NOT_UPLOADED'
  | 'ATTACHMENT_TOO_LARGE'
  | 'ATTACHMENT_CONTENT_INVALID'
  | 'ATTACHMENT_UNREADABLE'
  | 'ATTACHMENT_PROCESSING_FAILED'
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
  ATTACHMENT_REFERENCE_INVALID: 'One of the attached files has an invalid reference.',
  ATTACHMENT_NOT_FOUND: 'One of the attached files is no longer available. Attach it again.',
  ATTACHMENT_EXPIRED: 'An attached file expired. Attach it again to continue.',
  ATTACHMENT_NOT_UPLOADED: 'An attached file did not finish uploading. Retry the upload before sending.',
  ATTACHMENT_TOO_LARGE: 'An attached file is larger than the supported upload limit.',
  ATTACHMENT_CONTENT_INVALID: 'An attached file is not in a supported format.',
  ATTACHMENT_UNREADABLE: 'An attached file could not be decoded. Try attaching it again.',
  ATTACHMENT_PROCESSING_FAILED: 'An attached file could not be processed.',
  ATTACHMENT_STORE_UNAVAILABLE: 'Attachment storage is temporarily unavailable. Please try again.',
};

export type HydrateImageOptions = {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  now?: () => number;
};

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

function metaProvenance(meta: ProcessedMeta | null, name: string, kind: string): Array<{ label: string; kind?: string }> {
  const provenance = meta?.provenance;
  if (Array.isArray(provenance) && provenance.length) {
    return provenance
      .filter((entry) => entry && typeof entry.label === 'string')
      .slice(0, 64)
      .map((entry) => ({ label: entry.label.slice(0, 300), ...(entry.kind ? { kind: String(entry.kind).slice(0, 40) } : {}) }));
  }
  return [{ label: `${name} · ${kind}`, kind }];
}

/**
 * Resolve the browser's file references into model-ready attachments, in the
 * order the user attached them.
 *
 * Every failure is fatal for the turn: sending a subset while the user believes
 * all files were read is the exact bug this pipeline exists to prevent.
 */
export async function hydrateImageAttachments(
  ids: string[],
  ownerId: string,
  options: HydrateImageOptions = {},
): Promise<PreparedAttachment[]> {
  if (ids.length === 0) return [];
  const limits = resolveAttachmentLimits();
  if (ids.length > limits.maxAttachments) {
    throw new ImageHydrationError(
      `Attach up to ${limits.maxAttachments} files per message.`,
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
    throw new ImageHydrationError(HYDRATION_MESSAGES.ATTACHMENT_NOT_FOUND, 'ATTACHMENT_NOT_FOUND');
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
  let imageCount = 0;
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
    if (record.sizeBytes > limits.maxFileBytes) {
      throw new ImageHydrationError(HYDRATION_MESSAGES.ATTACHMENT_TOO_LARGE, 'ATTACHMENT_TOO_LARGE');
    }
    if (!isAllowedStorageUploadMime(record.mimeType) || !isSafeObjectPath(record.objectPath)) {
      throw new ImageHydrationError(
        HYDRATION_MESSAGES.ATTACHMENT_CONTENT_INVALID,
        'ATTACHMENT_CONTENT_INVALID',
      );
    }
    if (record.mediaKind === 'image') {
      imageCount += 1;
      if (imageCount > limits.maxImageAttachments) {
        throw new ImageHydrationError(
          `Attach up to ${limits.maxImageAttachments} photos per message.`,
          'ATTACHMENT_REFERENCE_INVALID',
        );
      }
    }
    ordered.push(record);
  }

  // Phase A — non-image attachments, sequentially: these are cache reads in
  // the normal case, and the shared extracted-text budget must be applied in
  // the user's attachment order (later files are truncated first).
  const nonImageResults = new Map<string, PreparedAttachment>();
  let remainingText = MAX_TOTAL_EXTRACTED_TEXT_CHARS;
  for (const record of ordered) {
    if (record.mediaKind === 'image') continue;
    const outcome = await processStoredAttachment(record, {
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (outcome.status === 'failed' || outcome.content === null) {
      const name = sanitizeAttachmentName(record.originalName);
      const reason = outcome.error ?? 'the file could not be processed';
      throw new ImageHydrationError(
        `"${name}" could not be processed: ${reason} Remove it or attach a different file.`,
        'ATTACHMENT_PROCESSING_FAILED',
      );
    }
    const name = sanitizeAttachmentName(record.originalName);
    const meta = outcome.meta;
    const budgeted = truncateText(outcome.content, Math.min(MAX_EXTRACTED_TEXT_CHARS, Math.max(0, remainingText)));
    remainingText -= budgeted.text.length;
    const prepared: PreparedAttachment = {
      id: record.id,
      name,
      mimeType: record.mimeType,
      size: record.sizeBytes,
      kind: record.mediaKind,
      content: budgeted.text,
      provenance: metaProvenance(meta, name, record.mediaKind),
      ...(budgeted.truncated || meta?.truncated ? { truncated: true } : {}),
      ...(typeof meta?.pageCount === 'number' ? { pageCount: meta.pageCount } : {}),
      ...(typeof meta?.slideCount === 'number' ? { slideCount: meta.slideCount } : {}),
      ...(Array.isArray(meta?.sheetNames) ? { sheetNames: meta.sheetNames.slice(0, 64) } : {}),
      ...(typeof meta?.entryCount === 'number' ? { entryCount: meta.entryCount } : {}),
      ...(typeof meta?.width === 'number' ? { width: meta.width } : {}),
      ...(typeof meta?.height === 'number' ? { height: meta.height } : {}),
      storageBacked: true,
    };
    // Native PDF bytes: only below the provider inline cap, and only after a
    // successful download of exactly the declared size.
    if (record.mediaKind === 'pdf' && record.sizeBytes <= MAX_NATIVE_PDF_BYTES) {
      const pdfBytes = await downloadObject(record.objectPath, {
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        maxBytes: record.sizeBytes,
      });
      if (pdfBytes && pdfBytes.length === record.sizeBytes) {
        prepared.pdfBase64 = pdfBytes.toString('base64');
      }
    }
    nonImageResults.set(record.id, prepared);
  }

  // Phase B — images: bounded concurrency (2) so ten 30 MB photos never
  // trigger ten concurrent Sharp pipelines inside one serverless invocation.
  const imageRecords = ordered.filter((record) => record.mediaKind === 'image');
  const imageResults = await mapWithConcurrency(imageRecords, IMAGE_HYDRATION_CONCURRENCY, async (record) => {
    const declaredLimit = Math.max(record.sizeBytes, 1);
    const bytes = await downloadObject(record.objectPath, {
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      maxBytes: declaredLimit,
    });
    if (!bytes) {
      throw new ImageHydrationError(HYDRATION_MESSAGES.ATTACHMENT_NOT_FOUND, 'ATTACHMENT_NOT_FOUND');
    }
    if (bytes.length !== record.sizeBytes || bytes.length > MAX_TOTAL_IMAGE_ATTACHMENT_BYTES) {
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
      storageBacked: true,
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
  const imagesById = new Map(imageResults.map((prepared) => [prepared.id, prepared]));

  // Preserve the user's original attachment order across both phases.
  return ordered.map((record) => {
    const prepared = record.mediaKind === 'image' ? imagesById.get(record.id) : nonImageResults.get(record.id);
    if (!prepared) {
      throw new ImageHydrationError(HYDRATION_MESSAGES.ATTACHMENT_NOT_FOUND, 'ATTACHMENT_NOT_FOUND');
    }
    return prepared;
  });
}

/** Readable alias: hydration now covers every attachment kind. */
export const hydrateStorageAttachments = hydrateImageAttachments;

/**
 * Merge hydrated Storage attachments with already-validated document
 * attachments from the legacy Base64 body.
 *
 * Order is stable: storage-backed attachments first (in `attachmentIds`
 * order), then the remaining legacy documents in their original request
 * order. The engine builds the image manifest from this array and never
 * re-sorts it.
 */
export function mergeImageAttachments(
  documents: PreparedAttachment[],
  images: PreparedAttachment[],
): PreparedAttachment[] {
  const imageIds = new Set(images.map((image) => image.id));
  return [...images, ...documents.filter((document) => !imageIds.has(document.id))];
}
