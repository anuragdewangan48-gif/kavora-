-- KCIE — Kavora Continuous Intelligence Engine (additive Stage 2 migration).
--
-- Extends the Autopilot worker queue (20261203120000_autopilot_worker_queue.sql)
-- with owner-scoped consent preferences, background answer evaluations, and
-- reviewed improvement candidates. Never alters normal chat streaming or
-- modifies historical migrations.

begin;

-- ---------------------------------------------------------------------------
-- 0. Require the base Autopilot queue migration to be present.
-- ---------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.kavora_autopilot_jobs') is null
     or to_regclass('public.kavora_autopilot_schedules') is null
     or to_regclass('public.kavora_autopilot_workers') is null then
    raise exception 'kavora_autopilot base queue tables are required before applying KCIE migration';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 1. Preferences table (default off, keyed by Kavora signed owner_id).
-- ---------------------------------------------------------------------------
create table if not exists public.kavora_kcie_preferences (
  owner_id text primary key check (char_length(btrim(owner_id)) between 1 and 200),
  enabled boolean not null default false,
  consent_version text check (
    consent_version is null
    or (char_length(consent_version) between 1 and 32 and consent_version ~ '^[A-Za-z0-9._-]+$')
  ),
  consented_at timestamptz,
  updated_at timestamptz not null default now()
);

comment on table public.kavora_kcie_preferences is
  'Owner-scoped consent state for KCIE background answer evaluation. Keyed by signed kavora_owner identity (never assumed to equal Supabase Auth user_id). Default disabled.';

-- ---------------------------------------------------------------------------
-- 2. Evaluations table (minimal metadata & public evidence refs only; no raw Q/A).
-- Note: kavora_replace_thread_records deletes and re-inserts all kavora_messages
-- for an owner on every workspace save, so assistant_message_id and user_message_id
-- intentionally omit ON DELETE CASCADE foreign keys (which would wipe completed
-- evaluations whenever any thread is saved). Instead, kavora_kcie_get_evaluation_input
-- verifies live message existence, kavora_replace_thread_records prunes orphaned
-- evaluations when threads/messages are actually removed, and kavora_delete_owner_data
-- deletes all owner evaluations and candidates atomically.
-- ---------------------------------------------------------------------------
create table if not exists public.kavora_kcie_evaluations (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null check (char_length(btrim(owner_id)) between 1 and 200),
  thread_id text not null check (char_length(btrim(thread_id)) between 1 and 200),
  assistant_message_id text not null
    check (char_length(btrim(assistant_message_id)) between 1 and 200),
  user_message_id text not null
    check (char_length(btrim(user_message_id)) between 1 and 200),
  status text not null default 'queued'
    check (status in ('queued', 'running', 'completed', 'skipped', 'failed')),
  evaluation_version text not null default 'v1'
    check (char_length(evaluation_version) between 1 and 32 and evaluation_version ~ '^[A-Za-z0-9._-]+$'),
  verdict text check (
    verdict is null
    or verdict in (
      'supported',
      'weakly_supported',
      'potentially_unsupported',
      'contradicted',
      'insufficient_evidence',
      'not_applicable'
    )
  ),
  risk_classification text check (
    risk_classification is null
    or risk_classification in ('low', 'elevated', 'high')
  ),
  grounding_score double precision check (
    grounding_score is null or (grounding_score >= 0 and grounding_score <= 1)
  ),
  issue_codes text[] not null default '{}'::text[] check (
    cardinality(issue_codes) <= 16
    and octet_length(array_to_string(issue_codes, ',')) <= 1024
  ),
  evidence_refs jsonb not null default '[]'::jsonb check (
    jsonb_typeof(evidence_refs) = 'array'
    and jsonb_array_length(evidence_refs) <= 8
    and octet_length(evidence_refs::text) <= 8192
  ),
  question_hash text not null check (question_hash ~ '^[0-9a-f]{64}$'),
  answer_hash text not null check (answer_hash ~ '^[0-9a-f]{64}$'),
  last_error_code text check (last_error_code is null or last_error_code ~ '^[a-z0-9._-]{1,64}$'),
  evaluated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint kavora_kcie_evaluations_distinct_messages_chk
    check (assistant_message_id <> user_message_id),
  constraint kavora_kcie_evaluations_owner_assistant_uk
    unique (owner_id, assistant_message_id)
);

comment on table public.kavora_kcie_evaluations is
  'Minimal metadata and bounded public evidence references from asynchronous KCIE evaluations. Never stores raw user questions or answers.';

