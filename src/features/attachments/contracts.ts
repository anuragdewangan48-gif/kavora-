/**
 * Chat request header that tells `/api/chat` the body carries processed
 * attachments, which raises its byte cap from the ordinary chat limit. Shared
 * so the browser and the route can never disagree on the spelling.
 */
export const ATTACHMENT_BODY_HEADER = 'x-kavora-attachments';

/** A single raw *document* file is capped at 3,000,000 bytes before Base64 conversion. */
export const MAX_ATTACHMENT_BYTES = 3_000_000;
/** Global per-message file cap, photos included. */
export const MAX_ATTACHMENTS = 12;

// ---------------------------------------------------------------------------
// Photos vs documents
//
// Photos never travel through a Next.js API route as Base64: the browser uploads
// them directly to private Supabase Storage with a short-lived signed URL, and the
// server hydrates them again from Storage. Their limits are therefore separate
// from the document limits, which still bound the JSON attachment/chat bodies.
// ---------------------------------------------------------------------------

/** Maximum photos a single message may carry. 10 selected must mean 10 analyzed. */
export const MAX_IMAGE_ATTACHMENTS = 10;
/** Maximum raw bytes for one photo, before any server-side normalization. */
export const MAX_IMAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** Maximum combined raw bytes across every photo in one message. */
export const MAX_TOTAL_IMAGE_ATTACHMENT_BYTES = 50 * 1024 * 1024;
/** Maximum photos hydrated into one provider request (mirrors the per-message cap). */
export const MAX_VISION_IMAGES = MAX_IMAGE_ATTACHMENTS;
/**
 * MIME allowlist for the private Storage bucket. Raster formats only: SVG is
 * excluded because it is an executable document, not a photograph.
 */
export const STORAGE_IMAGE_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
  'image/avif',
  'image/bmp',
  'image/tiff',
] as const;
export type StorageImageMimeType = (typeof STORAGE_IMAGE_MIME_TYPES)[number];
/** How long an uploaded photo may be re-used by a chat turn or a supported retry. */
export const ATTACHMENT_EXPIRY_MS = 24 * 60 * 60 * 1000;
/** Signed Supabase upload authorizations are deliberately much shorter lived. */
export const SIGNED_UPLOAD_TTL_SECONDS = 2 * 60 * 60;
/** Bounded server-side photo download/normalization concurrency. */
export const IMAGE_HYDRATION_CONCURRENCY = 2;
/** Bounded browser-side photo upload concurrency. */
export const IMAGE_UPLOAD_CONCURRENCY = 3;
/** Combined raw bytes of *documents*; photos are governed by the limits above. */
export const MAX_TOTAL_ATTACHMENT_BYTES = 4 * 1024 * 1024;
/** Hard cap for JSON request bodies carrying Base64 attachment data. */
export const MAX_ATTACHMENT_REQUEST_BYTES = 4 * 1024 * 1024;

/** Text extracted from one file and handed to the model. */
export const MAX_EXTRACTED_TEXT_CHARS = 200_000;
/** Text extracted across a whole turn; later files are truncated first. */
export const MAX_TOTAL_EXTRACTED_TEXT_CHARS = 380_000;
/** A vision-normalized image is re-encoded for a model, never the original bytes. */
export const MAX_PROCESSED_IMAGE_BYTES = MAX_ATTACHMENT_BYTES;
/**
 * Combined normalized image bytes carried as Base64 in one chat turn. This
 * keeps the encoded image payload below the 4 MiB body cap; the route also
 * limits the complete JSON body, including metadata and extracted text.
 */
export const MAX_TOTAL_PROCESSED_IMAGE_BYTES = MAX_ATTACHMENT_BYTES;
/** Longest edge sent to a vision model; beyond this models resample anyway. */
export const MAX_VISION_IMAGE_EDGE = 1568;

