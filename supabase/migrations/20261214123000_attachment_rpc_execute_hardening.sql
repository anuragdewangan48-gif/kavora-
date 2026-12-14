-- Attachment RPC execute hardening: service_role only.
--
-- The attachment migrations revoked `anon`/`authenticated` from these three
-- functions but left PostgreSQL's implicit `PUBLIC` EXECUTE grant in place,
-- so any database role (including PostgREST's `anon` via PUBLIC) could still
-- invoke them: `kavora_ephemeral_attachment_bucket_ready()` probes bucket
-- provisioning, `kavora_expired_attachments(integer)` drives the owner-less
-- expiry sweep, and `kavora_owner_attachment_bytes(text)` discloses another
-- owner's live storage usage. Every call site in the app reaches these RPCs
-- through PostgREST with the service-role key, so execution is revoked from
-- PUBLIC (and re-stated for anon/authenticated) and granted to service_role
-- only. Matches the manual fix already applied to the live database; kept
-- idempotent so a replayed migration tree converges to the same state.

begin;

revoke all on function public.kavora_ephemeral_attachment_bucket_ready()
  from public, anon, authenticated;
revoke all on function public.kavora_expired_attachments(integer)
  from public, anon, authenticated;
revoke all on function public.kavora_owner_attachment_bytes(text)
  from public, anon, authenticated;

grant execute on function public.kavora_ephemeral_attachment_bucket_ready()
  to service_role;
grant execute on function public.kavora_expired_attachments(integer)
  to service_role;
grant execute on function public.kavora_owner_attachment_bytes(text)
  to service_role;

comment on function public.kavora_ephemeral_attachment_bucket_ready() is
  'Service-role-only probe that the private ephemeral-attachments bucket exists (sign route).';
comment on function public.kavora_expired_attachments(integer) is
  'Service-role-only sweep listing expired attachment rows, oldest first, bounded by batch_size (cleanup cron).';
comment on function public.kavora_owner_attachment_bytes(text) is
  'Service-role-only combined bytes of one owner''s not-yet-expired attachment uploads (storage quota numerator).';

commit;
