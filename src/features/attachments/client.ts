'use client';

import {
  ACCEPTED_ATTACHMENT_EXTENSIONS,
  IMAGE_UPLOAD_CONCURRENCY,
  MAX_ATTACHMENTS,
  isAllowedStorageUploadMime,
  sanitizeAttachmentName,
  validateAttachment,
  validateAttachmentBatch,
  type AttachmentKind,
  type AttachmentMetadata,
  type AttachmentPayload,
  type ProcessedAttachment,
  type SignedImageUpload,
} from './contracts';

/**
 * Per-request raw-byte budget for the *legacy Base64* document route. That
 * route's JSON body is capped at `MAX_ATTACHMENT_REQUEST_BYTES` (4 MiB), so a
 * batch of raw bytes above ~3 MB can never survive Base64 expansion. Files
 * larger than this no longer use Base64 at all: they go direct to Storage.
 */
export const MAX_UPLOAD_BATCH_BYTES = 3_000_000;

/** Where a directly uploaded attachment currently is. */
export type ImageUploadState = 'signing' | 'uploading' | 'verifying' | 'ready' | 'error';

/** Full lifecycle reported by the unified uploader. */
export type AttachmentUploadState =
  'validating' | 'signing' | 'uploading' | 'verifying' | 'processing' | 'ready' | 'partial';

export type SignedUploadResult = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
};

export type AttachmentUploadResult = SignedUploadResult & {
  kind: AttachmentKind;
  /** Server outcome of the bounded processing pass. */
  processingStatus: 'ready' | 'partial' | 'pending' | 'failed';
  /** Fixed, credential-free reason when processing failed or was limited. */
  processingError?: string;
  /** Cached processing result: provenance, counts, and media facts. */
  meta?: Record<string, unknown>;
};

export type UploadProgress = { loaded: number; total: number };

/** Attempts per attachment (sign → PUT → verify), including the first try. */
const DEFAULT_MAX_ATTEMPTS = 3;
/** Bounded exponential backoff with jitter: 1–8 s plus up to 300 ms of noise. */
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 8_000;
const BACKOFF_JITTER_MS = 300;

export function uploadBackoffDelayMs(attempt: number): number {
  const exponential = Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempt), BACKOFF_MAX_MS);
  return exponential + Math.floor(Math.random() * BACKOFF_JITTER_MS);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** HTTP statuses worth retrying with backoff (transient, not the client's fault). */
function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** Extract a short, credential-free diagnostic from the Storage response. */
function storageErrorDetail(responseText: string): string | null {
  const raw = responseText.trim();
  if (!raw) return null;
  let detail = raw;
  try {
    const payload: unknown = JSON.parse(raw);
    if (payload && typeof payload === 'object') {
      const record = payload as Record<string, unknown>;
      const error = record.error;
      const nestedMessage =
        error && typeof error === 'object' && 'message' in error
          ? (error as { message?: unknown }).message
          : undefined;
      const candidate =
        record.message ??
        record.msg ??
        record.error_description ??
        nestedMessage ??
        (typeof error === 'string' ? error : undefined);
      if (typeof candidate === 'string' && candidate.trim()) detail = candidate.trim();
    }
  } catch {
    // Storage may return a plain-text diagnostic instead of JSON.
  }
  detail = detail
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [redacted]')
    .replace(/\b(token|apikey|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9._-]+\.[A-Za-z0-9._-]+\b/g, '[redacted token]')
    .slice(0, 240);
  return detail || null;
}

class UploadHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'UploadHttpError';
  }
}

function jsonError(payload: unknown, fallback: string, status: number): UploadHttpError {
  const error =
    payload && typeof payload === 'object' && 'error' in payload
      ? (payload as { error?: { message?: unknown; code?: unknown } }).error
      : undefined;
  const message = typeof error?.message === 'string' && error.message ? error.message : fallback;
  return new UploadHttpError(
    message,
    status,
    typeof error?.code === 'string' ? error.code : undefined,
  );
}