export const ACCEPTED_ATTACHMENT_EXTENSIONS = [
  // Photos and screenshots
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif', '.avif', '.bmp', '.tif', '.tiff', '.svg',
  // Documents and decks
  '.pdf', '.doc', '.docx', '.rtf', '.odt', '.ods', '.odp', '.ppt', '.pptx', '.pps', '.ppsx',
  '.xls', '.xlsx', '.csv', '.tsv', '.epub',
  // Archives: contents are listed and readable text inside is extracted
  '.zip',
  // Plain text, data and source code
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.ndjson', '.xml', '.yaml', '.yml', '.html', '.htm',
  '.css', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.java', '.go', '.rs', '.rb', '.php',
  '.sql', '.sh', '.bash', '.zsh', '.toml', '.ini', '.cfg', '.conf', '.log', '.env.example', '.tex',
] as const;

const EXTENSIONS = new Set<string>(ACCEPTED_ATTACHMENT_EXTENSIONS);
export const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif', '.avif', '.bmp', '.tif', '.tiff', '.svg']);
const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.ndjson', '.xml', '.yaml', '.yml', '.html', '.htm',
  '.css', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.java', '.go', '.rs', '.rb', '.php',
  '.sql', '.sh', '.bash', '.zsh', '.toml', '.ini', '.cfg', '.conf', '.log', '.env.example', '.tex',
  '.csv', '.tsv', '.rtf',
]);

/** Canonical content type per extension, used when a browser reports none. */
export const ATTACHMENT_MIME_BY_EXTENSION: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.gif': 'image/gif', '.heic': 'image/heic', '.heif': 'image/heif', '.avif': 'image/avif',
  '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff', '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.rtf': 'application/rtf', '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.pps': 'application/vnd.ms-powerpoint',
  '.ppsx': 'application/vnd.openxmlformats-officedocument.presentationml.slideshow',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv', '.tsv': 'text/tab-separated-values',
  '.epub': 'application/epub+zip',
  '.zip': 'application/zip',
  '.txt': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown',
  '.json': 'application/json', '.jsonl': 'application/x-ndjson', '.ndjson': 'application/x-ndjson',
  '.xml': 'application/xml', '.yaml': 'application/yaml', '.yml': 'application/yaml',
  '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css',
  '.js': 'text/javascript', '.jsx': 'text/javascript', '.mjs': 'text/javascript', '.cjs': 'text/javascript',
  '.ts': 'text/typescript', '.tsx': 'text/typescript', '.py': 'text/x-python', '.java': 'text/x-java',
  '.go': 'text/x-go', '.rs': 'text/x-rust', '.rb': 'text/x-ruby', '.php': 'text/x-php',
  '.sql': 'application/sql', '.sh': 'text/x-shellscript', '.bash': 'text/x-shellscript',
  '.zsh': 'text/x-shellscript', '.toml': 'application/toml', '.ini': 'text/plain', '.cfg': 'text/plain',
  '.conf': 'text/plain', '.log': 'text/plain', '.tex': 'text/x-tex',
};

export type AttachmentKind = 'image' | 'pdf' | 'document' | 'spreadsheet' | 'presentation' | 'archive' | 'text';
export type AttachmentStatus = 'queued' | 'reading' | 'ready' | 'uploading' | 'processing' | 'error';

export type AttachmentMetadata = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: AttachmentKind;
  status: AttachmentStatus;
  previewUrl?: string;
  error?: string;
};

export type AttachmentPayload = Omit<AttachmentMetadata, 'status' | 'previewUrl' | 'error'> & {
  dataUrl: string;
};

export type AttachmentProvenance = { label: string; index?: number; kind?: string };

/**
 * A server-processed attachment. Images carry a bounded, vision-normalized data
 * URL; documents carry extracted text. PDFs additionally retain their validated
 * source bytes as Base64 for Gemini's native document input. These payloads are
 * kept in memory for the active turn and are never persisted to the workspace.
 */
export type ProcessedAttachment = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: AttachmentKind;
  sha256: string;
  content?: string;
  imageDataUrl?: string;
  /** Original PDF bytes, Base64-encoded for Gemini inlineData. */
  pdfBase64?: string;
  width?: number;
  height?: number;
  pageCount?: number;
  slideCount?: number;
  sheetNames?: string[];
  entryCount?: number;
  truncated?: boolean;
  provenance: AttachmentProvenance[];
};

/** The compact shape a chat turn sends after processing. */
export type PreparedAttachment = Omit<ProcessedAttachment, 'sha256'> & { sha256?: string };

