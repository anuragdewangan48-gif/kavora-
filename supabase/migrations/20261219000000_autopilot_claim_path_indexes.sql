-- Claim-path index hardening for the autopilot queue.
--
-- Evidence from the live project (mtirawwtzslmrvpfxuro, PostgreSQL 17.12,
-- audited 2026-12-19 against pg_index/pg_constraint, pg_stat_statements and
-- EXPLAIN (ANALYZE); every number below was measured, not assumed):
--
-- 1. kavora_autopilot_workers.current_job_id is the only foreign key in the
--    public schema with no supporting index (has_index = false while all six
--    other public FKs had one). The FK is ON DELETE SET NULL against
--    kavora_autopilot_jobs, so every job delete must sequentially scan all
--    7,188 worker rows to find referencing rows. The manual retention script
--    supabase/operations/purge_stale_autopilot_jobs.sql exercises exactly this
--    path.
--
-- 2. The dead-lease sweep inside kavora_autopilot_claim_job
--
--      update public.kavora_autopilot_job_attempts as a
--         set status = 'dead', ...
--       from public.kavora_autopilot_jobs as j
--       where a.job_id = j.job_id
--         and a.attempt_number = j.attempt_count
--         and a.status = 'running'
--         and j.status = 'dead';
--
--    executed as a Seq Scan over the whole attempts table on every claim call:
--    EXPLAIN (ANALYZE) reported "Seq Scan on kavora_autopilot_job_attempts ...
--    Rows Removed by Filter: 4607" at 0.99 ms per call, while
--    pg_stat_statements records 7,182 kavora_autopilot_claim_job calls
--    (182.7 s total — the most expensive statement in the database).
--    kavora_autopilot_job_attempts has no delete path anywhere in the codebase
--    (n_tup_del = 0; 4,611 rows, ~922 new rows/day since 2026-12-14), so that
--    full scan grows without bound. The partial index below keeps the sweep
--    proportional to in-flight attempts (0-2 rows today) no matter how much
--    history accumulates.
--
-- Both statements are idempotent and lock only these two small tables for the
-- duration of the index build (7,188 and 4,611 rows at audit time).

create index if not exists kavora_autopilot_workers_current_job_id_idx
  on public.kavora_autopilot_workers (current_job_id);

create index if not exists kavora_autopilot_job_attempts_running_idx
  on public.kavora_autopilot_job_attempts (job_id, attempt_number)
  where status = 'running';