async function postJson(url: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    throw jsonError(
      payload,
      `Kavora could not complete that request (HTTP ${response.status}).`,
      response.status,
    );
  }
  return payload;
}

// ---------------------------------------------------------------------------
// Direct browser -> private Storage upload (all attachment kinds)
// ---------------------------------------------------------------------------

/**
 * Upload one file straight to Supabase Storage through the short-lived signed
 * URL the server issued. XHR is used (not fetch) because only XHR exposes
 * upload progress, which the tray renders per item.
 */
function putSignedUpload(
  upload: Extract<SignedImageUpload, { signedUrl: string }>,
  file: File,
  options: { onProgress?: (progress: UploadProgress) => void; signal?: AbortSignal } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', upload.signedUrl);
    // Documented Supabase signed-upload contract: the token stays in the URL and
    // the body is the raw file, with its content type.
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    xhr.setRequestHeader('x-upsert', 'false');
    xhr.responseType = 'text';
    if (options.signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const abort = () => xhr.abort();
    options.signal?.addEventListener('abort', abort, { once: true });
    const finish = () => options.signal?.removeEventListener('abort', abort);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable)
        options.onProgress?.({ loaded: event.loaded, total: event.total });
    };
    xhr.onerror = (event) => {
      finish();
      const eventType = event?.type || 'error';
      reject(
        new UploadHttpError(
          `Network error during upload to Supabase Storage (XHR ${eventType}; no HTTP response was received). Check your network and retry.`,
          0,
        ),
      );
    };
    xhr.ontimeout = () => {
      finish();
      reject(
        new UploadHttpError(
          'Network timeout during upload to Supabase Storage (no HTTP response was received). Retry the upload.',
          0,
        ),
      );
    };
    xhr.onabort = () => {
      finish();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    xhr.onload = () => {
      finish();
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
        return;
      }
      const detail = storageErrorDetail(xhr.responseText);
      const punctuation = detail && /[.!?]$/.test(detail) ? '' : '.';
      reject(
        new UploadHttpError(
          `Supabase Storage upload failed with HTTP ${xhr.status}${detail ? `: ${detail}` : ''}${punctuation} Retry the upload.`,
          xhr.status,
        ),
      );
    };
    xhr.send(file);
  });
}

export type UploadAttachmentOptions = {
  signal?: AbortSignal;
  /**
   * Client-generated idempotency key. Retrying with the same key re-uses the
   * same server record and object path, so a retry can never register (or
   * pay for) a duplicate upload.
   */
  uploadKey?: string;
  /** Called once per state transition, for the tray's per-item status line. */
  onState?: (state: AttachmentUploadState) => void;
  /** Called once the server issued the signed URL (before bytes start moving). */
  onSigned?: (upload: SignedImageUpload) => void;
  onProgress?: (progress: UploadProgress) => void;
  /** Total attempts including the first; transient failures back off and retry. */
  maxAttempts?: number;
};

/**
 * Upload one attachment: validate locally, ask the server for a path-bound
 * signed URL (idempotent on `uploadKey`), PUT the bytes directly to Storage,
 * then let the server verify the real bytes and run its bounded processing
 * pass. The attachment is not usable until `/api/attachments/complete`
 * confirms it. Transient failures (network drops, 429, 5xx, an expired link)
 * are retried with exponential backoff and jitter; permanent rejections
 * (unsupported type, quota, too large) surface immediately.
 */