export function extensionOf(name: string): string {
  const clean = name.replaceAll('\\', '/').split('/').at(-1)?.trim() ?? '';
  const index = clean.lastIndexOf('.');
  return index > 0 ? clean.slice(index).toLowerCase() : '';
}

export function sanitizeAttachmentName(name: string): string {
  const clean = name.replaceAll('\\', '/').split('/').at(-1)?.replace(/[\u0000-\u001f\u007f]/g, '').trim() || 'attachment';
  return clean.slice(0, 180);
}

export function isGenericMime(mimeType: string | undefined): boolean {
  const value = (mimeType ?? '').trim().toLowerCase();
  return !value || value === 'application/octet-stream' || value === 'binary/octet-stream' || value === 'application/unknown';
}

/** Browser-reported type, repaired from the extension when it is missing or generic. */
export function normalizedMimeType(name: string, mimeType = ''): string {
  const extension = extensionOf(name);
  if (isGenericMime(mimeType)) return ATTACHMENT_MIME_BY_EXTENSION[extension] ?? 'application/octet-stream';
  return mimeType.trim().toLowerCase();
}

export function attachmentKind(name: string, mimeType = ''): AttachmentKind | null {
  const extension = extensionOf(name);
  if (!EXTENSIONS.has(extension)) return null;
  const mime = normalizedMimeType(name, mimeType);
  if (IMAGE_EXTENSIONS.has(extension)) {
    if (isGenericMime(mimeType) || mime.startsWith('image/')) return 'image';
    return null;
  }
  if (extension === '.pdf') return mime === 'application/pdf' || isGenericMime(mimeType) ? 'pdf' : null;
  if (extension === '.zip' || extension === '.epub') {
    return ['application/zip', 'application/epub+zip', 'application/octet-stream'].includes(mime) || isGenericMime(mimeType) ? 'archive' : null;
  }
  if (['.ppt', '.pptx', '.pps', '.ppsx', '.odp'].includes(extension)) return 'presentation';
  if (['.xls', '.xlsx', '.ods', '.csv', '.tsv'].includes(extension)) return 'spreadsheet';
  if (['.doc', '.docx', '.rtf', '.odt'].includes(extension)) return 'document';
  if (TEXT_EXTENSIONS.has(extension)) return 'text';
  return null;
}

/** Human-readable byte limit, used in validation messages. */
function megabytes(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return Number.isInteger(mib) ? `${mib} MiB` : `${mib.toFixed(1)} MiB`;
}

export function attachmentSizeLimit(kind: AttachmentKind): number {
  return kind === 'image' ? MAX_IMAGE_ATTACHMENT_BYTES : MAX_ATTACHMENT_BYTES;
}

/** Server-normalized image payloads keep the existing 3 MB single-image cap. */
export function attachmentLimitMessage(kind: AttachmentKind): string {
  return kind === 'image'
    ? `Photo too large. Kavora supports photos up to ${megabytes(MAX_IMAGE_ATTACHMENT_BYTES)} each.`
    : 'File too large. Kavora currently supports files up to 3MB.';
}

export function validateAttachment(input: { name: string; size: number; type?: string }): { ok: true; kind: AttachmentKind; name: string; mimeType: string } | { ok: false; message: string } {
  const name = sanitizeAttachmentName(input.name);
  if (!Number.isSafeInteger(input.size) || input.size < 1) return { ok: false, message: 'The file is empty or its size is invalid.' };
  const kind = attachmentKind(name, input.type ?? '');
  if (!kind) return { ok: false, message: `${name} is not a supported image, PDF, Office document, presentation, spreadsheet, ZIP archive, ebook, text, or code file.` };
  // Photos and documents have separate caps; a photo never fails the 3 MB
  // document rule and a document never fails the 10 MiB photo rule.
  if (input.size > attachmentSizeLimit(kind)) {
    return { ok: false, message: attachmentLimitMessage(kind) };
  }
  return { ok: true, kind, name, mimeType: normalizedMimeType(name, input.type ?? '') };
}

