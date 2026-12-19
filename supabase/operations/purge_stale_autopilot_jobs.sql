-- MANUAL / DESTRUCTIVE. Never run automatically with migrations or deployment.
--
-- Evidence (live project mtirawwtzslmrvpfxuro, audited 2026-12-19): nothing in
-- the application code or pg_cron deletes kavora_autopilot_jobs /
-- kavora_autopilot_job_attempts — n_tup_del = 0 on both, with 4,610 jobs (all
-- status = 'succeeded') and 4,611 attempts accumulated since 2026-12-14
-- (~922/day). At that rate both tables grow ~340k rows/year, and the
-- dead-lease sweep inside kavora_autopilot_claim_job keeps scanning them.
-- (kavora_autopilot_workers already has daily 7-day retention via pg_cron
-- job 3; jobs and attempts have no equivalent.)
--
-- Export and review anything the retention policy in
-- docs/PRODUCTION_RUNBOOK.md requires before deleting. In a reviewed operator
-- session explicitly SET kavora.confirm_autopilot_job_purge to 'on' before
-- executing this file. Requiring confirmation is not a backup.
--
-- Deletes only terminal, succeeded work older than the retention window:
--   1. matching kavora_autopilot_job_attempts rows first (the FK to jobs is
--      ON DELETE NO ACTION, so jobs cannot go first), then
--   2. the matching kavora_autopilot_jobs rows.
-- queued/running/dead jobs and anything newer than the window are untouched.
-- Job deletes also take the ON DELETE SET NULL path on
-- kavora_autopilot_workers.current_job_id, which is indexed by
-- 20261219000000_autopilot_claim_path_indexes.sql.
begin;
set local lock_timeout = '2s';
set local statement_timeout = '30s';
do $$ begin
  if current_setting('kavora.confirm_autopilot_job_purge', true) is distinct from 'on' then
    raise exception 'Autopilot job purge requires explicit operator confirmation';
  end if;
end $$;
-- Preview the victims first by running only this statement:
--   select min(completed_at) as oldest, count(*) as rows
--   from public.kavora_autopilot_jobs
--   where status = 'succeeded'
--     and completed_at < now() - interval '30 days';
delete from public.kavora_autopilot_job_attempts
where job_id in (
  select job_id
    from public.kavora_autopilot_jobs
   where status = 'succeeded'
     and completed_at < now() - interval '30 days'
);
delete from public.kavora_autopilot_jobs
where status = 'succeeded'
  and completed_at < now() - interval '30 days';
commit;