export async function uploadAttachment(
  file: File,
  options: UploadAttachmentOptions = {},
): Promise<AttachmentUploadResult> {
  const maxAttempts = Math.max(1, Math.min(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS, 5));
  options.onState?.('validating');
  const validation = validateAttachment(file);
  if (!validation.ok) throw new Error(validation.message);
  const mimeType = file.type || 'application/octet-stream';
  if (!isAllowedStorageUploadMime(validation.mimeType)) {
    throw new Error(
      `${validation.name} has an unsupported format (${mimeType}). Convert it to a supported format and try again.`,
    );
  }
  const uploadKey = options.uploadKey ?? crypto.randomUUID();
  let lastError: Error = new Error('The upload could not be prepared. Retry it.');

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (attempt > 0) {
      await delay(uploadBackoffDelayMs(attempt - 1), options.signal);
      if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    }
    let upload: SignedImageUpload | undefined;
    try {
      options.onState?.('signing');
      const signed = (await postJson(
        '/api/attachments/sign',
        {
          files: [
            {
              name: sanitizeAttachmentName(file.name),
              size: file.size,
              type: mimeType,
              uploadKey,
            },
          ],
        },
        options.signal,
      )) as { uploads?: SignedImageUpload[] };
      upload = signed.uploads?.[0];
      if (!upload || (!upload.alreadyUploaded && !upload.signedUrl)) {
        throw new UploadHttpError('Kavora could not prepare that upload. Please retry.', 503);
      }
      if (!upload.alreadyUploaded) options.onSigned?.(upload);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      lastError =
        error instanceof Error ? error : new Error('The upload could not be prepared. Retry it.');
      // 4xx sign failures are permanent (quota, unsupported type, limits).
      if (
        error instanceof UploadHttpError &&
        error.status > 0 &&
        !isRetryableStatus(error.status)
      ) {
        throw lastError;
      }
      continue;
    }

    if (!upload.alreadyUploaded) {
      try {
        options.onState?.('uploading');
        await putSignedUpload(upload, file, {
          ...(options.onProgress ? { onProgress: options.onProgress } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') throw error;
        lastError =
          error instanceof Error ? error : new Error('The upload was interrupted. Retry it.');
        // A rejected link is fixed by re-signing on the next attempt; every
        // other PUT failure is retried the same way. The idempotency key keeps
        // retries on the same owner-scoped object path.
        continue;
      }
    }

    try {
      options.onState?.('verifying');
      const completed = (await postJson(
        '/api/attachments/complete',
        { id: upload.id },
        options.signal,
      )) as { attachments?: AttachmentUploadResult[] };
      const verified = completed.attachments?.[0];
      if (!verified)
        throw new UploadHttpError('That upload could not be verified after upload. Retry it.', 502);
      if (verified.processingStatus === 'failed') {
        // The bytes verified but the bounded processing pass failed: surface
        // the fixed server reason and stop. A manual retry re-runs processing.
        throw new UploadHttpError(
          verified.processingError ?? 'The file could not be processed. Retry it.',
          422,
        );
      }
      options.onState?.(verified.processingStatus === 'partial' ? 'partial' : 'ready');
      return verified;
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      lastError =
        error instanceof Error ? error : new Error('The upload could not be verified. Retry it.');
      // 409 = the object was not visible yet; 4xx below that (unknown/expired
      // id, invalid content) will not change on a retry.
      if (
        error instanceof UploadHttpError &&
        error.status > 0 &&
        !isRetryableStatus(error.status) &&
        error.status !== 409
      ) {
        throw lastError;
      }
      continue;
    }
  }
  throw lastError;
}

export type PhotoUploadTask = {
  /** Stable client-side key; the tray owns ordering and previews. */
  key: string;
  file: File;
  /** Idempotency key so retries never register a duplicate server-side. */
  uploadKey?: string;
  /** Per-task cancellation, so removing one chip never cancels the others. */
  signal?: AbortSignal;
};

export type PhotoUploadHandlers = {
  onState?: (key: string, state: ImageUploadState) => void;
  onProgress?: (key: string, progress: UploadProgress) => void;
  onReady?: (key: string, result: AttachmentUploadResult) => void;
  onError?: (key: string, message: string) => void;
};

/**
 * Run one uploader task with the shared state/progress/error reporting. Used
 * by both the photo wrapper and the unified pool below.
 */
async function runUploadTask(
  task: PhotoUploadTask,
  handlers: PhotoUploadHandlers,
  options: { signal?: AbortSignal; maxAttempts?: number } = {},
): Promise<void> {
  const signal = task.signal ?? options.signal;
  try {
    const result = await uploadAttachment(task.file, {
      ...(signal ? { signal } : {}),
      ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
      ...(task.uploadKey ? { uploadKey: task.uploadKey } : {}),
      onState: (state) => {
        if (state === 'validating' || state === 'signing') handlers.onState?.(task.key, 'signing');
        else if (state === 'uploading') handlers.onState?.(task.key, 'uploading');
        else if (state === 'verifying' || state === 'processing') {
          handlers.onState?.(task.key, 'verifying');
        }
      },
      onSigned: () => handlers.onState?.(task.key, 'uploading'),
      onProgress: (progress) => handlers.onProgress?.(task.key, progress),
    });
    handlers.onState?.(task.key, 'ready');
    handlers.onReady?.(task.key, result);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    handlers.onState?.(task.key, 'error');
    handlers.onError?.(
      task.key,
      error instanceof Error ? error.message : 'The file could not be uploaded. Retry it.',
    );
  }
}

/** Upload one file with the unified pipeline (alias kept for readability). */
export async function uploadPhoto(
  file: File,
  options: UploadAttachmentOptions = {},
): Promise<SignedUploadResult> {
  return uploadAttachment(file, options);
}

/**
 * Upload files with a maximum concurrency of 2 (never sequentially, never ten
 * at once) and report each item independently so a single failure is retryable
 * without re-uploading the successful ones.
 */
export async function uploadAttachmentPool(
  tasks: PhotoUploadTask[],
  handlers: PhotoUploadHandlers = {},
  options: { signal?: AbortSignal; concurrency?: number; maxAttempts?: number } = {},
): Promise<void> {
  const limit = Math.max(
    1,
    Math.min(options.concurrency ?? IMAGE_UPLOAD_CONCURRENCY, tasks.length || 1),
  );
  let cursor = 0;
  const run = async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      const task = tasks[index];
      if (!task) return;
      if (options.signal?.aborted) return;
      handlers.onState?.(task.key, 'signing');
      await runUploadTask(task, handlers, options);
    }
  };
  await Promise.all(Array.from({ length: limit }, run));
}