-- ---------------------------------------------------------------------------
-- 3. Improvement candidates table (never auto-approved; owner-scoped when derived).
-- ---------------------------------------------------------------------------
create table if not exists public.kavora_kcie_candidates (
  id uuid primary key default gen_random_uuid(),
  owner_id text check (owner_id is null or char_length(btrim(owner_id)) between 1 and 200),
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  category text not null check (category in ('knowledge', 'prompt', 'routing', 'retrieval')),
  issue_code text not null check (issue_code ~ '^[a-z0-9._-]{1,64}$'),
  summary text not null check (char_length(btrim(summary)) between 1 and 280),
  evidence_refs jsonb not null default '[]'::jsonb check (
    jsonb_typeof(evidence_refs) = 'array'
    and jsonb_array_length(evidence_refs) <= 8
    and octet_length(evidence_refs::text) <= 8192
  ),
  source_quality double precision not null default 0 check (source_quality >= 0 and source_quality <= 1),
  confidence double precision not null default 0 check (confidence >= 0 and confidence <= 1),
  occurrence_count integer not null default 1 check (occurrence_count >= 1),
  review_status text not null default 'proposed'
    check (review_status in ('proposed', 'approved', 'rejected', 'expired')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  reviewed_at timestamptz,
  expires_at timestamptz not null default (now() + interval '90 days'),
  constraint kavora_kcie_candidates_reviewed_chk check (
    (review_status = 'proposed' and reviewed_at is null)
    or (review_status <> 'proposed')
  )
);

comment on table public.kavora_kcie_candidates is
  'Reviewed continuous-improvement candidates across knowledge, prompt, routing, and retrieval. Never automatically approved or applied to live production chat.';

-- ---------------------------------------------------------------------------
-- 4. Indexes (bounded scans & partial indexes).
-- ---------------------------------------------------------------------------
create index if not exists kavora_kcie_preferences_enabled_idx
  on public.kavora_kcie_preferences (owner_id)
  where enabled = true;

create index if not exists kavora_messages_kcie_scan_idx
  on public.kavora_messages (owner_id, created_at desc, id)
  where owner_id is not null
    and (payload ->> 'role') = 'assistant'
    and coalesce(payload ->> 'status', 'complete') = 'complete';

create index if not exists kavora_kcie_evaluations_assistant_msg_idx
  on public.kavora_kcie_evaluations (assistant_message_id);

create index if not exists kavora_kcie_evaluations_user_msg_idx
  on public.kavora_kcie_evaluations (user_message_id);

create index if not exists kavora_kcie_evaluations_status_created_idx
  on public.kavora_kcie_evaluations (status, created_at desc);

create unique index if not exists kavora_kcie_candidates_owner_fingerprint_uidx
  on public.kavora_kcie_candidates (coalesce(owner_id, ''), fingerprint);

create index if not exists kavora_kcie_candidates_fingerprint_idx
  on public.kavora_kcie_candidates (fingerprint);

create index if not exists kavora_kcie_candidates_review_status_idx
  on public.kavora_kcie_candidates (review_status, expires_at, created_at desc);

create index if not exists kavora_kcie_candidates_owner_idx
  on public.kavora_kcie_candidates (owner_id)
  where owner_id is not null;

-- ---------------------------------------------------------------------------
-- 5. RLS and least-privilege grants.
-- ---------------------------------------------------------------------------
alter table public.kavora_kcie_preferences enable row level security;
alter table public.kavora_kcie_preferences force row level security;
alter table public.kavora_kcie_evaluations enable row level security;
alter table public.kavora_kcie_evaluations force row level security;
alter table public.kavora_kcie_candidates enable row level security;
alter table public.kavora_kcie_candidates force row level security;

revoke all on table public.kavora_kcie_preferences from public, anon, authenticated;
revoke all on table public.kavora_kcie_evaluations from public, anon, authenticated;
revoke all on table public.kavora_kcie_candidates from public, anon, authenticated;

grant select, insert, update, delete on table public.kavora_kcie_preferences to service_role;
grant select, insert, update, delete on table public.kavora_kcie_evaluations to service_role;
grant select, insert, update, delete on table public.kavora_kcie_candidates to service_role;

drop policy if exists kcie_preferences_service_role_only on public.kavora_kcie_preferences;
create policy kcie_preferences_service_role_only
  on public.kavora_kcie_preferences
  for all
  to service_role
  using (owner_id is not null)
  with check (owner_id is not null);

drop policy if exists kcie_evaluations_service_role_only on public.kavora_kcie_evaluations;
create policy kcie_evaluations_service_role_only
  on public.kavora_kcie_evaluations
  for all
  to service_role
  using (owner_id is not null)
  with check (owner_id is not null);

drop policy if exists kcie_candidates_service_role_only on public.kavora_kcie_candidates;
create policy kcie_candidates_service_role_only
  on public.kavora_kcie_candidates
  for all
  to service_role
  using (true)
  with check (true);

-- ---------------------------------------------------------------------------
-- 6. Extend Autopilot job types and scheduled scanner.
-- ---------------------------------------------------------------------------
alter table public.kavora_autopilot_jobs
  drop constraint if exists kavora_autopilot_jobs_job_type_check;
alter table public.kavora_autopilot_jobs
  add constraint kavora_autopilot_jobs_job_type_check
  check (job_type in ('worker_heartbeat', 'kcie_scan', 'kcie_evaluate'));

alter table public.kavora_autopilot_schedules
  drop constraint if exists kavora_autopilot_schedules_job_type_check;
alter table public.kavora_autopilot_schedules
  add constraint kavora_autopilot_schedules_job_type_check
  check (job_type in ('worker_heartbeat', 'kcie_scan', 'kcie_evaluate'));

create or replace function public.kavora_autopilot_enqueue_job(
  p_job_type text,
  p_idempotency_key text,
  p_priority smallint default 0,
  p_payload jsonb default '{}'::jsonb,
  p_max_attempts smallint default 5
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job_id uuid;
begin
  if p_job_type is null
     or p_job_type not in ('worker_heartbeat', 'kcie_scan', 'kcie_evaluate')
     or p_idempotency_key is null
     or char_length(p_idempotency_key) not between 1 and 200
     or p_max_attempts not between 1 and 10
     or p_payload is null
     or jsonb_typeof(p_payload) <> 'object'
     or octet_length(p_payload::text) > 8192 then
    raise exception 'invalid autopilot job' using errcode = '22023';
  end if;

  if p_job_type = 'kcie_evaluate' then
    if (select count(*) from pg_catalog.jsonb_object_keys(p_payload)) <> 1
       or not (p_payload ? 'evaluation_id')
       or jsonb_typeof(p_payload -> 'evaluation_id') <> 'string'
       or (p_payload ->> 'evaluation_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'kcie_evaluate payload must contain only evaluation_id' using errcode = '22023';
    end if;
  elsif p_payload <> '{}'::jsonb then
    raise exception 'autopilot job payload must be empty for this job type' using errcode = '22023';
  end if;

  insert into public.kavora_autopilot_jobs (
    job_type, idempotency_key, priority, payload, max_attempts
  )
  values (
    p_job_type, p_idempotency_key, p_priority, p_payload, p_max_attempts
  )
  on conflict (idempotency_key) do nothing
  returning job_id into v_job_id;

  if v_job_id is null then
    select j.job_id
      into v_job_id
      from public.kavora_autopilot_jobs as j
     where j.idempotency_key = p_idempotency_key;
  end if;

  return v_job_id;
end;
$$;

revoke all on function public.kavora_autopilot_enqueue_job(text, text, smallint, jsonb, smallint)
  from public, anon, authenticated;
grant execute on function public.kavora_autopilot_enqueue_job(text, text, smallint, jsonb, smallint)
  to service_role;

insert into public.kavora_autopilot_schedules (
  schedule_id, job_type, interval_seconds, next_run_at, enabled, priority, payload, max_attempts
)
values (
  'kcie-scan', 'kcie_scan', 60, now(), true, -5, '{}'::jsonb, 3
)
on conflict (schedule_id) do update
  set job_type = excluded.job_type,
      interval_seconds = excluded.interval_seconds,
      payload = excluded.payload,
      max_attempts = excluded.max_attempts,
      updated_at = now();

-- ---------------------------------------------------------------------------
-- 7. Service-role-only KCIE RPCs (search_path = '', validated inputs, bounded sizes).
-- ---------------------------------------------------------------------------

-- 7a. Read owner preference (defaults to disabled without creating a row).
create or replace function public.kavora_kcie_get_preference(
  p_owner_id text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.kavora_kcie_preferences%rowtype;
begin
  if p_owner_id is null or char_length(btrim(p_owner_id)) not between 1 and 200 then
    raise exception 'invalid owner_id' using errcode = '22023';
  end if;

  select p.*
    into v_row
    from public.kavora_kcie_preferences as p
   where p.owner_id = p_owner_id;

  if not found then
    return jsonb_build_object(
      'enabled', false,
      'consentVersion', null,
      'consentedAt', null,
      'updatedAt', null
    );
  end if;

  return jsonb_build_object(
    'enabled', v_row.enabled,
    'consentVersion', v_row.consent_version,
    'consentedAt', v_row.consented_at,
    'updatedAt', v_row.updated_at
  );
end;
$$;

-- 7b. Update owner preference; opting out marks queued evaluations skipped.
create or replace function public.kavora_kcie_set_preference(
  p_owner_id text,
  p_enabled boolean,
  p_consent_version text default 'v1'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_version text;
  v_row public.kavora_kcie_preferences%rowtype;
begin
  if p_owner_id is null or char_length(btrim(p_owner_id)) not between 1 and 200 then
    raise exception 'invalid owner_id' using errcode = '22023';
  end if;
  if p_enabled is null then
    raise exception 'enabled is required' using errcode = '22023';
  end if;

  v_version := coalesce(nullif(btrim(p_consent_version), ''), 'v1');
  if char_length(v_version) not between 1 and 32 or v_version !~ '^[A-Za-z0-9._-]+$' then
    raise exception 'invalid consent_version' using errcode = '22023';
  end if;

  insert into public.kavora_kcie_preferences (
    owner_id,
    enabled,
    consent_version,
    consented_at,
    updated_at
  )
  values (
    p_owner_id,
    p_enabled,
    case when p_enabled then v_version else null end,
    case when p_enabled then now() else null end,
    now()
  )
  on conflict (owner_id) do update
    set enabled = excluded.enabled,
        consent_version = case
          when excluded.enabled then v_version
          else public.kavora_kcie_preferences.consent_version
        end,
        consented_at = case
          when excluded.enabled then coalesce(public.kavora_kcie_preferences.consented_at, now())
          else null
        end,
        updated_at = now()
  returning * into v_row;

  if not p_enabled then
    update public.kavora_kcie_evaluations
       set status = 'skipped',
           last_error_code = 'owner_opted_out',
           updated_at = now()
     where owner_id = p_owner_id
       and status in ('queued', 'running');
  end if;

  return jsonb_build_object(
    'enabled', v_row.enabled,
    'consentVersion', v_row.consent_version,
    'consentedAt', v_row.consented_at,
    'updatedAt', v_row.updated_at
  );
end;
$$;

-- 7c. Enqueue pending completed answers atomically (strict batch limit <= 50).
create or replace function public.kavora_kcie_enqueue_pending_evaluations(
  p_batch_limit integer default 50
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_enqueued integer := 0;
  v_expired_candidates integer := 0;
  v_rec record;
  v_eval_id uuid;
begin
  if p_batch_limit is null or p_batch_limit not between 1 and 50 then
    raise exception 'batch_limit must be between 1 and 50' using errcode = '22023';
  end if;

  update public.kavora_kcie_candidates
     set review_status = 'expired',
         reviewed_at = coalesce(reviewed_at, now()),
         updated_at = now()
   where review_status = 'proposed'
     and expires_at <= now();
  get diagnostics v_expired_candidates = row_count;

  for v_rec in
    select
      a.id as assistant_message_id,
      a.owner_id,
      a.thread_id,
      u.id as user_message_id,
      extensions_or_builtin.question_hash,
      extensions_or_builtin.answer_hash
    from public.kavora_messages as a
    inner join public.kavora_kcie_preferences as pref
      on pref.owner_id = a.owner_id
     and pref.enabled = true
    inner join lateral (
      select m.id, (m.payload ->> 'content') as content
        from public.kavora_messages as m
       where m.owner_id = a.owner_id
         and m.thread_id = a.thread_id
         and m.sequence < a.sequence
         and (m.payload ->> 'role') = 'user'
         and char_length(btrim(coalesce(m.payload ->> 'content', ''))) > 0
       order by m.sequence desc
       limit 1
    ) as u on true
    cross join lateral (
      select
        pg_catalog.encode(
          pg_catalog.sha256(pg_catalog.convert_to(u.content, 'UTF8')),
          'hex'
        ) as question_hash,
        pg_catalog.encode(
          pg_catalog.sha256(pg_catalog.convert_to(coalesce(a.payload ->> 'content', ''), 'UTF8')),
          'hex'
        ) as answer_hash
    ) as extensions_or_builtin
    where a.owner_id is not null
      and (a.payload ->> 'role') = 'assistant'
      and coalesce(a.payload ->> 'status', 'complete') = 'complete'
      and char_length(btrim(coalesce(a.payload ->> 'content', ''))) > 0
      and not exists (
        select 1
          from public.kavora_kcie_evaluations as e
         where e.owner_id = a.owner_id
           and e.assistant_message_id = a.id
      )
    order by a.created_at desc, a.id asc
    limit p_batch_limit
    for update of a skip locked
  loop
    v_eval_id := null;

    insert into public.kavora_kcie_evaluations (
      owner_id,
      thread_id,
      assistant_message_id,
      user_message_id,
      status,
      question_hash,
      answer_hash
    )
    values (
      v_rec.owner_id,
      v_rec.thread_id,
      v_rec.assistant_message_id,
      v_rec.user_message_id,
      'queued',
      v_rec.question_hash,
      v_rec.answer_hash
    )
    on conflict (owner_id, assistant_message_id) do nothing
    returning id into v_eval_id;

    if v_eval_id is not null then
      perform public.kavora_autopilot_enqueue_job(
        'kcie_evaluate',
        'kcie-eval:' || v_eval_id::text,
        0::smallint,
        jsonb_build_object('evaluation_id', v_eval_id::text),
        3::smallint
      );
      v_enqueued := v_enqueued + 1;
    end if;
  end loop;

  return jsonb_build_object(
    'enqueued', v_enqueued,
    'expiredCandidates', v_expired_candidates
  );
end;
$$;

-- 7d. Fetch evaluation input after verifying job lease, worker ownership, and live consent.
create or replace function public.kavora_kcie_get_evaluation_input(
  p_evaluation_id uuid,
  p_job_id uuid,
  p_worker_id text,
  p_max_per_hour integer default 60
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job public.kavora_autopilot_jobs%rowtype;
  v_eval public.kavora_kcie_evaluations%rowtype;
  v_consent_enabled boolean := false;
  v_question text;
  v_answer text;
  v_assistant_role text;
  v_assistant_status text;
  v_user_role text;
  v_recent_count integer := 0;
begin
  if p_evaluation_id is null
     or p_job_id is null
     or p_worker_id is null
     or char_length(p_worker_id) not between 1 and 128
     or p_max_per_hour is null
     or p_max_per_hour not between 1 and 1000 then
    raise exception 'invalid evaluation input request' using errcode = '22023';
  end if;

  select j.*
    into v_job
    from public.kavora_autopilot_jobs as j
   where j.job_id = p_job_id;

  if not found
     or v_job.job_type <> 'kcie_evaluate'
     or v_job.status <> 'running'
     or v_job.locked_by is distinct from p_worker_id
     or v_job.lease_expires_at is null
     or v_job.lease_expires_at <= now()
     or (v_job.payload ->> 'evaluation_id') is distinct from p_evaluation_id::text then
    return jsonb_build_object('outcome', 'lease_invalid');
  end if;

  select e.*
    into v_eval
    from public.kavora_kcie_evaluations as e
   where e.id = p_evaluation_id
   for update;

  if not found then
    return jsonb_build_object('outcome', 'not_found');
  end if;

  if v_eval.status = 'completed' then
    return jsonb_build_object('outcome', 'already_completed');
  end if;

  select p.enabled
    into v_consent_enabled
    from public.kavora_kcie_preferences as p
   where p.owner_id = v_eval.owner_id;

  select
    (m.payload ->> 'content'),
    (m.payload ->> 'role'),
    coalesce(m.payload ->> 'status', 'complete')
    into v_answer, v_assistant_role, v_assistant_status
    from public.kavora_messages as m
   where m.id = v_eval.assistant_message_id
     and m.owner_id = v_eval.owner_id
     and m.thread_id = v_eval.thread_id;

  if not found
     or v_assistant_role <> 'assistant'
     or v_assistant_status <> 'complete'
     or char_length(btrim(coalesce(v_answer, ''))) = 0 then
    update public.kavora_kcie_evaluations
       set status = 'skipped',
           last_error_code = 'message_unavailable',
           updated_at = now()
     where id = p_evaluation_id;
    return jsonb_build_object('outcome', 'not_found');
  end if;

  select
    (m.payload ->> 'content'),
    (m.payload ->> 'role')
    into v_question, v_user_role
    from public.kavora_messages as m
   where m.id = v_eval.user_message_id
     and m.owner_id = v_eval.owner_id
     and m.thread_id = v_eval.thread_id;

  if not found
     or v_user_role <> 'user'
     or char_length(btrim(coalesce(v_question, ''))) = 0 then
    update public.kavora_kcie_evaluations
       set status = 'skipped',
           last_error_code = 'message_unavailable',
           updated_at = now()
     where id = p_evaluation_id;
    return jsonb_build_object('outcome', 'not_found');
  end if;

  if coalesce(v_consent_enabled, false) is not true then
    update public.kavora_kcie_evaluations
       set status = 'skipped',
           last_error_code = 'owner_opted_out',
           updated_at = now()
     where id = p_evaluation_id;
    return jsonb_build_object('outcome', 'opted_out');
  end if;

  select count(*)::integer
    into v_recent_count
    from public.kavora_kcie_evaluations as e
   where e.status = 'completed'
     and e.evaluated_at >= now() - interval '1 hour';

  if v_recent_count >= p_max_per_hour then
    return jsonb_build_object('outcome', 'rate_limited');
  end if;

  update public.kavora_kcie_evaluations
     set status = 'running',
         updated_at = now()
   where id = p_evaluation_id;

  return jsonb_build_object(
    'outcome', 'ready',
    'evaluationId', v_eval.id,
    'threadId', v_eval.thread_id,
    'assistantMessageId', v_eval.assistant_message_id,
    'userMessageId', v_eval.user_message_id,
    'question', left(v_question, 16000),
    'answer', left(v_answer, 32000)
  );
end;
$$;

-- 7e. Save evaluation result idempotently and record reviewed candidates if consent remains active.
create or replace function public.kavora_kcie_save_evaluation_result(
  p_evaluation_id uuid,
  p_job_id uuid,
  p_worker_id text,
  p_evaluation_version text,
  p_verdict text,
  p_risk_classification text,
  p_grounding_score double precision,
  p_issue_codes text[] default '{}'::text[],
  p_evidence_refs jsonb default '[]'::jsonb,
  p_candidates jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job public.kavora_autopilot_jobs%rowtype;
  v_eval public.kavora_kcie_evaluations%rowtype;
  v_consent_enabled boolean := false;
  v_cand jsonb;
  v_candidates_upserted integer := 0;
  v_category text;
  v_fingerprint text;
  v_issue_code text;
  v_summary text;
  v_cand_refs jsonb;
  v_confidence double precision;
  v_source_quality double precision;
  v_strong_evidence boolean;
  v_prior_occurrences integer;
begin
  if p_evaluation_id is null
     or p_job_id is null
     or p_worker_id is null
     or char_length(p_worker_id) not between 1 and 128 then
    raise exception 'invalid evaluation save identity' using errcode = '22023';
  end if;

  if p_evaluation_version is null
     or char_length(p_evaluation_version) not between 1 and 32
     or p_evaluation_version !~ '^[A-Za-z0-9._-]+$' then
    raise exception 'invalid evaluation_version' using errcode = '22023';
  end if;

  if p_verdict is null
     or p_verdict not in (
       'supported',
       'weakly_supported',
       'potentially_unsupported',
       'contradicted',
       'insufficient_evidence',
       'not_applicable'
     ) then
    raise exception 'invalid verdict' using errcode = '22023';
  end if;

  if p_risk_classification is null
     or p_risk_classification not in ('low', 'elevated', 'high') then
    raise exception 'invalid risk_classification' using errcode = '22023';
  end if;

  if p_grounding_score is null or p_grounding_score < 0 or p_grounding_score > 1 then
    raise exception 'invalid grounding_score' using errcode = '22023';
  end if;

  if p_issue_codes is null
     or cardinality(p_issue_codes) > 16
     or octet_length(array_to_string(p_issue_codes, ',')) > 1024 then
    raise exception 'invalid issue_codes' using errcode = '22023';
  end if;

  if exists (
    select 1
      from unnest(p_issue_codes) as code(val)
     where code.val is null or code.val !~ '^[a-z0-9._-]{1,64}$'
  ) then
    raise exception 'invalid issue_code entry' using errcode = '22023';
  end if;

  if p_evidence_refs is null
     or jsonb_typeof(p_evidence_refs) <> 'array'
     or jsonb_array_length(p_evidence_refs) > 8
     or octet_length(p_evidence_refs::text) > 8192 then
    raise exception 'invalid evidence_refs' using errcode = '22023';
  end if;

  if p_candidates is null
     or jsonb_typeof(p_candidates) <> 'array'
     or jsonb_array_length(p_candidates) > 6
     or octet_length(p_candidates::text) > 8192 then
    raise exception 'invalid candidates payload' using errcode = '22023';
  end if;

  select j.*
    into v_job
    from public.kavora_autopilot_jobs as j
   where j.job_id = p_job_id;

  if not found
     or v_job.job_type <> 'kcie_evaluate'
     or v_job.status <> 'running'
     or v_job.locked_by is distinct from p_worker_id
     or v_job.lease_expires_at is null
     or v_job.lease_expires_at <= now()
     or (v_job.payload ->> 'evaluation_id') is distinct from p_evaluation_id::text then
    return jsonb_build_object('outcome', 'lease_invalid');
  end if;

  select e.*
    into v_eval
    from public.kavora_kcie_evaluations as e
   where e.id = p_evaluation_id
   for update;

  if not found then
    return jsonb_build_object('outcome', 'not_found');
  end if;

  if v_eval.status = 'completed' then
    return jsonb_build_object('outcome', 'already_completed');
  end if;

  select p.enabled
    into v_consent_enabled
    from public.kavora_kcie_preferences as p
   where p.owner_id = v_eval.owner_id;

  if coalesce(v_consent_enabled, false) is not true then
    update public.kavora_kcie_evaluations
       set status = 'skipped',
           last_error_code = 'owner_opted_out',
           updated_at = now()
     where id = p_evaluation_id;
    return jsonb_build_object('outcome', 'opted_out');
  end if;

  update public.kavora_kcie_evaluations
     set status = 'completed',
         evaluation_version = p_evaluation_version,
         verdict = p_verdict,
         risk_classification = p_risk_classification,
         grounding_score = p_grounding_score,
         issue_codes = p_issue_codes,
         evidence_refs = p_evidence_refs,
         last_error_code = null,
         evaluated_at = now(),
         updated_at = now()
   where id = p_evaluation_id;

  -- Record improvement candidates only when backed by strong independent evidence
  -- or multiple prior evaluation occurrences for the same owner/issue.
  for v_cand in
    select item.value
      from jsonb_array_elements(p_candidates) as item(value)
  loop
    if jsonb_typeof(v_cand) <> 'object' then
      raise exception 'candidate entry must be an object' using errcode = '22023';
    end if;

    v_fingerprint := v_cand ->> 'fingerprint';
    v_category := v_cand ->> 'category';
    v_issue_code := v_cand ->> 'issueCode';
    v_summary := btrim(coalesce(v_cand ->> 'summary', ''));
    v_cand_refs := coalesce(v_cand -> 'evidenceRefs', '[]'::jsonb);
    v_confidence := coalesce((v_cand ->> 'confidence')::double precision, 0);
    v_source_quality := coalesce((v_cand ->> 'sourceQuality')::double precision, 0);
    v_strong_evidence := coalesce((v_cand ->> 'strongIndependentEvidence')::boolean, false);

    if v_fingerprint is null or v_fingerprint !~ '^[0-9a-f]{64}$'
       or v_category is null or v_category not in ('knowledge', 'prompt', 'routing', 'retrieval')
       or v_issue_code is null or v_issue_code !~ '^[a-z0-9._-]{1,64}$'
       or char_length(v_summary) not between 1 and 280
       or jsonb_typeof(v_cand_refs) <> 'array'
       or jsonb_array_length(v_cand_refs) > 8
       or octet_length(v_cand_refs::text) > 8192
       or v_confidence < 0 or v_confidence > 1
       or v_source_quality < 0 or v_source_quality > 1 then
      raise exception 'invalid candidate fields' using errcode = '22023';
    end if;

    select count(*)::integer
      into v_prior_occurrences
      from public.kavora_kcie_evaluations as prev
     where prev.owner_id = v_eval.owner_id
       and prev.id <> p_evaluation_id
       and prev.status = 'completed'
       and v_issue_code = any(prev.issue_codes);

    if v_strong_evidence or v_prior_occurrences >= 1 then
      insert into public.kavora_kcie_candidates (
        owner_id,
        fingerprint,
        category,
        issue_code,
        summary,
        evidence_refs,
        source_quality,
        confidence,
        occurrence_count,
        review_status,
        expires_at
      )
      values (
        v_eval.owner_id,
        v_fingerprint,
        v_category,
        v_issue_code,
        v_summary,
        v_cand_refs,
        v_source_quality,
        v_confidence,
        greatest(1, v_prior_occurrences + 1),
        'proposed',
        now() + interval '90 days'
      )
      on conflict ((coalesce(owner_id, '')), fingerprint) do update
        set occurrence_count = public.kavora_kcie_candidates.occurrence_count + 1,
            confidence = greatest(public.kavora_kcie_candidates.confidence, excluded.confidence),
            source_quality = greatest(public.kavora_kcie_candidates.source_quality, excluded.source_quality),
            evidence_refs = case
              when jsonb_array_length(excluded.evidence_refs) > 0 then excluded.evidence_refs
              else public.kavora_kcie_candidates.evidence_refs
            end,
            expires_at = case
              when public.kavora_kcie_candidates.review_status = 'proposed' then now() + interval '90 days'
              else public.kavora_kcie_candidates.expires_at
            end,
            updated_at = now();

      v_candidates_upserted := v_candidates_upserted + 1;
    end if;
  end loop;

  return jsonb_build_object(
    'outcome', 'completed',
    'candidatesRecorded', v_candidates_upserted
  );
end;
$$;

-- 7f. Record evaluation failure safely without exposing internal content.
create or replace function public.kavora_kcie_fail_evaluation(
  p_evaluation_id uuid,
  p_job_id uuid,
  p_worker_id text,
  p_error_code text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job public.kavora_autopilot_jobs%rowtype;
begin
  if p_evaluation_id is null
     or p_job_id is null
     or p_worker_id is null
     or char_length(p_worker_id) not between 1 and 128
     or p_error_code is null
     or p_error_code !~ '^[a-z0-9._-]{1,64}$' then
    raise exception 'invalid evaluation failure input' using errcode = '22023';
  end if;

  select j.*
    into v_job
    from public.kavora_autopilot_jobs as j
   where j.job_id = p_job_id;

  if not found
     or v_job.job_type <> 'kcie_evaluate'
     or v_job.status <> 'running'
     or v_job.locked_by is distinct from p_worker_id
     or v_job.lease_expires_at is null
     or v_job.lease_expires_at <= now()
     or (v_job.payload ->> 'evaluation_id') is distinct from p_evaluation_id::text then
    return jsonb_build_object('outcome', 'lease_invalid');
  end if;

  update public.kavora_kcie_evaluations
     set status = case
           when v_job.attempt_count >= v_job.max_attempts then 'failed'
           else 'queued'
         end,
         last_error_code = p_error_code,
         updated_at = now()
   where id = p_evaluation_id
     and status <> 'completed';

  return jsonb_build_object('outcome', 'recorded');
end;
$$;

-- Tighten execution privileges and statement/lock timeouts on all KCIE RPCs.
revoke all on function public.kavora_kcie_get_preference(text)
  from public, anon, authenticated;
revoke all on function public.kavora_kcie_set_preference(text, boolean, text)
  from public, anon, authenticated;
revoke all on function public.kavora_kcie_enqueue_pending_evaluations(integer)
  from public, anon, authenticated;
revoke all on function public.kavora_kcie_get_evaluation_input(uuid, uuid, text, integer)
  from public, anon, authenticated;
revoke all on function public.kavora_kcie_save_evaluation_result(
  uuid, uuid, text, text, text, text, double precision, text[], jsonb, jsonb
)
  from public, anon, authenticated;
revoke all on function public.kavora_kcie_fail_evaluation(uuid, uuid, text, text)
  from public, anon, authenticated;

grant execute on function public.kavora_kcie_get_preference(text)
  to service_role;
grant execute on function public.kavora_kcie_set_preference(text, boolean, text)
  to service_role;
grant execute on function public.kavora_kcie_enqueue_pending_evaluations(integer)
  to service_role;
grant execute on function public.kavora_kcie_get_evaluation_input(uuid, uuid, text, integer)
  to service_role;
grant execute on function public.kavora_kcie_save_evaluation_result(
  uuid, uuid, text, text, text, text, double precision, text[], jsonb, jsonb
)
  to service_role;
grant execute on function public.kavora_kcie_fail_evaluation(uuid, uuid, text, text)
  to service_role;

alter function public.kavora_kcie_get_preference(text)
  set statement_timeout = '5s';
alter function public.kavora_kcie_get_preference(text)
  set lock_timeout = '2s';

alter function public.kavora_kcie_set_preference(text, boolean, text)
  set statement_timeout = '5s';
alter function public.kavora_kcie_set_preference(text, boolean, text)
  set lock_timeout = '2s';

alter function public.kavora_kcie_enqueue_pending_evaluations(integer)
  set statement_timeout = '10s';
alter function public.kavora_kcie_enqueue_pending_evaluations(integer)
  set lock_timeout = '3s';

alter function public.kavora_kcie_get_evaluation_input(uuid, uuid, text, integer)
  set statement_timeout = '5s';
alter function public.kavora_kcie_get_evaluation_input(uuid, uuid, text, integer)
  set lock_timeout = '2s';

alter function public.kavora_kcie_save_evaluation_result(
  uuid, uuid, text, text, text, text, double precision, text[], jsonb, jsonb
)
  set statement_timeout = '8s';
alter function public.kavora_kcie_save_evaluation_result(
  uuid, uuid, text, text, text, text, double precision, text[], jsonb, jsonb
)
  set lock_timeout = '3s';

alter function public.kavora_kcie_fail_evaluation(uuid, uuid, text, text)
  set statement_timeout = '5s';
alter function public.kavora_kcie_fail_evaluation(uuid, uuid, text, text)
  set lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 8. Integrate KCIE deletion with kavora_delete_owner_data while preserving
--    every existing behavior, return key, privilege, and timeout.
-- ---------------------------------------------------------------------------
create or replace function public.kavora_delete_owner_data(
  p_owner_id text,
  p_scope text,
  p_settings_user_id uuid
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_threads integer := 0;
  v_messages integer := 0;
  v_artifacts integer := 0;
  v_detached integer := 0;
  v_memory integer := 0;
  v_settings boolean := false;
  v_kcie_evaluations integer := 0;
  v_kcie_candidates integer := 0;
  v_kcie_preference boolean := false;
begin
  if p_owner_id is null or btrim(p_owner_id) = '' then
    raise exception 'owner is required' using errcode = '22023';
  end if;
  if p_scope is null or p_scope not in ('chats', 'memory', 'all') then
    raise exception 'invalid deletion scope' using errcode = '22023';
  end if;

  if p_scope in ('chats', 'all') then
    select count(*) into v_threads from public.kavora_threads where owner_id = p_owner_id;
    select count(*) into v_messages from public.kavora_messages where owner_id = p_owner_id;
    if p_scope = 'all' then
      select count(*) into v_artifacts from public.kavora_artifacts where owner_id = p_owner_id;
    end if;

    -- Preserve artifacts that the owner may still list independently, while
    -- making sure their deleted thread cannot be reconstructed by the join.
    update public.kavora_artifacts
       set thread_id = null,
           message_id = null,
           payload = payload - 'threadId' - 'messageId'
     where owner_id = p_owner_id
       and (thread_id is not null or message_id is not null);
    get diagnostics v_detached = row_count;

    -- Explicitly remove owner-scoped KCIE evaluations and derived candidates
    -- (foreign keys on assistant_message_id / user_message_id also cascade).
    delete from public.kavora_kcie_evaluations where owner_id = p_owner_id;
    get diagnostics v_kcie_evaluations = row_count;

    delete from public.kavora_kcie_candidates where owner_id = p_owner_id;
    get diagnostics v_kcie_candidates = row_count;

    delete from public.kavora_messages where owner_id = p_owner_id;
    delete from public.kavora_threads where owner_id = p_owner_id;
    if p_scope = 'all' then
      delete from public.kavora_artifacts where owner_id = p_owner_id;
    end if;
    delete from public.kavora_repository_versions
     where owner_id = p_owner_id and scope_key = ('owner:' || p_owner_id);
  end if;

  if p_scope in ('memory', 'all') then
    delete from public.kavora_rag_documents where owner_id = p_owner_id;
    get diagnostics v_memory = row_count;
  end if;

  if p_scope = 'all' then
    delete from public.kavora_kcie_preferences where owner_id = p_owner_id;
    v_kcie_preference := found;

    if p_settings_user_id is not null then
      delete from public.user_settings where user_id = p_settings_user_id;
      v_settings := found;
    end if;
  end if;

  return jsonb_build_object(
    'threads', v_threads,
    'messages', v_messages,
    'artifacts', v_artifacts,
    'artifactsDetached', v_detached,
    'memoryDocuments', v_memory,
    'settings', v_settings,
    'kcieEvaluations', v_kcie_evaluations,
    'kcieCandidates', v_kcie_candidates,
    'kciePreference', v_kcie_preference
  );
end;
$$;

revoke all on function public.kavora_delete_owner_data(text, text, uuid)
  from public, anon, authenticated;
grant execute on function public.kavora_delete_owner_data(text, text, uuid)
  to service_role;
alter function public.kavora_delete_owner_data(text, text, uuid)
  set statement_timeout = '8s';
alter function public.kavora_delete_owner_data(text, text, uuid)
  set lock_timeout = '3s';

-- ---------------------------------------------------------------------------
-- 9. Prune orphaned KCIE evaluations when individual threads/messages are
--    deleted via kavora_replace_thread_records, while preserving evaluations
--    whose messages remain in the saved snapshot.
-- ---------------------------------------------------------------------------
create or replace function public.kavora_replace_thread_records(
  p_owner_id text,
  p_scope_key text,
  p_expected_revision bigint,
  p_threads jsonb,
  p_messages jsonb
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_revision bigint;
  v_stored_owner_id text;
begin
  if p_owner_id is null or btrim(p_owner_id) = '' then
    raise exception 'repository owner is required' using errcode = '22023';
  end if;
  if p_scope_key is distinct from ('owner:' || p_owner_id) then
    raise exception 'invalid repository scope' using errcode = '22023';
  end if;

  if jsonb_typeof(coalesce(p_threads, '[]'::jsonb)) <> 'array'
     or jsonb_typeof(coalesce(p_messages, '[]'::jsonb)) <> 'array' then
    raise exception 'repository records must be JSON arrays' using errcode = '22023';
  end if;

  insert into public.kavora_repository_versions (scope_key, owner_id, revision)
  values (p_scope_key, p_owner_id, 0)
  on conflict (scope_key) do nothing;

  select revision, owner_id
    into v_revision, v_stored_owner_id
    from public.kavora_repository_versions
    where scope_key = p_scope_key
    for update;

  if v_stored_owner_id is distinct from p_owner_id then
    raise exception 'repository owner scope mismatch' using errcode = '22023';
  end if;
  if v_revision is distinct from p_expected_revision then
    raise exception 'repository revision mismatch' using errcode = '40001';
  end if;

  delete from public.kavora_messages where owner_id is not distinct from p_owner_id;
  delete from public.kavora_threads where owner_id is not distinct from p_owner_id;

  insert into public.kavora_threads (id, owner_id, created_at, updated_at, payload)
  select
    row_data.value ->> 'id',
    p_owner_id,
    (row_data.value ->> 'createdAt')::timestamptz,
    (row_data.value ->> 'updatedAt')::timestamptz,
    row_data.value
  from jsonb_array_elements(coalesce(p_threads, '[]'::jsonb)) as row_data(value);

  insert into public.kavora_messages (id, owner_id, thread_id, sequence, created_at, payload)
  select
    row_data.value ->> 'id',
    p_owner_id,
    row_data.value ->> 'threadId',
    (row_data.value ->> 'sequence')::integer,
    (row_data.value ->> 'createdAt')::timestamptz,
    row_data.value
  from jsonb_array_elements(coalesce(p_messages, '[]'::jsonb)) as row_data(value);

  -- Remove evaluations whose assistant or user message was deleted from the workspace,
  -- while retaining evaluations for messages that still exist.
  delete from public.kavora_kcie_evaluations as e
   where e.owner_id = p_owner_id
     and (
       not exists (
         select 1
           from public.kavora_messages as m
          where m.id = e.assistant_message_id
            and m.owner_id = p_owner_id
       )
       or not exists (
         select 1
           from public.kavora_messages as m
          where m.id = e.user_message_id
            and m.owner_id = p_owner_id
       )
     );

  update public.kavora_repository_versions
    set revision = v_revision + 1,
        updated_at = now()
    where scope_key = p_scope_key;

  return v_revision + 1;
end;
$$;

revoke all on function public.kavora_replace_thread_records(text, text, bigint, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.kavora_replace_thread_records(text, text, bigint, jsonb, jsonb)
  to service_role;
alter function public.kavora_replace_thread_records(text, text, bigint, jsonb, jsonb)
  set statement_timeout = '8s';
alter function public.kavora_replace_thread_records(text, text, bigint, jsonb, jsonb)
  set lock_timeout = '3s';

notify pgrst, 'reload schema';

commit;
