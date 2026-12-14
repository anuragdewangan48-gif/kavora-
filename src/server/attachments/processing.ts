/**
 * Bounded processing for directly uploaded attachments.
 *
 * Upload verification (does the object exist, is it the right size, is it
 * really that file type) and processing (extract text, read media metadata,
 * attempt transcription) are separate passes. Processing runs once — on
 * `/api/attachments/complete`, outside any chat request — and its outcome is
 * persisted on the owner-scoped row, so hydration either reads the cached
 * result or, if the cache is missing (a crash between verify and process, or
 * a row written before this migration), runs the same bounded pass inline.
 *
 * Every path is bounded: downloads are capped at the declared size, media
 * metadata only ever reads 256 KB windows, extracted text is capped per file,
 * and transcription is attempted only when configured and within its upstream
 * size limit. Nothing here ever throws to its caller.
 */
import {
  attachmentKind,
  MAX_EXTRACTED_TEXT_CHARS,
  MAX_NATIVE_PDF_BYTES,
  MAX_TRANSCRIPTION_BYTES,
  MEDIA_METADATA_WINDOW_BYTES,
  type AttachmentKind,
  type AttachmentProvenance,
} from '@/features/attachments/contracts';
import { downloadObject, downloadObjectWindow } from '@/server/supabase/storage';
import {
  extractDocument,
  noteForEmptyExtraction,
  truncateText,
  verifyAttachmentContent,
} from '@/server/attachments/process';
import { describeMediaAttachment, parseAudioMetadata, parseVideoMetadata } from '@/server/attachments/media';
import { isTranscriptionConfigured, transcribeAudio } from '@/server/attachments/transcribe';
import type { EphemeralAttachmentRecord } from '@/server/attachments/records';

export type ProcessedMeta = {
  provenance?: AttachmentProvenance[];
  pageCount?: number;
  slideCount?: number;
  sheetNames?: string[];
  entryCount?: number;
  truncated?: boolean;
  width?: number;
  height?: number;
  /** Container metadata for audio/video (duration, dimensions, codec-ish facts). */
  media?: Record<string, unknown>;
};

export type StoredAttachmentOutcome = {
  status: 'ready' | 'partial' | 'failed';
  /** Model-facing text; `null` for images (normalized at hydration instead). */
  content: string | null;
  meta: ProcessedMeta | null;
  /** Fixed, credential-free failure reason when `status === 'failed'`. */
  error: string | null;
};

type ProcessableRecord = Pick<
  EphemeralAttachmentRecord,
  'objectPath' | 'originalName' | 'mimeType' | 'sizeBytes' | 'mediaKind' | 'processingStatus' | 'processedContent' | 'processedMeta'
>;

const DOCUMENT_KINDS: ReadonlySet<AttachmentKind> = new Set([
  'pdf', 'document', 'spreadsheet', 'presentation', 'archive', 'text',
]);

function failed(error: string): StoredAttachmentOutcome {
  return { status: 'failed', content: null, meta: null, error };
}

/**
 * The row's kind: the stored `media_kind` column, or — for rows written
 * before that column existed — the server's own name+MIME derivation. The
 * client can never influence this value.
 */
function recordKind(record: ProcessableRecord): AttachmentKind | null {
  return record.mediaKind ?? attachmentKind(record.originalName, record.mimeType);
}

function cachedOutcome(record: ProcessableRecord): StoredAttachmentOutcome | null {
  if (record.processingStatus !== 'ready' && record.processingStatus !== 'partial') return null;
  if (record.processedContent === null && recordKind(record) !== 'image') return null;
  const meta =
    record.processedMeta && typeof record.processedMeta === 'object'
      ? (record.processedMeta as ProcessedMeta)
      : {};
  return {
    status: record.processingStatus,
    content: record.processedContent,
    meta: record.processedMeta ? meta : null,
    error: null,
  };
}

/**
 * True when this attachment still needs its processing pass. Used by the
 * complete route (idempotent: already-processed rows are not reprocessed
 * unless forced) and by hydration (cache miss → process inline).
 */
export function needsProcessing(record: ProcessableRecord): boolean {
  return cachedOutcome(record) === null;
}

/**
 * Run (or return the cached result of) the bounded processing pass for one
 * stored attachment. Never throws; failures are typed outcomes.
 */
export async function processStoredAttachment(
  record: ProcessableRecord,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal; force?: boolean } = {},
): Promise<StoredAttachmentOutcome> {
  if (!options.force) {
    const cached = cachedOutcome(record);
    if (cached) return cached;
  }
  try {
    const kind = recordKind(record);
    if (kind === 'image') {
      // Images are verified byte-wise at complete time and normalized per
      // provider at hydration; there is no separate text pass to run.
      return { status: 'ready', content: null, meta: null, error: null };
    }
    if (kind && DOCUMENT_KINDS.has(kind)) {
      return await processDocument(record, kind, options);
    }
    if (kind === 'audio') {
      return await processAudio(record, options);
    }
    if (kind === 'video') {
      return await processVideo(record, options);
    }
    return failed('This file type cannot be processed.');
  } catch {
    // A transport or parser crash must surface as a bounded, honest failure —
    // never as an exception that takes down the surrounding request.
    return failed('The file could not be processed. Try attaching it again.');
  }
}