/** Photo count and photo byte budget for one message, independent of documents. */
export function imageAttachmentErrors(files: Array<{ name: string; size: number; type?: string }>): string[] {
  const errors: string[] = [];
  const images = files.filter((file) => attachmentKind(sanitizeAttachmentName(file.name), file.type ?? '') === 'image');
  if (images.length > MAX_IMAGE_ATTACHMENTS) {
    errors.push(
      `Attach up to ${MAX_IMAGE_ATTACHMENTS} photos per message. Remove ${
        images.length - MAX_IMAGE_ATTACHMENTS
      } before sending.`,
    );
  }
  const imageBytes = images.reduce((sum, file) => sum + Math.max(0, file.size), 0);
  if (imageBytes > MAX_TOTAL_IMAGE_ATTACHMENT_BYTES) {
    errors.push(
      `Photos must total ${megabytes(MAX_TOTAL_IMAGE_ATTACHMENT_BYTES)} or less. This selection is ${megabytes(
        imageBytes,
      )}.`,
    );
  }
  return errors;
}

/**
 * Validate one message's complete selection.
 *
 * - The global 12-file cap applies to photos and documents together.
 * - Photos are limited to 10 files / 50 MiB.
 * - Documents keep the 3 MB per-file and 4 MiB combined rules.
 */
export function validateAttachmentBatch(files: Array<{ name: string; size: number; type?: string }>): string[] {
  const errors: string[] = [];
  if (files.length > MAX_ATTACHMENTS) errors.push(`Attach up to ${MAX_ATTACHMENTS} files at once.`);
  for (const file of files.slice(0, MAX_ATTACHMENTS)) {
    const result = validateAttachment(file);
    if (!result.ok) errors.push(result.message);
  }
  errors.push(...imageAttachmentErrors(files));
  const documentBytes = files
    .filter((file) => {
      const kind = attachmentKind(sanitizeAttachmentName(file.name), file.type ?? '');
      return kind !== null && kind !== 'image';
    })
    .reduce((sum, file) => sum + Math.max(0, file.size), 0);
  if (documentBytes > MAX_TOTAL_ATTACHMENT_BYTES) errors.push('The combined attachment size must be 4 MiB or less.');
  return errors;
}

const PREPARED_IMAGE_DATA_URL = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=\r\n]+)$/;

