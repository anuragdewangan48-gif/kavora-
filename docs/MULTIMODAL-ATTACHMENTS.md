# Multimodal attachments

Kavora accepts **30 MB per file** across six families — documents (PDF, DOCX,
DOC, TXT, CSV, XLSX, PPTX), images (JPEG, PNG, WebP, GIF, HEIC, HEIF, AVIF),
audio (MP3, WAV, M4A, AAC, OGG, FLAC, WebM), video (MP4, MOV, WebM, MKV),
ZIP archives, and text/code files — and uploads every one of them **directly
from the browser to a private Supabase Storage bucket**. Chat requests carry
only compact opaque ids; the server hydrates the bytes, runs a bounded
processing pass, and reports honestly when something could not be analyzed.
Nothing is ever silently truncated, and no unsupported format is advertised as
working.

## Limits

| Limit | Value | Where enforced |
| --- | --- | --- |
| Per file | 30,000,000 bytes (30 MB) | client validation, sign route, complete route, bucket CHECK |
| Combined per message | 90,000,000 bytes (90 MB) | client batch validation, hydration budget |
| Files per message | 12 | client + sign + chat validation |
| Photos per message | 10 | client + sign + chat validation |
| Live upload quota per owner | 250 MB (default) | sign route via `kavora_owner_attachment_bytes` RPC |
| Pending (uncompleted) uploads | 40 (default) | sign route |
| Attachment expiry | 24 hours | row `expires_at` + nightly cleanup cron |
| Signed upload URL TTL | 2 hours | `SIGNED_UPLOAD_TTL_SECONDS` |

All byte values are decimal MB, matching the UI. The server clamps every
`KAVORA_*` limit variable so an environment value can only **tighten** a cap,
never raise it; the bucket's own 30 MB CHECK is the final backstop. The UI
never claims "unlimited" anything.

## Upload: browser → private Storage

One bounded pipeline for every kind (`uploadAttachment` /
`uploadAttachmentPool` in `src/features/attachments/client.ts`):

1. **Sign** — `POST /api/attachments/sign` validates size, MIME (extension +
   browser type), counts and quota, generates the server-owned object path
   (`owners/<ownerId>/<uuid>.<ext>`), and returns short-lived signed URLs. An
   optional client `uploadKey` makes signing **idempotent**: a retry re-uses
   the same row and object path instead of registering a duplicate, and a
   reused key with a stale object deletes the old bytes first.
2. **PUT** — the browser uploads the raw `File` with `x-upsert: false` and
   real `XMLHttpRequest` progress. No Base64 ever crosses the wire.
3. **Complete** — `POST /api/attachments/complete` re-reads the record
   (owner-scoped, unexpired), confirms the stored object exists with the
   declared size, sniffs the first 64 KB of **actual bytes** to verify the
   claimed type, then runs the bounded processing pass and caches the outcome
   on the row.

Uploads run through a pool capped at **2 concurrent items** with exponential
backoff + jitter (3 attempts) for network/429/5xx failures; permanent
rejections (unsupported type, quota, too large) surface immediately. Removing
a chip aborts its in-flight request and fires a best-effort
`DELETE /api/attachments/[id]` (owner-scoped; the Storage object is deleted
before the row, and the nightly sweep owns anything the browser misses).

### Tray states

`validating → uploading → processing → ready | partial | error`

- `ready` — verified and processed; sendable.
- `partial` — verified, but only metadata could be read (see below); still
  sendable, labelled honestly ("metadata only").
- `error` — retryable via the chip's retry button; blocks sending until the
  chip succeeds or is removed.

## Processing: four specialized paths

Processing runs **once** on the complete route (outside any chat request) and
is cached on the owner-scoped row (`processing_status`, `processed_content`,
`processed_meta`). Chat hydration reads the cache; on a cache miss it runs the
same bounded pass inline. Failures are typed outcomes with fixed,
credential-free messages — a failed row reports `processingStatus: "failed"`
and can be retried; it never fails the chat request by itself.

1. **Images** — verified by magic bytes at complete time; normalized
   (resized/re-encoded) per provider only during chat hydration, so a 30 MB
   photo never becomes a multi-megabyte provider payload.
2. **Documents** — text extracted server-side (pdfjs / OOXML / plain text)
   with a shared per-message character budget; native PDF bytes ≤ 10 MB also
   ride along for Gemini (`pdfs` is serialized **only** for Gemini — OpenAI and
   Anthropic wire formats ignore it).
3. **Audio** — container metadata from 256 KB head/tail windows, plus a
   server-produced transcript via the existing Groq Whisper helper when
   `GROQ_API_KEY` is set and the file is ≤ 24 MB. Without a transcript the
   attachment is marked `partial` and the model is told to say so.
