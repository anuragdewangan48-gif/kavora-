/**
 * Server-side attachment limit resolution.
 *
 * The shared contracts export the advertised defaults (30 MB per file, 12
 * files, 90 MB combined, 250 MB per-owner quota). Operators can tighten — and
 * only tighten — them per deployment through environment variables; every
 * value is clamped so an env var can never raise a limit above the hard
 * application cap the client and the bucket both enforce.
 */
import {
  DEFAULT_MAX_PENDING_UPLOADS,
  DEFAULT_OWNER_STORAGE_QUOTA_BYTES,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  MAX_IMAGE_ATTACHMENTS,
  MAX_TOTAL_ATTACHMENT_BYTES,
} from '@/features/attachments/contracts';

export type AttachmentServerLimits = {
  /** Hard per-file cap in bytes (never above the 30 MB application limit). */
  maxFileBytes: number;
  /** Combined raw bytes one message may register. */
  maxTotalBytes: number;
  /** Attachment count per message. */
  maxAttachments: number;
  /** Photo count per message. */
  maxImageAttachments: number;
  /** Per-owner storage quota for not-yet-expired uploads. */
  ownerQuotaBytes: number;
  /** Maximum unfinished (`pending`) uploads one owner may hold. */
  maxPendingUploads: number;
};

function envInt(env: Record<string, string | undefined>, name: string): number | null {
  const raw = env[name]?.trim();
  if (!raw) return null;
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function clamp(value: number | null, min: number, max: number, fallback: number): number {
  if (value === null) return fallback;
  return Math.min(Math.max(value, min), max);
}

export function resolveAttachmentLimits(
  env: Record<string, string | undefined> = process.env,
): AttachmentServerLimits {
  return {
    maxFileBytes: clamp(
      envInt(env, 'KAVORA_MAX_UPLOAD_BYTES'),
      1_000_000,
      MAX_ATTACHMENT_BYTES,
      MAX_ATTACHMENT_BYTES,
    ),
    maxTotalBytes: clamp(
      envInt(env, 'KAVORA_MAX_TOTAL_UPLOAD_BYTES'),
      1_000_000,
      MAX_TOTAL_ATTACHMENT_BYTES,
      MAX_TOTAL_ATTACHMENT_BYTES,
    ),
    maxAttachments: clamp(envInt(env, 'KAVORA_MAX_ATTACHMENTS'), 1, 50, MAX_ATTACHMENTS),
    maxImageAttachments: clamp(
      envInt(env, 'KAVORA_MAX_IMAGE_ATTACHMENTS'),
      1,
      MAX_ATTACHMENTS,
      MAX_IMAGE_ATTACHMENTS,
    ),
    ownerQuotaBytes: clamp(
      envInt(env, 'KAVORA_OWNER_STORAGE_QUOTA_BYTES'),
      1_000_000,
      5_000_000_000,
      DEFAULT_OWNER_STORAGE_QUOTA_BYTES,
    ),
    maxPendingUploads: clamp(
      envInt(env, 'KAVORA_MAX_PENDING_UPLOADS'),
      1,
      500,
      DEFAULT_MAX_PENDING_UPLOADS,
    ),
  };
}