/** Backward-compatible name for the unified bounded upload pool. */
export const uploadPhotos = uploadAttachmentPool;

/**
 * Best-effort server-side cancellation of one uploaded (or half-uploaded)
 * attachment when the user removes it from the tray. The expiry sweep owns
 * any row this misses, so a failed DELETE is never surfaced as an error.
 */
export async function deleteUploadedAttachment(id: string, signal?: AbortSignal): Promise<void> {
  try {
    await fetch(`/api/attachments/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { Accept: 'application/json' },
      ...(signal ? { signal } : {}),
    });
  } catch {
    /* best effort: abandoned rows are reclaimed by the cleanup cron */
  }
}

// ---------------------------------------------------------------------------
// Documents: unchanged Base64 path through /api/attachments
// ---------------------------------------------------------------------------

export async function fileToAttachment(file: File): Promise<AttachmentPayload> {
  const validation = validateAttachment(file);
  if (!validation.ok) throw new Error(validation.message);
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read ${validation.name}.`));
    reader.onload = () =>
      typeof reader.result === 'string'
        ? resolve(reader.result)
        : reject(new Error(`Could not read ${validation.name}.`));
    reader.readAsDataURL(file);
  });
  return {
    id: crypto.randomUUID(),
    name: validation.name,
    mimeType: file.type || 'application/octet-stream',
    size: file.size,
    kind: validation.kind,
    dataUrl,
  };
}

