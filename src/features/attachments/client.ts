'use client';

import {
  ACCEPTED_ATTACHMENT_EXTENSIONS,
  IMAGE_UPLOAD_CONCURRENCY,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  isAllowedStorageImageMime,
  sanitizeAttachmentName,
  validateAttachment,
  validateAttachmentBatch,
  type AttachmentMetadata,
  type AttachmentPayload,
  type ProcessedAttachment,
  type SignedImageUpload,
} from './contracts';

/**
 * Per-request raw-byte budget for *documents*. Photos no longer use this path:
 * they are uploaded directly to private Supabase Storage with a short-lived
 * signed URL, so a 10 MiB photo never becomes Base64 in browser memory and the
 * 4 MiB JSON cap only ever governs documents.
 */
export const MAX_UPLOAD_BATCH_BYTES = MAX_ATTACHMENT_BYTES;

/** Where a directly uploaded photo currently is. */
export type ImageUploadState = 'signing' | 'uploading' | 'verifying' | 'ready' | 'error';

export type SignedUploadResult = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
};

export type UploadProgress = { loaded: number; total: number };

function jsonError(payload: unknown, fallback: string): Error {
  const message =
    payload && typeof payload === 'object' && 'error' in payload
      ? (payload as { error?: { message?: unknown } }).error?.message
      : undefined;
  return new Error(typeof message === 'string' && message ? message : fallback);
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
    throw jsonError(payload, `Kavora could not complete that request (HTTP ${response.status}).`);
  }
  return payload;
}

// ---------------------------------------------------------------------------
// Photos: direct browser -> private Storage upload
// ---------------------------------------------------------------------------

/**
 * Upload one photo straight to Supabase Storage through the short-lived signed
 * URL the server issued. XHR is used (not fetch) because only XHR exposes
 * upload progress, which the tray renders per item.
 */
function putSignedUpload(
  upload: SignedImageUpload,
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
      if (event.lengthComputable) options.onProgress?.({ loaded: event.loaded, total: event.total });
    };
    xhr.onerror = () => {
      finish();
      reject(new Error('The photo upload was interrupted. Check your network and retry.'));
    };
    xhr.ontimeout = () => {
      finish();
      reject(new Error('The photo upload timed out. Retry the upload.'));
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
      // A 400/403 here normally means the signed URL expired mid-upload.
      reject(
        new Error(
          xhr.status === 403 || xhr.status === 400
            ? 'The upload link expired. Retry the photo to get a fresh link.'
            : `The photo upload failed (HTTP ${xhr.status}). Retry the upload.`,
        ),
      );
    };
    xhr.send(file);
  });
}

export type UploadPhotoOptions = {
  signal?: AbortSignal;
  /** Called once the server issued the signed URL (before bytes start moving). */
  onSigned?: (upload: SignedImageUpload) => void;
  onProgress?: (progress: UploadProgress) => void;
};

/**
 * Upload one photo: ask the server for a path-bound signed URL, PUT the bytes
 * directly to Storage, then let the server verify the stored object. The photo
 * is not "ready" until `/api/attachments/complete` confirms the real bytes.
 */
export async function uploadPhoto(
  file: File,
  options: UploadPhotoOptions = {},
): Promise<SignedUploadResult> {
  const validation = validateAttachment(file);
  if (!validation.ok) throw new Error(validation.message);
  if (validation.kind !== 'image') throw new Error(`${validation.name} is not a photo.`);
  const mimeType = file.type || 'application/octet-stream';
  if (!isAllowedStorageImageMime(mimeType)) {
    throw new Error(
      `${validation.name} has an unsupported image format. Convert it to JPEG, PNG, WebP, HEIC, AVIF, GIF, BMP or TIFF.`,
    );
  }
  const signed = (await postJson(
    '/api/attachments/sign',
    { files: [{ name: sanitizeAttachmentName(file.name), size: file.size, type: mimeType }] },
    options.signal,
  )) as { uploads?: SignedImageUpload[] };
  const upload = signed.uploads?.[0];
  if (!upload?.signedUrl) throw new Error('Kavora could not prepare that photo upload. Please retry.');
  options.onSigned?.(upload);
  await putSignedUpload(upload, file, options);
  const completed = (await postJson('/api/attachments/complete', { id: upload.id }, options.signal)) as {
    attachments?: SignedUploadResult[];
  };
  const verified = completed.attachments?.[0];
  if (!verified) throw new Error('That photo could not be verified after upload. Retry the upload.');
  return verified;
}

export type PhotoUploadTask = {
  /** Stable client-side key; the tray owns ordering and previews. */
  key: string;
  file: File;
};

export type PhotoUploadHandlers = {
  onState?: (key: string, state: ImageUploadState) => void;
  onProgress?: (key: string, progress: UploadProgress) => void;
  onReady?: (key: string, result: SignedUploadResult) => void;
  onError?: (key: string, message: string) => void;
};

/**
 * Upload photos with a maximum concurrency of 3 (never sequentially, never ten
 * at once) and report each item independently so a single failure is retryable
 * without re-uploading the successful ones.
 */
export async function uploadPhotos(
  tasks: PhotoUploadTask[],
  handlers: PhotoUploadHandlers = {},
  options: { signal?: AbortSignal; concurrency?: number } = {},
): Promise<void> {
  const limit = Math.max(1, Math.min(options.concurrency ?? IMAGE_UPLOAD_CONCURRENCY, tasks.length || 1));
  let cursor = 0;
  const run = async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      const task = tasks[index];
      if (!task) return;
      if (options.signal?.aborted) return;
      handlers.onState?.(task.key, 'signing');
      try {
        const result = await uploadPhoto(task.file, {
          ...(options.signal ? { signal: options.signal } : {}),
          onSigned: () => handlers.onState?.(task.key, 'uploading'),
          onProgress: (progress) => handlers.onProgress?.(task.key, progress),
        });
        handlers.onState?.(task.key, 'verifying');
        handlers.onState?.(task.key, 'ready');
        handlers.onReady?.(task.key, result);
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') {
          handlers.onState?.(task.key, 'error');
          return;
        }
        handlers.onState?.(task.key, 'error');
        handlers.onError?.(
          task.key,
          error instanceof Error ? error.message : 'The photo could not be uploaded. Retry it.',
        );
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, run));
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
      const message = typeof record.error?.message === 'string'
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
