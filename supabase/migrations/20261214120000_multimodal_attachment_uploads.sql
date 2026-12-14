-- Multimodal attachment uploads (30 MB per file).
--
-- Widens the existing private bucket and owner-scoped metadata table from the
-- photo-only 10 MiB/raster regime to the full application matrix: documents,
-- images, audio and video up to 30 MB each. Adds the processing lifecycle
-- (pending → ready | partial | failed) plus its cached, bounded result, a
-- per-owner idempotency key so a retried sign never registers a duplicate
-- upload, and an indexed per-owner usage RPC for the storage quota check.
--
-- Everything stays service_role-only: RLS was already enabled with no grants
-- for anon/authenticated, and nothing here adds one. The bucket keeps its
-- private flag; only its size cap and MIME allowlist change, and only where
-- Supabase Storage actually exists (the CI replay fixture has none).

begin;

-- ---------------------------------------------------------------------------
-- 1. Widen the private bucket (Storage exists only on a real Supabase DB).
-- ---------------------------------------------------------------------------
do $$
begin
  if to_regclass('storage.buckets') is null then
    raise notice 'storage.buckets is absent (non-Supabase database); skipping bucket provisioning';
    return;
  end if;

  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values (
    'kavora-ephemeral-attachments',
    'kavora-ephemeral-attachments',
    false,
    30000000, -- MAX_ATTACHMENT_BYTES: 30 MB per file
    array[
      -- images
      'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic',
      'image/heif', 'image/avif', 'image/bmp', 'image/tiff',
      -- documents
      'application/pdf', 'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/rtf', 'application/vnd.oasis.opendocument.text',
      'application/vnd.oasis.opendocument.spreadsheet',
      'application/vnd.oasis.opendocument.presentation',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'text/csv', 'text/tab-separated-values', 'application/epub+zip',
      'application/zip', 'text/plain', 'text/markdown', 'application/json',
      'application/x-ndjson', 'application/xml', 'text/html',
      -- audio
      'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/mp4',
      'audio/x-m4a', 'audio/aac', 'audio/ogg', 'audio/opus', 'audio/flac',
      'audio/webm', 'audio/x-flac',
      -- video
      'video/mp4', 'video/quicktime', 'video/webm', 'video/x-matroska'
    ]
  )
  on conflict (id) do update
    set public = false,
        file_size_limit = excluded.file_size_limit,
        allowed_mime_types = excluded.allowed_mime_types;

  -- No policy grants: reads and deletes happen through service_role only.
  if to_regclass('storage.objects') is not null then
    execute 'drop policy if exists "kavora ephemeral attachments public read" on storage.objects';
    execute 'drop policy if exists "kavora ephemeral attachments anon insert" on storage.objects';
    execute 'drop policy if exists "kavora ephemeral attachments authenticated insert" on storage.objects';
    execute 'drop policy if exists "kavora ephemeral attachments anon select" on storage.objects';
    execute 'drop policy if exists "kavora ephemeral attachments authenticated select" on storage.objects';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 2. Widen the column checks to the 30 MB / full-MIME regime.
--    Drop-then-add keeps the migration idempotent on replay.
-- ---------------------------------------------------------------------------
alter table public.kavora_ephemeral_attachments
  drop constraint if exists kavora_ephemeral_attachments_size_bytes_check;
alter table public.kavora_ephemeral_attachments
  add constraint kavora_ephemeral_attachments_size_bytes_check
  check (size_bytes > 0 and size_bytes <= 30000000);

alter table public.kavora_ephemeral_attachments
  drop constraint if exists kavora_ephemeral_attachments_mime_type_check;
alter table public.kavora_ephemeral_attachments
  add constraint kavora_ephemeral_attachments_mime_type_check
  check (mime_type in (
    'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic',
    'image/heif', 'image/avif', 'image/bmp', 'image/tiff',
    'application/pdf', 'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/rtf', 'application/vnd.oasis.opendocument.text',
    'application/vnd.oasis.opendocument.spreadsheet',
    'application/vnd.oasis.opendocument.presentation',
    'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'text/csv', 'text/tab-separated-values', 'application/epub+zip',
    'application/zip', 'text/plain', 'text/markdown', 'application/json',
    'application/x-ndjson', 'application/xml', 'text/html',
    'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/mp4',
    'audio/x-m4a', 'audio/aac', 'audio/ogg', 'audio/opus', 'audio/flac',
    'audio/webm', 'audio/x-flac',
    'video/mp4', 'video/quicktime', 'video/webm', 'video/x-matroska'
  ));

-- ---------------------------------------------------------------------------
-- 3. Processing lifecycle, cached result, and idempotency key.
-- ---------------------------------------------------------------------------
alter table public.kavora_ephemeral_attachments
  add column if not exists media_kind text not null default 'document';
alter table public.kavora_ephemeral_attachments
  drop constraint if exists kavora_ephemeral_attachments_media_kind_check;
alter table public.kavora_ephemeral_attachments
  add constraint kavora_ephemeral_attachments_media_kind_check
  check (media_kind in ('image', 'pdf', 'document', 'spreadsheet', 'presentation',
                        'archive', 'text', 'audio', 'video'));

