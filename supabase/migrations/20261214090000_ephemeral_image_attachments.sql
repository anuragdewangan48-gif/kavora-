-- Ephemeral photo attachments: a private Storage bucket plus owner-scoped
-- metadata. Photos are uploaded directly from the browser with a short-lived
-- signed upload URL, hydrated server-side, and deleted after 24 hours by the
-- protected cleanup route. Nothing here is publicly readable.
--
-- Upload authorization is issued by /api/attachments/sign through the Storage
-- API with the service_role key, so no anonymous or authenticated storage
-- policy is required (or granted) for the bucket.

begin;

-- ---------------------------------------------------------------------------
-- Private bucket
--
-- Storage's own schema is a managed platform primitive: it exists on Supabase
-- but not in the minimal Postgres fixtures the migration replay suite builds.
-- The bucket is therefore provisioned only where `storage.buckets` exists, so
-- ordinary migration replay still passes and a real Supabase project gets the
-- private 10 MiB / raster-only bucket in the same step. `is_storage_bucket_ready()`
-- records which case applied, and /api/attachments/sign refuses to issue upload
-- URLs until the bucket is present, so a skipped provision can never silently
-- become a permissive one.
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
    10485760, -- 10 MiB, matches MAX_IMAGE_ATTACHMENT_BYTES
    array[
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/gif',
      'image/heic',
      'image/heif',
      'image/avif',
      'image/bmp',
      'image/tiff'
    ]
  )
  on conflict (id) do update
    set public = false,
        file_size_limit = excluded.file_size_limit,
        allowed_mime_types = excluded.allowed_mime_types;

  -- No policy grants = no anonymous or authenticated access. Reads and deletes
  -- happen through the service_role only.
  if to_regclass('storage.objects') is not null then
    execute 'drop policy if exists "kavora ephemeral attachments public read" on storage.objects';
    execute 'drop policy if exists "kavora ephemeral attachments anon insert" on storage.objects';
    execute 'drop policy if exists "kavora ephemeral attachments authenticated insert" on storage.objects';
    execute 'drop policy if exists "kavora ephemeral attachments anon select" on storage.objects';
    execute 'drop policy if exists "kavora ephemeral attachments authenticated select" on storage.objects';
  end if;
end $$;

-- The bucket check is a pure catalog read, so it is safe on every database and
-- lets the app distinguish "Storage is provisioned" from "the migration ran in
-- a database that has no Storage at all".
create or replace function public.kavora_ephemeral_attachment_bucket_ready()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog
as $$
  select exists (
    select 1
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'storage' and c.relname = 'buckets'
  );
$$;

comment on function public.kavora_ephemeral_attachment_bucket_ready() is
  'True when the storage.buckets table exists, i.e. this database has Supabase Storage and the ephemeral bucket could be provisioned.';

revoke all on function public.kavora_ephemeral_attachment_bucket_ready() from anon, authenticated;
grant execute on function public.kavora_ephemeral_attachment_bucket_ready() to service_role;

-- ---------------------------------------------------------------------------
-- Metadata (service_role only)
-- ---------------------------------------------------------------------------
create table if not exists public.kavora_ephemeral_attachments (
  id uuid primary key,
  -- Kavora's signed guest owner identity is an opaque string, not a Supabase
  -- auth.users id, so it is stored as text and compared exactly.
  owner_id text not null check (owner_id <> ''),
  object_path text not null unique check (object_path like 'owners/%'),
  original_name text not null check (original_name <> ''),
  mime_type text not null check (
    mime_type in (
      'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic',
      'image/heif', 'image/avif', 'image/bmp', 'image/tiff'
    )
  ),
  size_bytes bigint not null check (size_bytes > 0 and size_bytes <= 10485760),
  status text not null default 'pending' check (status in ('pending', 'uploaded', 'used')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

comment on table public.kavora_ephemeral_attachments is
  'Service-role-only metadata for photos uploaded directly to the private kavora-ephemeral-attachments bucket. Rows are owner-scoped, expire after 24 hours, and are deleted with their Storage object by the protected cleanup route.';
comment on column public.kavora_ephemeral_attachments.object_path is
  'Server-generated Storage key of the form owners/<owner_id>/<uuid>.<ext>. Never accepted from a client.';
comment on column public.kavora_ephemeral_attachments.status is
  'pending = signed URL issued, uploaded = object verified by /api/attachments/complete, used = hydrated into a chat turn.';

create index if not exists kavora_ephemeral_attachments_owner_created_idx
  on public.kavora_ephemeral_attachments (owner_id, created_at desc);
create index if not exists kavora_ephemeral_attachments_expires_idx
  on public.kavora_ephemeral_attachments (expires_at);
create index if not exists kavora_ephemeral_attachments_owner_status_idx
  on public.kavora_ephemeral_attachments (owner_id, status);

alter table public.kavora_ephemeral_attachments enable row level security;

revoke all on table public.kavora_ephemeral_attachments from anon, authenticated;
grant all on table public.kavora_ephemeral_attachments to service_role;

-- Cleanup is two-phase so a Storage failure never orphans an object: select a
-- bounded batch of expired rows, delete their Storage objects, then delete the
-- metadata rows. The function is service_role-only and never exposed publicly.
create or replace function public.kavora_expired_attachments(batch_size integer default 100)
returns table (id uuid, object_path text)
language plpgsql
security definer
set search_path = public
as $$
begin
  if batch_size is null or batch_size < 1 or batch_size > 500 then
    raise exception 'batch_size must be between 1 and 500';
  end if;
  return query
    select a.id, a.object_path
    from public.kavora_ephemeral_attachments a
    where a.expires_at < now()
    order by a.expires_at asc
    limit batch_size;
end;
$$;

revoke all on function public.kavora_expired_attachments(integer) from anon, authenticated;
grant execute on function public.kavora_expired_attachments(integer) to service_role;

commit;