export function imageBytesFromDataUrl(dataUrl: string): number {
  const match = PREPARED_IMAGE_DATA_URL.exec(dataUrl);
  if (!match) return -1;
  const base64 = match[2]!.replace(/[\r\n]/g, '');
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

/** MIME type embedded in a `data:` URL, used so provider payloads match the bytes. */
export function mimeTypeFromDataUrl(dataUrl: string): string | undefined {
  const match = /^data:([^;,]+)/i.exec(dataUrl);
  const mime = match?.[1]?.trim().toLowerCase();
  return mime || undefined;
}

/** Return decoded bytes for strict, unwrapped Base64, or -1 for malformed input. */
function base64ByteLength(value: string): number {
  if (
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  ) {
    return -1;
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

/** Check the file signature without decoding or allocating the complete PDF. */
function hasPdfBase64Signature(value: string): boolean {
  try {
    return atob(value.slice(0, 8)).startsWith('%PDF-');
  } catch {
    return false;
  }
}

/**
 * Validate a client-supplied processed attachment before it reaches a model.
 * The upload route already produced these values; this is the chat boundary's
 * zero-trust re-check for size, shape, and type.
 */
export function validatePreparedAttachment(value: unknown):
  | { ok: true; attachment: PreparedAttachment }
  | { ok: false; message: string; code?: 'PAYLOAD_TOO_LARGE' } {
  if (!value || typeof value !== 'object') return { ok: false, message: 'Attachment metadata is malformed.' };
  const input = value as Record<string, unknown>;
  if (typeof input.id !== 'string' || !input.id.trim() || input.id.length > 100) return { ok: false, message: 'Attachment id is invalid.' };
  if (typeof input.name !== 'string') return { ok: false, message: 'Attachment name is invalid.' };
  const name = sanitizeAttachmentName(input.name);
  const mimeType = typeof input.mimeType === 'string' ? normalizedMimeType(name, input.mimeType) : normalizedMimeType(name);
  const kind = attachmentKind(name, mimeType);
  if (!kind) return { ok: false, message: `${name} is not a supported attachment type.` };
  if (typeof input.size !== 'number' || !Number.isSafeInteger(input.size) || input.size < 1) {
    return { ok: false, message: `${name} has an invalid size.` };
  }
  if (input.size > MAX_ATTACHMENT_BYTES) {
    return {
      ok: false,
      message: 'File too large. Kavora currently supports files up to 3MB.',
      code: 'PAYLOAD_TOO_LARGE',
    };
  }
  if (input.kind !== undefined && input.kind !== kind) return { ok: false, message: `${name} does not match its declared kind.` };
  const content = input.content;
  if (content !== undefined && (typeof content !== 'string' || content.length > MAX_EXTRACTED_TEXT_CHARS)) {
    return { ok: false, message: `${name} has invalid extracted text.` };
  }
  if (content !== undefined && kind === 'image') return { ok: false, message: `${name} cannot carry text and image data together.` };
  const imageDataUrl = input.imageDataUrl;
  if (imageDataUrl !== undefined) {
    if (kind !== 'image' || typeof imageDataUrl !== 'string') return { ok: false, message: `${name} has invalid image data.` };
    const bytes = imageBytesFromDataUrl(imageDataUrl);
    if (bytes < 1) return { ok: false, message: `${name} image data is invalid.` };
    if (bytes > MAX_PROCESSED_IMAGE_BYTES) {
      return { ok: false, message: `${name} image data is too large.`, code: 'PAYLOAD_TOO_LARGE' };
    }
  }
  const pdfBase64 = input.pdfBase64;
  if (pdfBase64 !== undefined) {
    if (kind !== 'pdf' || typeof pdfBase64 !== 'string') {
      return { ok: false, message: `${name} has invalid PDF data.` };
    }
    if (pdfBase64.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4) {
      return { ok: false, message: `${name} PDF data is too large.`, code: 'PAYLOAD_TOO_LARGE' };
    }
    const pdfBytes = base64ByteLength(pdfBase64);
    if (
      pdfBytes !== input.size ||
      pdfBytes > MAX_ATTACHMENT_BYTES ||
      !hasPdfBase64Signature(pdfBase64)
    ) {
      return { ok: false, message: `${name} PDF data is invalid.` };
    }
  }
  if (!content && !imageDataUrl && !pdfBase64) {
    return { ok: false, message: `${name} has no readable content.` };
  }
  const provenance = Array.isArray(input.provenance)
    ? input.provenance.slice(0, 64).flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return [];
        const item = entry as Record<string, unknown>;
        if (typeof item.label !== 'string' || item.label.length > 300) return [];
        return [{ label: item.label, ...(typeof item.index === 'number' ? { index: item.index } : {}), ...(typeof item.kind === 'string' ? { kind: item.kind.slice(0, 40) } : {}) }];
      })
    : [];
  return {
    ok: true,
    attachment: {
      id: input.id.slice(0, 100),
      name,
      mimeType,
      size: input.size,
      kind,
      ...(typeof input.sha256 === 'string' && /^[a-f0-9]{64}$/.test(input.sha256) ? { sha256: input.sha256 } : {}),
      ...(typeof content === 'string' ? { content } : {}),
      ...(typeof imageDataUrl === 'string' ? { imageDataUrl } : {}),
      ...(typeof pdfBase64 === 'string' ? { pdfBase64 } : {}),
      ...(typeof input.width === 'number' && Number.isFinite(input.width) ? { width: Math.round(input.width) } : {}),
      ...(typeof input.height === 'number' && Number.isFinite(input.height) ? { height: Math.round(input.height) } : {}),
      ...(typeof input.pageCount === 'number' && Number.isFinite(input.pageCount) ? { pageCount: Math.round(input.pageCount) } : {}),
      ...(typeof input.slideCount === 'number' && Number.isFinite(input.slideCount) ? { slideCount: Math.round(input.slideCount) } : {}),
      ...(Array.isArray(input.sheetNames) ? { sheetNames: input.sheetNames.filter((sheet): sheet is string => typeof sheet === 'string').slice(0, 64).map((sheet) => sheet.slice(0, 120)) } : {}),
      ...(typeof input.entryCount === 'number' && Number.isFinite(input.entryCount) ? { entryCount: Math.round(input.entryCount) } : {}),
      ...(input.truncated === true ? { truncated: true } : {}),
      provenance,
    },
  };
}

export function validatePreparedAttachments(values: unknown):
  | { ok: true; attachments: PreparedAttachment[] }
  | { ok: false; message: string; code?: 'PAYLOAD_TOO_LARGE' } {
  if (values === undefined) return { ok: true, attachments: [] };
  if (!Array.isArray(values)) return { ok: false, message: 'Attachments must be an array.' };
  if (values.length > MAX_ATTACHMENTS) return { ok: false, message: `Attach no more than ${MAX_ATTACHMENTS} files.` };
  const attachments: PreparedAttachment[] = [];
  let attachmentTotal = 0;
  let textTotal = 0;
  let imageTotal = 0;
  for (const value of values) {
    const result = validatePreparedAttachment(value);
    if (!result.ok) return result;
    attachmentTotal += result.attachment.size;
    if (attachmentTotal > MAX_TOTAL_ATTACHMENT_BYTES) {
      return {
        ok: false,
        message: 'The combined attachment size must be 4 MiB or less.',
        code: 'PAYLOAD_TOO_LARGE',
      };
    }
    textTotal += result.attachment.content?.length ?? 0;
    imageTotal += result.attachment.imageDataUrl ? Math.max(0, imageBytesFromDataUrl(result.attachment.imageDataUrl)) : 0;
    attachments.push(result.attachment);
  }
  if (textTotal > MAX_TOTAL_EXTRACTED_TEXT_CHARS) return { ok: false, message: 'The combined attachment text is too large.' };
  if (imageTotal > MAX_TOTAL_PROCESSED_IMAGE_BYTES) {
    return { ok: false, message: 'The combined image data is too large.', code: 'PAYLOAD_TOO_LARGE' };
  }
  return { ok: true, attachments };
}

export function isSafeZipEntry(path: string): boolean {
  const normalized = path.replaceAll('\\', '/');
  return !normalized.startsWith('/') && !normalized.split('/').some((part) => part === '..') && !/^[a-z]:\//i.test(normalized);
}

// ---------------------------------------------------------------------------
// Direct photo upload references
//
// The browser never sends photo bytes to /api/chat. It sends the opaque ids the
// sign route issued; the server re-resolves each id against the owner-scoped
// metadata table and downloads the object from private Storage itself.
// ---------------------------------------------------------------------------

/** Metadata-only photo reference carried by a chat turn. */
export type ImageAttachmentReference = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  width?: number;
  height?: number;
};

