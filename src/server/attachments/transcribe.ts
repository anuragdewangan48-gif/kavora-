/**
 * Server-side audio transcription for uploaded attachments.
 *
 * Reuses the same Groq Whisper deployment the voice dictation path already
 * depends on (`POST /api/tools` uses it for dictation clips), but calls the
 * upstream directly from the server because the attachment bytes never reach
 * the browser again. Every failure is reported as a typed reason so callers
 * can surface an honest "not transcribed" state instead of pretending.
 *
 * The service key never leaves this module, and upstream error bodies are
 * never logged or forwarded.
 */
import { MAX_TRANSCRIPTION_BYTES } from '@/features/attachments/contracts';
import { isServerProvidersEnabled } from '@/lib/ai/rate-limit';

const WHISPER_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const WHISPER_MODEL = 'whisper-large-v3-turbo';
/** Bounded so a slow transcript can never exhaust the route's budget. */
const WHISPER_TIMEOUT_MS = 75_000;

/** MIME types the upstream accepts for attachment transcription. */
const TRANSCRIBABLE_MIMES = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/mp4',
  'audio/x-m4a',
  'audio/aac',
  'audio/ogg',
  'audio/opus',
  'audio/flac',
  'audio/x-flac',
  'audio/webm',
]);

export type TranscribeFailure =
  | 'unavailable'
  | 'too_large'
  | 'unsupported'
  | 'timeout'
  | 'rate_limited'
  | 'upstream';

export type TranscribeResult =
  | { ok: true; text: string }
  | { ok: false; reason: TranscribeFailure };

function extensionForMime(mime: string): string {
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('ogg') || mime.includes('opus')) return 'ogg';
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3';
  if (mime.includes('mp4') || mime.includes('m4a')) return 'm4a';
  if (mime.includes('flac')) return 'flac';
  if (mime.includes('wav')) return 'wav';
  return 'mp3';
}

/** True when a transcription attempt could succeed at all (key + gate). */
export function isTranscriptionConfigured(): boolean {
  return Boolean(process.env.GROQ_API_KEY?.trim()) && isServerProvidersEnabled();
}

/**
 * Transcribe one audio attachment. Returns a typed failure for every way this
 * can go wrong; it never throws and never returns a fabricated transcript.
 */
export async function transcribeAudio(
  bytes: Buffer,
  mimeType: string,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<TranscribeResult> {
  const mime = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!TRANSCRIBABLE_MIMES.has(mime)) return { ok: false, reason: 'unsupported' };
  if (bytes.length === 0 || bytes.length > MAX_TRANSCRIPTION_BYTES) {
    return { ok: false, reason: 'too_large' };
  }
  const apiKey = process.env.GROQ_API_KEY?.trim();
  if (!apiKey || !isServerProvidersEnabled()) return { ok: false, reason: 'unavailable' };

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const form = new FormData();
  form.set(
    'file',
    new Blob([new Uint8Array(bytes)], { type: mime }),
    `attachment.${extensionForMime(mime)}`,
  );
  form.set('model', WHISPER_MODEL);
  form.set('response_format', 'json');
  form.set('temperature', '0');

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException('Transcription timed out', 'TimeoutError')),
    WHISPER_TIMEOUT_MS,
  );
  const onOuterAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', onOuterAbort, { once: true });
  try {
    const response = await fetchImpl(WHISPER_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: controller.signal,
      cache: 'no-store',
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 429) return { ok: false, reason: 'rate_limited' };
      if (response.status === 400 || response.status === 413) return { ok: false, reason: 'too_large' };
      return { ok: false, reason: 'upstream' };
    }
    const payload = (await response.json()) as { text?: unknown };
    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    if (!text) return { ok: false, reason: 'upstream' };
    return { ok: true, text: text.slice(0, 400_000) };
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      return { ok: false, reason: 'timeout' };
    }
    if (options.signal?.aborted) return { ok: false, reason: 'timeout' };
    return { ok: false, reason: 'upstream' };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onOuterAbort);
  }
}

/** Fixed, credential-free explanation for a transcription failure. */
export function transcriptionFailureNote(reason: TranscribeFailure): string {
  switch (reason) {
    case 'unavailable':
      return 'Audio transcription is not configured on this deployment.';
    case 'too_large':
      return `Audio is larger than the ${Math.round(MAX_TRANSCRIPTION_BYTES / 1_000_000)} MB transcription limit.`;
    case 'unsupported':
      return 'This audio format cannot be transcribed.';
    case 'timeout':
      return 'Audio transcription timed out.';
    case 'rate_limited':
      return 'Audio transcription is busy right now.';
    case 'upstream':
    default:
      return 'Audio transcription service failed.';
  }
}
