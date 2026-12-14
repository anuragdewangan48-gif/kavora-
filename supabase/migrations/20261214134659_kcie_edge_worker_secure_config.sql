begin;
create or replace function public.kavora_kcie_get_worker_config()
returns jsonb language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'enabled', coalesce((select decrypted_secret = 'on' from vault.decrypted_secrets where name = 'kavora_kcie_enabled' limit 1), false),
    'worker_secret', (select decrypted_secret from vault.decrypted_secrets where name = 'kavora_kcie_worker_secret' limit 1),
    'app_base_url', (select decrypted_secret from vault.decrypted_secrets where name = 'kavora_kcie_app_base_url' limit 1)
  );
$$;
revoke all on function public.kavora_kcie_get_worker_config() from public, anon, authenticated;
grant execute on function public.kavora_kcie_get_worker_config() to service_role;
commit;