async function processDocument(
  record: ProcessableRecord,
  kind: AttachmentKind,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal },
): Promise<StoredAttachmentOutcome> {
  const bytes = await downloadObject(record.objectPath, {
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    maxBytes: record.sizeBytes,
  });
  if (!bytes || bytes.length !== record.sizeBytes) {
    return failed('The file could not be downloaded for processing.');
  }
  if (!verifyAttachmentContent(bytes, record.originalName, kind)) {
    return failed('The uploaded content does not match its file type.');
  }
  let extracted;
  try {
    extracted = await extractDocument(bytes, record.originalName, kind);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'the file could not be decoded';
    return failed(`The file could not be read: ${reason}`);
  }
  const rawText = extracted.content.trim();
  const content = rawText || noteForEmptyExtraction(record.originalName, kind);
  const truncated = truncateText(content, MAX_EXTRACTED_TEXT_CHARS);
  const meta: ProcessedMeta = {
    provenance: extracted.provenance.slice(0, 64),
    ...(truncated.truncated || extracted.truncated ? { truncated: true } : {}),
    ...(extracted.pageCount ? { pageCount: extracted.pageCount } : {}),
    ...(extracted.slideCount ? { slideCount: extracted.slideCount } : {}),
    ...(extracted.sheetNames ? { sheetNames: extracted.sheetNames.slice(0, 64) } : {}),
    ...(extracted.entryCount !== undefined ? { entryCount: extracted.entryCount } : {}),
    // Whether the original bytes can still ride along as native PDF input.
    ...(kind === 'pdf' ? { nativePdf: record.sizeBytes <= MAX_NATIVE_PDF_BYTES } : {}),
  };
  return { status: 'ready', content: truncated.text, meta, error: null };
}

async function readMediaWindows(
  record: ProcessableRecord,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal },
): Promise<{ head: Buffer; tail: Buffer } | null> {
  const windowOptions = {
    maxBytes: MEDIA_METADATA_WINDOW_BYTES,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
  const head = await downloadObjectWindow(record.objectPath, windowOptions);
  if (!head) return null;
  const tail =
    record.sizeBytes > MEDIA_METADATA_WINDOW_BYTES
      ? await downloadObjectWindow(record.objectPath, { ...windowOptions, tail: true })
      : head;
  if (!tail) return null;
  return { head, tail };
}

async function processAudio(
  record: ProcessableRecord,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal },
): Promise<StoredAttachmentOutcome> {
  const windows = await readMediaWindows(record, options);
  if (!windows) return failed('The audio file could not be read.');
  if (!verifyAttachmentContent(windows.head, record.originalName, 'audio')) {
    return failed('The uploaded content does not match its audio file type.');
  }
  const metadata = parseAudioMetadata(windows.head, windows.tail, record.mimeType, record.sizeBytes);

  let transcript: { ok: true; text: string } | { ok: false; reason: 'unavailable' | 'too_large' | 'unsupported' | 'timeout' | 'rate_limited' | 'upstream' };
  if (!isTranscriptionConfigured()) {
    transcript = { ok: false, reason: 'unavailable' };
  } else if (record.sizeBytes > MAX_TRANSCRIPTION_BYTES) {
    transcript = { ok: false, reason: 'too_large' };
  } else {
    // Transcription is the one place a full audio download is justified; it is
    // bounded by MAX_TRANSCRIPTION_BYTES and the upstream timeout.
    const bytes = await downloadObject(record.objectPath, {
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      maxBytes: record.sizeBytes,
    });
    if (!bytes || bytes.length !== record.sizeBytes) {
      transcript = { ok: false, reason: 'upstream' };
    } else {
      transcript = await transcribeAudio(bytes, record.mimeType, {
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    }
  }

  const outcome = describeMediaAttachment({
    kind: 'audio',
    name: record.originalName,
    metadata,
    transcript,
  });
  return {
    status: outcome.status,
    content: outcome.content,
    meta: { provenance: outcome.provenance, media: { ...outcome.media } },
    error: null,
  };
}

async function processVideo(
  record: ProcessableRecord,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal },
): Promise<StoredAttachmentOutcome> {
  const windows = await readMediaWindows(record, options);
  if (!windows) return failed('The video file could not be read.');
  if (!verifyAttachmentContent(windows.head, record.originalName, 'video')) {
    return failed('The uploaded content does not match its video file type.');
  }
  const metadata = parseVideoMetadata(windows.head, windows.tail, record.mimeType);
  const outcome = describeMediaAttachment({
    kind: 'video',
    name: record.originalName,
    metadata,
  });
  return {
    status: outcome.status,
    content: outcome.content,
    meta: { provenance: outcome.provenance, media: { ...outcome.media } },
    error: null,
  };
}

/** Guardrail: native PDF bytes are only ever attached below the inline cap. */
export function nativePdfBytesEligible(record: Pick<ProcessableRecord, 'mediaKind' | 'sizeBytes'>): boolean {
  return record.mediaKind === 'pdf' && record.sizeBytes <= MAX_NATIVE_PDF_BYTES;
}