alter table public.kavora_ephemeral_attachments
  add column if not exists processing_status text not null default 'pending';
alter table public.kavora_ephemeral_attachments
  drop constraint if exists kavora_ephemeral_attachments_processing_status_check;
alter table public.kavora_ephemeral_attachments
  add constraint kavora_ephemeral_attachments_processing_status_check
  check (processing_status in ('pending', 'ready', 'partial', 'failed'));

alter table public.kavora_ephemeral_attachments
  add column if not exists processing_error text;
alter table public.kavora_ephemeral_attachments
  drop constraint if exists kavora_ephemeral_attachments_processing_error_check;
alter table public.kavora_ephemeral_attachments
  add constraint kavora_ephemeral_attachments_processing_error_check
  check (processing_error is null or length(processing_error) <= 600);

-- Bounded caches: ~210k characters of extracted text (the app caps each file
-- at 200k) and 16 KB of structured metadata (provenance, counts, media facts).
alter table public.kavora_ephemeral_attachments
  add column if not exists processed_content text;
alter table public.kavora_ephemeral_attachments
  drop constraint if exists kavora_ephemeral_attachments_processed_content_check;
alter table public.kavora_ephemeral_attachments
  add constraint kavora_ephemeral_attachments_processed_content_check
  check (processed_content is null or char_length(processed_content) <= 210000);

alter table public.kavora_ephemeral_attachments
  add column if not exists processed_meta jsonb;
alter table public.kavora_ephemeral_attachments
  drop constraint if exists kavora_ephemeral_attachments_processed_meta_check;
alter table public.kavora_ephemeral_attachments
  add constraint kavora_ephemeral_attachments_processed_meta_check
  check (processed_meta is null or octet_length(processed_meta::text) <= 16384);

-- Client idempotency key: a retried sign with the same key re-uses its row.
alter table public.kavora_ephemeral_attachments
  add column if not exists client_key text;
alter table public.kavora_ephemeral_attachments
  drop constraint if exists kavora_ephemeral_attachments_client_key_check;
alter table public.kavora_ephemeral_attachments
  add constraint kavora_ephemeral_attachments_client_key_check
  check (client_key is null or (length(client_key) between 1 and 100));

-- Backfill: rows written before this migration all carry the 'document'
-- default, but the pre-multimodal pipeline only ever stored images. Derive
-- the kind from the stored MIME so an old photo is never routed through the
-- document extractor. Idempotent: genuine documents re-derive to 'document',
-- and rows that already carry an explicit kind are left alone.
update public.kavora_ephemeral_attachments
set media_kind = case
  when mime_type like 'image/%' then 'image'
  when mime_type = 'application/pdf' then 'pdf'
  else 'document'
end
where media_kind = 'document';

-- ---------------------------------------------------------------------------
-- 4. Indexes: idempotency lookup and per-kind owner scans.
-- ---------------------------------------------------------------------------
create unique index if not exists kavora_ephemeral_attachments_owner_client_key_idx
  on public.kavora_ephemeral_attachments (owner_id, client_key)
  where client_key is not null;

create index if not exists kavora_ephemeral_attachments_owner_media_idx
  on public.kavora_ephemeral_attachments (owner_id, media_kind);

-- ---------------------------------------------------------------------------
-- 5. Per-owner storage usage for the quota check. Indexed scan, exact for
--    not-yet-expired rows, service_role-only like every other RPC here.
-- ---------------------------------------------------------------------------
create or replace function public.kavora_owner_attachment_bytes(p_owner text)
returns bigint
language sql
stable
security definer
set search_path = pg_catalog
as $$
  select coalesce(
    sum(a.size_bytes) filter (where a.expires_at > now()),
    0
  )::bigint
  from public.kavora_ephemeral_attachments a
  where a.owner_id = p_owner;
$$;

comment on function public.kavora_owner_attachment_bytes(text) is
  'Combined bytes of one owner''s not-yet-expired attachment uploads (storage quota numerator).';

revoke all on function public.kavora_owner_attachment_bytes(text) from anon, authenticated;
grant execute on function public.kavora_owner_attachment_bytes(text) to service_role;

comment on table public.kavora_ephemeral_attachments is
  'Service-role-only metadata for files uploaded directly to the private kavora-ephemeral-attachments bucket (documents, images, audio and video up to 30 MB). Rows are owner-scoped, expire after 24 hours, and are deleted with their Storage object by the protected cleanup route.';
comment on column public.kavora_ephemeral_attachments.processing_status is
  'pending = not processed yet, ready = bounded pass produced usable content, partial = metadata/limited content only, failed = processing error (see processing_error).';
comment on column public.kavora_ephemeral_attachments.processed_content is
  'Cached extracted text / media description from the bounded processing pass; never returned to the browser.';
comment on column public.kavora_ephemeral_attachments.client_key is
  'Optional client-generated idempotency key; unique per owner, so a retried sign re-uses one row and one object path.';

commit;
