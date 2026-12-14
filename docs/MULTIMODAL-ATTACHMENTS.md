# Multimodal attachments

Kavora accepts up to **10 photos** and up to **12 files** in one message, and hands every supplied photo to the vision model in a *single* user turn. Photos no longer travel through a Next.js API route: the browser uploads them directly to a private Supabase Storage bucket with a short-lived signed URL, the server verifies the stored object, and the photo bytes are hydrated back on the server at chat time.

## Limits

| Limit | Value |
| --- | --- |
| Photos per message | 10 (`MAX_IMAGE_ATTACHMENTS`) |
| Files per message (photos + documents) | 12 (`MAX_ATTACHMENTS`) |
| Raw photo size | 10 MiB (`MAX_IMAGE_ATTACHMENT_BYTES`) |
| Combined raw photo size | 50 MiB (`MAX_TOTAL_IMAGE_ATTACHMENT_BYTES`) |
| Document size (unchanged) | 3 MB (`MAX_ATTACHMENT_BYTES`) |
| Combined document size (unchanged) | 4 MiB (`MAX_TOTAL_ATTACHMENT_BYTES`) |
| Document-bearing `/api/chat` JSON body | 4 MiB (`MAX_ATTACHMENT_REQUEST_BYTES`) |
| Attachment lifetime | 24 h (`ATTACHMENT_EXPIRY_MS`) |

Limits are enforced on both sides: `validateAttachment` / `validateAttachmentBatch` / `imageAttachmentErrors` in `src/features/attachments/contracts.ts` are shared by the tray, the sign route and the server processor. A user may attach 10 photos plus 2 documents. The 11th photo is refused with an explicit message — never dropped silently.

## Photo upload: browser → private Storage

1. `POST /api/attachments/sign` (same-origin, rate limited, ≤ 64 KB body)
   - resolves the owner through `getOwner()` and returns the existing owner cookie via `withOwnerCookie()`;
   - validates names, sizes and the raster-MIME allowlist;
   - generates a random path `owners/<ownerId>/<uuid>.<ext>` (never client-supplied);
   - stores a `pending` row in `public.kavora_ephemeral_attachments` with a 24 h expiry;
   - calls Supabase Storage `POST /storage/v1/object/upload/sign/{bucket}/{path}` and returns `{ id, objectPath, signedUrl, token, expiresAt }`.
2. The browser performs exactly one `PUT` to the signed URL (`uploadToSignedUrl` contract: token in the query string, raw file as the body, `Content-Type` set) via XHR so real upload progress is available. Concurrency is capped at **3**.
3. `POST /api/attachments/complete` verifies the upload server-side before the photo is "ready":
   - the row belongs to this owner,
   - it has not expired,
   - `GET /storage/v1/object/info/...` reports the declared byte size,
   - the stored bytes match that size and their magic bytes are an allowed image format.
   A browser-reported success alone is never trusted.

Nothing about the photo is ever Base64-encoded in the browser, and no signed URL or token is persisted.

## Chat: compact references, server hydration

`/api/chat` accepts `imageAttachmentIds: string[]` (≤ 10 unique UUIDs). The route resolves the owner, then `hydrateImageAttachments()` (`src/server/attachments/storage.ts`):

- resolves all ids in one owner-scoped PostgREST query,
- rejects unknown/cross-owner ids, expired rows, `pending` rows and oversized rows (all-or-nothing),
- downloads each private object with the server-only service_role credential (bounded concurrency **2**),
- verifies byte length and real image format from magic bytes,
- normalises through the existing `normalizeImageForVision()` (1560/1568 px edge, JPEG),
- returns `PreparedAttachment` objects in the user's original order with the original filenames.

Photos are merged ahead of the validated documents and passed into the unchanged AI pipeline. Normalised images are never returned to the browser and never persisted.

The existing 4 MiB document-bearing chat body limit is unchanged — photo bytes no longer depend on it.

## Model handoff: all photos, or an honest error

`attachAttachmentsToTurn()` in `src/lib/ai/engine.ts`:

- **does not truncate.** The previous `images.slice(-maxImages)` behaviour is gone.
- reserves `3400` tokens per supplied photo *before* conversation history is trimmed, so images can never be crowded out by history;
- attaches every photo as a provider-native image part in attachment order;
- prepends a compact manifest inside an untrusted boundary:

```
<untrusted-image-manifest>
The user attached 4 photos to this message. They are supplied below in this exact order:
Image 1: photo-a.jpg — 3024 × 4032
Image 2: photo-b.jpg — 4032 × 3024
…
Every listed photo is included in this request. …
</untrusted-image-manifest>
```

If the complete set genuinely cannot fit, `ImageCapacityError` ends the turn with a recoverable error instead of sending a subset. `VISUAL_ACCURACY_INSTRUCTIONS` requires inspecting every photo, keeping the order, referencing photos by number, comparing explicitly, separating evidence from inference and naming unreadable regions.

