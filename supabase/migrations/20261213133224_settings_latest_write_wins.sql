-- Keep mutation ordering per preference field. This lets an older delayed
-- request update an untouched setting while preventing it from replacing a
-- newer value for the same setting. No grants or RLS policies are changed.

begin;

alter table public.user_settings
  add column if not exists field_versions jsonb not null default '{}'::jsonb;

comment on column public.user_settings.field_versions is
  'Per-setting mutation ordering metadata used to prevent stale cross-device writes; row access remains protected by the existing authenticated-owner RLS policies.';

commit;