4. **Video** — metadata (dimensions, duration, container) from head/tail
   windows only. There is **no FFmpeg on Vercel and no in-memory queue**:
   video content is never watched or transcribed, and the prompt instructions
   (`MEDIA_ATTACHMENT_INSTRUCTIONS`) require the model to say exactly that.

## Chat: compact references, server hydration

The composer sends `attachmentIds: string[]` — opaque UUIDs only. Legacy
payload attachments (Base64 previews / native PDFs) still ride the old
`attachments` array for backward compatibility, and `imageAttachmentIds` is
kept for older clients; the chat route unions and de-duplicates them. The
chat body carries **no Base64 bytes and no Storage URLs**, and the id fields
are stripped before the request reaches the model engine.

Hydration (`hydrateStorageAttachments`) is **all-or-nothing**: every id is
re-read owner-scoped, size/MIME/type verified, and either all attachments
reach the prompt or the turn fails with a clear, fixed error — a subset is
never sent while the user believes all files were read. Per-message extracted
text stays within a shared budget; nothing is silently dropped to fit.

## Provider compatibility and honest reporting

- Vision-capable models get images; text-only models fail with an explicit
  "model cannot read photos" error instead of a fake answer.
- Gemini alone receives native PDF bytes; every provider receives extracted
  text with untrusted-data labelling and provenance.
- `partial`/`failed` states are surfaced to the user and to the model; the
  model is instructed never to claim it heard, watched, or read something
  that was not actually analyzed.
- KIR/provider compatibility checks and the all-or-nothing attachment
  reporting live in the chat route and engine prompt assembly.

## Persistence and retry

Sent messages keep display metadata (name, kind, size) plus `storageBacked`;
preview blobs are stripped from the persisted snapshot. Storage references
are valid for 24 hours — a Retry older than the window re-sends without the
reference instead of silently failing hydration. In-session retries re-use the
same `uploadKey`, so a retry can never double-register an upload.

## Storage security and cleanup

- Private bucket `kavora-ephemeral-attachments`; object paths are
  server-generated under `owners/<ownerId>/` and the browser never learns the
  service-role key. Signed URLs are short-lived and path-scoped.
- **No Storage RLS with `auth.uid()`** — Kavora uses a guest-owner identity
  (`src/server/identity/owner.ts`), so ownership is enforced server-side in
  every route (sign/complete/delete/hydration all scope by `owner_id`).
- A per-owner live-bytes quota (RPC `kavora_owner_attachment_bytes`) and a
  pending-upload cap stop runaway storage.
- `GET /api/attachments/cleanup` (cron, `CRON_SECRET`) deletes expired
  objects first, then their rows, oldest first, bounded per run.
- Bucket width/migrations live in `supabase/migrations/`
  (`20261214090000_ephemeral_image_attachments.sql`,
  `20261214120000_multimodal_attachment_uploads.sql`): 30 MB CHECK, the full
  MIME allow-list, `media_kind`, `processing_status/error`,
  `processed_content/meta`, `client_key` with a partial unique index
  `(owner_id, client_key)`, and the quota RPC.

## Required environment

- `NEXT_PUBLIC_SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` — Storage and
  PostgREST (server-only; never exposed to the browser).
- `CRON_SECRET` — attachment expiry sweep.
- `GROQ_API_KEY` (optional) — audio transcription; without it audio uploads
  still work and are honestly marked metadata-only.
- Optional tighten-only limits: `KAVORA_MAX_UPLOAD_BYTES`,
  `KAVORA_MAX_TOTAL_UPLOAD_BYTES`, `KAVORA_MAX_ATTACHMENTS`,
  `KAVORA_MAX_IMAGE_ATTACHMENTS`, `KAVORA_OWNER_STORAGE_QUOTA_BYTES`,
  `KAVORA_MAX_PENDING_UPLOADS` (documented in `.env.example`).

## Verification

```bash
npm run typecheck   # tsc --noEmit
npm run lint
npx vitest run tests/multimodal-30mb-upload.test.ts \
  tests/attachment-direct-upload-routes.test.ts \
  tests/attachment-size-limits.test.ts \
  tests/attachment-client-size-limits.test.ts \
  tests/multimodal-attachments.test.ts \
  tests/multimodal-extraction.test.ts \
  tests/multimodal-ten-photo-pipeline.test.ts \
  tests/chat-attachments-pipeline.test.tsx \
  tests/attachment-upload-toast.test.tsx
```

The focused suite covers: the 30 MB/90 MB budgets for every kind, magic-byte
content verification (including spoofed files), bounded Storage window reads
(including Range-ignoring servers), sign/complete idempotency and
owner-scoping, concurrency-2 uploads with progress/cancel/retry, all-or-nothing
hydration, and the honest media prompt instructions. `npm run test:db` needs a
disposable Postgres and is reported separately when unavailable.