## Provider compatibility

| Provider | Verified image support | Notes |
| --- | --- | --- |
| OpenAI | `gpt-4.1-mini`, `gpt-4.1` | `image_url` content parts |
| Anthropic | `claude-sonnet-4-6`, `claude-opus-4-6`, `claude-haiku-4-5` | base64 `image` blocks |
| Gemini | `gemini-3.8-flash`, `gemini-3.8-flash-lite`, `gemini-3.5-flash-lite` | `inlineData` parts |
| OpenRouter | `openai/gpt-4.1-mini`, `anthropic/claude-sonnet-4.6`, `google/gemini-3.5-flash-lite` | passthrough |
| Groq | *none* | documented chat models are text-only; never receives pixels |
| NVIDIA NIM | *none* | Kavora's catalogue entries are text-only |

`supportsDocumentedVision(provider, model)` in `src/lib/ai/provider-client.ts` is the single matrix. `resolveProviderChain()` filters server-key lanes to verified vision models on photo turns, and a BYOK model that cannot be verified fails closed. `streamProvider()` throws `VisionUnsupportedError` if images ever reach a text-only pair. A photo turn never falls back to the local synthesizer, which cannot see images.

## AttachmentTray UX

The composer is unchanged visually. The tray now shows `N / 10 photos` and `N / 12 files`, per-item upload progress, ready/uploading/failed states, individual remove and retry, multi-select, drag & drop and clipboard paste. Preview thumbnails are local `URL.createObjectURL(file)` blobs, revoked on removal, reset and unmount. Sending is disabled while a required attachment is uploading or failed.

## Persistence and retry

`src/hooks/use-workspace.ts` sends `imageAttachmentIds` and persists display metadata only (`AttachmentMetadata` + `storageBacked`). Image bytes, Base64 strings, blob URLs and signed tokens never reach durable storage. Retry/edit reuses the in-memory ids inside the 24 h window; the server rejects an expired id with a recoverable 409/410 so the user is asked to attach the photo again. PDF retry behaviour is unchanged.

## Storage security and cleanup

- Bucket `kavora-ephemeral-attachments`: private, 10 MiB object cap, raster MIME allowlist, **no** public read/write and no anonymous policies.
- Table `public.kavora_ephemeral_attachments`: RLS enabled, `anon`/`authenticated` revoked, `service_role` only, indexes on `(owner_id, created_at)`, `expires_at` and `(owner_id, status)`.
- `GET /api/attachments/cleanup` requires `Authorization: Bearer $CRON_SECRET` and deletes in bounded batches (100 rows, up to 5 batches per run): objects first, then metadata, so a Storage failure never orphans a file.
- Expired rows are selected by the `kavora_expired_attachments(batch_size)` RPC (`security definer`, `service_role` only, `batch_size` 1–500), so the sweep is one bounded server-side round trip and cannot be paginated into a table scan by a caller.
- `vercel.json` schedules the sweep **once a day** (`0 4 * * *`), because Vercel's Hobby plan rejects any cron that runs more than once per day and fails the whole deployment when one is declared. On a Pro plan, tighten it to hourly (`0 * * * *`) for faster reclamation — the route and its batching logic already support that.
- The bucket is provisioned by the migration only where `storage.buckets` exists (a real Supabase database). Elsewhere the migration records that by creating `kavora_ephemeral_attachment_bucket_ready()`, and `/api/attachments/sign` answers `503 STORAGE_UNAVAILABLE` until that function reports `true`, so a missing bucket can never turn into a permissive one.

## Required environment

| Variable | Purpose |
| --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` (or `SUPABASE_URL`) | Storage + PostgREST base URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-only Storage/PostgREST credential |
| `CRON_SECRET` | Bearer secret for `/api/attachments/cleanup` |

`connect-src` in `src/proxy.ts` already allows `https://*.supabase.co`, so direct browser uploads need no CSP change. Apply `supabase/migrations/20261214090000_ephemeral_image_attachments.sql` before enabling the feature in an environment. The migration is safe on databases without Supabase Storage (it skips bucket provisioning and leaves the readiness check `false`), so CI's plain-Postgres migration replay covers it too.

## Verification

- `tests/multimodal-ten-photo-pipeline.test.ts` — limits, 10-photo hydration/order, manifest, no truncation, vision-model rejection, concurrency 3, cancellation/retry, text-chat and PDF regressions, metadata-only persistence.
- `tests/attachment-direct-upload-routes.test.ts` — path-bound signed URLs, client-supplied paths ignored, 11th photo rejected, MIME rejection, cross-owner and expiry rejection, size/format verification, bucket-readiness fail-closed, cron-secret cleanup.
- Existing suites: `multimodal-attachments`, `multimodal-extraction`, `attachment-size-limits`, `attachment-client-size-limits`, `chat-attachments-pipeline`, `pdf-gemini-routing`.