export async function filesToAttachments(files: File[]): Promise<AttachmentPayload[]> {
  const selected = files.slice(0, MAX_ATTACHMENTS);
  const errors = validateAttachmentBatch(files);
  if (errors.length) throw new Error(errors.join('\n'));
  return Promise.all(selected.map(fileToAttachment));
}

/**
 * Partition *document* files into request-sized batches. Photos never reach
 * this function: they go straight to Storage.
 */
export function planUploadBatches(files: File[]): File[][] {
  const batches: File[][] = [];
  let batch: File[] = [];
  let bytes = 0;
  for (const file of files) {
    if (batch.length > 0 && bytes + file.size > MAX_UPLOAD_BATCH_BYTES) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += file.size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

function postAttachmentBatch(
  payload: AttachmentPayload[],
  onProgress?: (progress: UploadProgress) => void,
  signal?: AbortSignal,
): Promise<ProcessedAttachment[]> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/attachments');
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.responseType = 'text';
    const abort = () => xhr.abort();
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });
    const finish = () => signal?.removeEventListener('abort', abort);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.({ loaded: event.loaded, total: event.total });
    };
    xhr.onerror = () => {
      finish();
      reject(new Error('The connection dropped while uploading. Check your network and retry.'));
    };
    xhr.ontimeout = () => {
      finish();
      reject(new Error('The attachment upload timed out. Try a smaller file or retry.'));
    };
    xhr.onabort = () => {
      finish();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    xhr.onload = () => {
      finish();
      let parsed: unknown;
      try {
        parsed = JSON.parse(xhr.responseText || '{}');
      } catch {
        reject(new Error('Kavora could not read the attachment response. Please retry.'));
        return;
      }
      const record = parsed as { attachments?: unknown; error?: { message?: unknown } };
      if (xhr.status >= 200 && xhr.status < 300 && Array.isArray(record.attachments)) {
        resolve(record.attachments as ProcessedAttachment[]);
        return;
      }
      const message =
        typeof record.error?.message === 'string'
          ? record.error.message
          : `Attachment processing failed (HTTP ${xhr.status}).`;
      reject(new Error(message));
    };
    xhr.send(JSON.stringify({ attachments: payload }));
  });
}

/** Upload *documents* in bounded batches, reporting aggregate upload progress. */
export async function uploadAttachments(
  files: File[],
  options: { onProgress?: (progress: UploadProgress) => void; signal?: AbortSignal } = {},
): Promise<ProcessedAttachment[]> {
  const errors = validateAttachmentBatch(files);
  if (errors.length) throw new Error(errors[0] ?? 'Those files cannot be attached together.');
  const documents = files.filter((file) => validateAttachment(file).ok);
  const batches = planUploadBatches(documents.slice(0, MAX_ATTACHMENTS));
  const totalBytes = documents.reduce((sum, file) => sum + file.size, 0);
  const processed: ProcessedAttachment[] = [];
  let completedBytes = 0;
  for (const batch of batches) {
    const raw = await filesToAttachments(batch);
    const batchBytes = batch.reduce((sum, file) => sum + file.size, 0);
    const attachments = await postAttachmentBatch(
      raw,
      (progress) => {
        options.onProgress?.({ loaded: completedBytes + progress.loaded, total: totalBytes });
      },
      options.signal,
    );
    processed.push(...attachments);
    completedBytes += batchBytes;
    options.onProgress?.({ loaded: completedBytes, total: totalBytes });
  }
  return processed;
}

export function publicAttachmentMetadata(attachment: AttachmentPayload): AttachmentMetadata {
  return { ...attachment, dataUrl: undefined, status: 'ready' } as AttachmentMetadata;
}

export function revokeAttachmentPreviews(attachments: AttachmentMetadata[]): void {
  for (const attachment of attachments) {
    if (attachment.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(attachment.previewUrl);
  }
}

export const attachmentInputAccept = [
  'image/*',
  ...ACCEPTED_ATTACHMENT_EXTENSIONS.filter((extension) => extension !== '.env.example'),
].join(',');