/** What `/api/attachments/sign` returns for one accepted photo. */
export type SignedImageUpload = {
  id: string;
  /** Private bucket path. Owner-scoped and server-generated; never client supplied. */
  objectPath: string;
  /** Absolute, short-lived Supabase Storage signed upload URL. */
  signedUrl: string;
  /** The upload token embedded in `signedUrl`, for the documented PUT contract. */
  token: string;
  expiresAt: string;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isAttachmentUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

export function isAllowedStorageImageMime(mimeType: string | undefined): mimeType is StorageImageMimeType {
  const value = (mimeType ?? '').trim().toLowerCase();
  return (STORAGE_IMAGE_MIME_TYPES as readonly string[]).includes(value);
}

/**
 * Validate the `imageAttachmentIds` field of a chat request: at most 10 ids,
 * each a UUID, no duplicates. Returns the ids in the order the user attached
 * them, because attachment order is part of the answer contract.
 */
export function validateImageAttachmentIds(
  value: unknown,
): { ok: true; ids: string[] } | { ok: false; message: string } {
  if (value === undefined) return { ok: true, ids: [] };
  if (!Array.isArray(value)) return { ok: false, message: 'Photo references must be an array.' };
  if (value.length > MAX_IMAGE_ATTACHMENTS) {
    return { ok: false, message: `Attach up to ${MAX_IMAGE_ATTACHMENTS} photos per message.` };
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isAttachmentUuid(entry)) return { ok: false, message: 'A photo reference is invalid.' };
    if (seen.has(entry)) return { ok: false, message: 'The same photo was referenced twice.' };
    seen.add(entry);
    ids.push(entry);
  }
  return { ok: true, ids };
}
