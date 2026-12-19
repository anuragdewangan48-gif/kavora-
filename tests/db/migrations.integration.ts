import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigration, createTestDatabase, migrationFiles } from './database';

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ORPHAN = '33333333-3333-4333-8333-333333333333';
const hardening = '20261208120001_security_performance_audit_hardening.sql';
let db: Awaited<ReturnType<typeof createTestDatabase>>;

beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db?.dispose();
});

const createStateSql = `select public.kavora_create_plugin_oauth_state(
  $1, $2, 'github', $3, $4, 'https://app.example.com/api/tools', array['repo:read'], '/', '{}', now() + interval '10 minutes') as id`;
const binding = 'b'.repeat(64);
async function createState(owner = OWNER, envelope = 'v1:test-fixture-encrypted') {
  const hash = randomBytes(32).toString('hex');
  await db.asRole('service_role', createStateSql, [hash, owner, binding, envelope]);
  return hash;
}

describe('actual PostgreSQL migration + security contracts', () => {
  it('applies every migration in filename order on an otherwise empty Supabase-shaped database', async () => {
    const files = await migrationFiles();
    // Supabase records only the timestamp version; two names with the same
    // prefix cannot both be deployed by its migration runner.
    expect(new Set(files.map((name) => name.split('_')[0])).size).toBe(files.length);
    for (const name of files) {
      if (name === '20261128000200_rag_purge_legacy.sql') {
        await db.pool.query(
          "insert into public.kavora_rag_documents(id, title, content) values ('retained-legacy-rag', 'legacy', 'private historical content')",
        );
      }
      if (name === hardening) {
        await db.pool.query('insert into auth.users(id) values ($1), ($2)', [OWNER, OTHER]);
        await db.pool.query(
          `insert into public.user_settings(user_id, owner_id, data) values
          ($1::uuid, $2::text, '{"theme":"dark"}'), ($3::uuid, $3::text, '{"retained":true}')`,
          [OWNER, OTHER, ORPHAN],
        );
      }
      await applyMigration(db.pool, name);
    }
    expect(
      (
        await db.pool.query(
          "select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name like 'kavora_%'",
        )
      ).rows[0].n,
    ).toBeGreaterThan(10);
  });

  it('does not execute a manual legacy RAG purge during ordinary migration replay', async () => {
    expect(
      (
        await db.pool.query(
          "select content from public.kavora_rag_documents where id='retained-legacy-rag'",
        )
      ).rows,
    ).toEqual([{ content: 'private historical content' }]);
  });

  it('retains orphan settings, enforces new FKs, and keeps validation an explicit operator step', async () => {
    expect(
      (await db.pool.query('select data from public.user_settings where user_id=$1', [ORPHAN]))
        .rows,
    ).toEqual([{ data: { retained: true } }]);
    const preflight = await db.pool.query(
      await readFile('supabase/operations/user_settings_preflight.sql', 'utf8'),
    );
    expect(preflight.rows[0].orphan_count).toBe('1');
    expect(
      (
        await db.pool.query(
          "select convalidated, confdeltype from pg_constraint where conrelid='public.user_settings'::regclass and conname='user_settings_user_id_fkey'",
        )
      ).rows,
    ).toEqual([{ convalidated: false, confdeltype: 'c' }]);
    await expect(
      db.pool.query('insert into public.user_settings(user_id) values ($1)', [randomUUID()]),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      db.pool.query(
        'alter table public.user_settings validate constraint user_settings_user_id_fkey',
      ),
    ).rejects.toMatchObject({ code: '23503' });
    expect(
      (
        await db.pool.query(
          'select count(*)::int as n from public.user_settings where user_id=$1',
          [ORPHAN],
        )
      ).rows[0].n,
    ).toBe(1);
    await applyMigration(db.pool, hardening); // Also safe to rerun without deleting records.
    expect(
      (await db.pool.query('select data from public.user_settings where user_id=$1', [ORPHAN]))
        .rows,
    ).toHaveLength(1);
  });

  it('repairs a missing settings FK additively and can rerun without deleting retained records', async () => {
    await db.pool.query(
      'alter table public.user_settings drop constraint user_settings_user_id_fkey',
    );
    for (let attempt = 0; attempt < 2; attempt++)
      await applyMigration(db.pool, '20261211003000_audit_runtime_safety.sql');
    expect(
      (await db.pool.query('select data from public.user_settings where user_id=$1', [ORPHAN]))
        .rows,
    ).toEqual([{ data: { retained: true } }]);
    expect(
      (
        await db.pool.query(
          "select convalidated from pg_constraint where conrelid='public.user_settings'::regclass and conname='user_settings_user_id_fkey'",
        )
      ).rows,
    ).toEqual([{ convalidated: false }]);
    await expect(
      db.pool.query('insert into public.user_settings(user_id) values ($1)', [randomUUID()]),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('enables and forces RLS on private/plugin tables, with no browser table grants', async () => {
    const tables = [
      'kavora_threads',
      'kavora_messages',
      'kavora_artifacts',
      'kavora_repository_versions',
      'kavora_rag_documents',
      'kavora_ux_friction_hotspots',
      'kavora_plugin_connections',
      'kavora_plugin_oauth_states',
      'kavora_plugin_connection_events',
    ];
    const result = await db.pool.query(
      `select relname, relrowsecurity, relforcerowsecurity from pg_class
      where relnamespace='public'::regnamespace and relname=any($1::text[]) order by relname`,
      [tables],
    );
    expect(result.rows).toHaveLength(tables.length);
    expect(result.rows.every((row) => row.relrowsecurity && row.relforcerowsecurity)).toBe(true);
    for (const table of tables.filter((name) => name.startsWith('kavora_plugin_'))) {
      for (const role of ['anon', 'authenticated'] as const) {
        await expect(db.asRole(role, `select * from public.${table}`)).rejects.toMatchObject({
          code: '42501',
        });
        for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
          expect(
            (
              await db.pool.query('select has_table_privilege($1,$2,$3) as allowed', [
                role,
                `public.${table}`,
                privilege,
              ])
            ).rows[0].allowed,
          ).toBe(false);
        }
      }
      const policies = await db.pool.query(
        'select roles::text[] as roles, qual, with_check from pg_policies where schemaname=$1 and tablename=$2',
        ['public', table],
      );
      expect(policies.rows).toEqual([
        {
          roles: ['service_role'],
          qual: '(owner_id IS NOT NULL)',
          with_check: '(owner_id IS NOT NULL)',
        },
      ]);
    }
    expect(
      (
        await db.pool.query(
          "select has_table_privilege('service_role','public.kavora_plugin_connection_events','UPDATE') as allowed",
        )
      ).rows[0].allowed,
    ).toBe(false);
  });

  it('actually isolates settings by auth.uid, never by the conflicting owner_id column', async () => {
    expect(
      (await db.asRole('authenticated', 'select user_id from public.user_settings', [], OTHER))
        .rows,
    ).toEqual([]);
    expect(
      (await db.asRole('authenticated', 'select user_id from public.user_settings', [], OWNER))
        .rows,
    ).toEqual([{ user_id: OWNER }]);
    await expect(
      db.asRole(
        'authenticated',
        'update public.user_settings set user_id=$1 where user_id=$2',
        [OTHER, OWNER],
        OWNER,
      ),
    ).rejects.toMatchObject({ code: '42501' });
    expect(
      (
        await db.asRole(
          'authenticated',
          "update public.user_settings set data='{}' where user_id=$1 returning user_id",
          [OWNER],
          OTHER,
        )
      ).rows,
    ).toEqual([]);
  });

  it('has real owner/cascade foreign keys, uniqueness and an event-connection lookup index', async () => {
    const fks = await db.pool
      .query(`select conrelid::regclass::text as relation, confdeltype from pg_constraint
      where confrelid='auth.users'::regclass and conrelid in ('public.kavora_plugin_connections'::regclass,
        'public.kavora_plugin_oauth_states'::regclass, 'public.kavora_plugin_connection_events'::regclass)`);
    expect(fks.rows).toHaveLength(3);
    expect(fks.rows.every((row) => row.confdeltype === 'c')).toBe(true);
    expect(
      (
        await db.pool.query(
          `select indisvalid from pg_index where indexrelid='public.kavora_plugin_connection_events_connection_id_idx'::regclass`,
        )
      ).rows,
    ).toEqual([{ indisvalid: true }]);
    expect(
      (
        await db.pool.query(
          `select indisunique, indisvalid from pg_index where indexrelid='public.kavora_plugin_connections_owner_provider_uidx'::regclass`,
        )
      ).rows,
    ).toEqual([{ indisunique: true, indisvalid: true }]);
  });

  it('restricts all OAuth RPCs to service_role with invoker privileges, pinned search_path and timeouts', async () => {
    const functions = await db.pool.query(`select oid, proname, prosecdef, proconfig from pg_proc
      where pronamespace='public'::regnamespace and proname like 'kavora_%plugin%'`);
    expect(functions.rows.length).toBeGreaterThanOrEqual(7);
    for (const fn of functions.rows) {
      expect(fn.prosecdef, fn.proname).toBe(false);
      expect(fn.proconfig).toEqual(
        expect.arrayContaining([
          'search_path=pg_catalog, public',
          'statement_timeout=5s',
          'lock_timeout=2s',
        ]),
      );
      for (const role of ['anon', 'authenticated', 'service_role']) {
        expect(
          (
            await db.pool.query("select has_function_privilege($1,$2::oid,'EXECUTE') as allowed", [
              role,
              fn.oid,
            ])
          ).rows[0].allowed,
        ).toBe(role === 'service_role');
      }
    }
    await expect(
      db.asRole('authenticated', createStateSql, ['a'.repeat(64), OWNER, binding, 'v1:encrypted']),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('executes OAuth state RPCs atomically, enforcing browser binding and single-use under contention', async () => {
    const hash = await createState();
    const consume = 'select public.kavora_consume_plugin_oauth_state($1,$2) as result';
    expect(
      (await db.asRole('service_role', consume, [hash, 'c'.repeat(64)])).rows[0].result,
    ).toEqual({ outcome: 'binding_mismatch' });
    const outcomes = await Promise.all(
      Array.from({ length: 12 }, () => db.asRole('service_role', consume, [hash, binding])),
    );
    expect(outcomes.filter((r) => r.rows[0].result.outcome === 'consumed')).toHaveLength(1);
    expect(outcomes.filter((r) => r.rows[0].result.outcome === 'replayed')).toHaveLength(11);
    const before = (
      await db.pool.query('select count(*) as n from public.kavora_plugin_connection_events')
    ).rows[0].n;
    await expect(createState(OWNER, 'plaintext-not-an-envelope')).rejects.toMatchObject({
      code: '23514',
    });
    expect(
      (await db.pool.query('select count(*) as n from public.kavora_plugin_connection_events'))
        .rows[0].n,
    ).toBe(before);
  });

  it('serializes concurrent token rotations so exactly one version and one audit event wins', async () => {
    const connected = await db.asRole(
      'service_role',
      `select public.kavora_upsert_plugin_connection(
      $1, 'github', 'fixture-account', null, null, '{}', 'v1:access', 'v1:refresh', 'abcd1234', array['repo:read'], now()+interval '1 hour', null) as result`,
      [OWNER],
    );
    const id = connected.rows[0].result.id;
    const rotate = `select public.kavora_rotate_plugin_tokens($1,$2,'github',1,$3,'v1:rotated-refresh','abcd1234',null,now()+interval '1 hour',null) as result`;
    expect(
      (await db.asRole('service_role', rotate, [id, OTHER, 'v1:wrong-owner'])).rows[0].result,
    ).toBeNull();
    const outcomes = await Promise.allSettled(
      Array.from({ length: 12 }, (_, index) =>
        db.asRole('service_role', rotate, [id, OWNER, `v1:rotated-${index}`]),
      ),
    );
    expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failures = outcomes.filter((r) => r.status === 'rejected');
    expect(failures).toHaveLength(11);
    expect(failures.every((r) => r.status === 'rejected' && r.reason.code === '40001')).toBe(true);
    expect(
      (
        await db.pool.query(
          'select token_version from public.kavora_plugin_connections where id=$1',
          [id],
        )
      ).rows,
    ).toEqual([{ token_version: '2' }]);
    expect(
      (
        await db.pool.query(
          "select count(*)::int as n from public.kavora_plugin_connection_events where connection_id=$1 and event_type='refreshed'",
          [id],
        )
      ).rows[0].n,
    ).toBe(1);
  });

  it('caps pending OAuth states at ten even when many callbacks begin concurrently', async () => {
    const owner = randomUUID();
    await db.pool.query('insert into auth.users(id) values ($1)', [owner]);
    const outcomes = await Promise.allSettled(Array.from({ length: 24 }, () => createState(owner)));
    expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(10);
    expect(
      (
        await db.pool.query(
          'select count(*)::int as n from public.kavora_plugin_oauth_states where owner_id=$1',
          [owner],
        )
      ).rows[0].n,
    ).toBe(10);
    expect(
      outcomes
        .filter((r) => r.status === 'rejected')
        .every((r) => r.status === 'rejected' && r.reason.code === '54000'),
    ).toBe(true);
  });

  it('works without pg_cron and lets service_role invoke the bounded purge explicitly', async () => {
    expect(
      (
        await db.pool.query(
          "select count(*)::int as n from pg_available_extensions where name='pg_cron'",
        )
      ).rows[0].n,
    ).toBe(0);
    const hash = await createState();
    await db.pool.query(
      "update public.kavora_plugin_oauth_states set created_at=now()-interval '4 hours', expires_at=now()-interval '2 hours' where state_hash=$1",
      [hash],
    );
    expect(
      (
        await db.asRole(
          'service_role',
          'select public.kavora_purge_expired_plugin_oauth_states() as n',
        )
      ).rows[0].n,
    ).toBe(1);
    expect(
      (
        await db.pool.query('select * from public.kavora_plugin_oauth_states where state_hash=$1', [
          hash,
        ])
      ).rows,
    ).toEqual([]);
  });

  it('can validate after operator remediation and cascades settings on account deletion', async () => {
    // Deliberate disposable-fixture remediation, not part of any migration.
    await db.pool.query('delete from public.user_settings where user_id=$1', [ORPHAN]);
    await db.pool.query(await readFile('supabase/operations/validate_user_settings.sql', 'utf8'));
    expect(
      (
        await db.pool.query(
          "select convalidated from pg_constraint where conrelid='public.user_settings'::regclass and conname='user_settings_user_id_fkey'",
        )
      ).rows[0].convalidated,
    ).toBe(true);
    await db.pool.query('delete from auth.users where id=$1', [OWNER]);
    expect(
      (await db.pool.query('select * from public.user_settings where user_id=$1', [OWNER])).rows,
    ).toEqual([]);
    expect(
      (
        await db.pool.query('select * from public.kavora_plugin_connections where owner_id=$1', [
          OWNER,
        ])
      ).rows,
    ).toEqual([]);
  });

  it('gates manual RAG deletion on explicit confirmation and validates only after deliberate remediation', async () => {
    const purge = await readFile('supabase/operations/purge_legacy_rag.sql', 'utf8');
    const client = await db.pool.connect();
    try {
      await expect(client.query(purge)).rejects.toMatchObject({ code: 'P0001' });
      await client.query('rollback');
      expect(
        (
          await client.query(
            "select id from public.kavora_rag_documents where id='retained-legacy-rag'",
          )
        ).rows,
      ).toHaveLength(1);
      await expect(
        client.query(
          'alter table public.kavora_rag_documents validate constraint kavora_rag_documents_owner_id_required_chk',
        ),
      ).rejects.toMatchObject({ code: '23514' });
      // This confirmation/remediation is confined to the random disposable DB.
      await client.query("set kavora.confirm_legacy_rag_purge = 'on'");
      await client.query(purge);
      await client.query(await readFile('supabase/operations/validate_rag_owner.sql', 'utf8'));
      expect(
        (
          await client.query(
            "select convalidated from pg_constraint where conname='kavora_rag_documents_owner_id_required_chk'",
          )
        ).rows,
      ).toEqual([{ convalidated: true }]);
    } finally {
      await client.query('rollback');
      await client.query('reset kavora.confirm_legacy_rag_purge');
      client.release();
    }
  });

  it('creates the autopilot claim-path indexes idempotently and leaves no unindexed public foreign key', async () => {
    // 20261219000000_autopilot_claim_path_indexes.sql closes the two gaps from
    // the live pg_index/pg_stat_statements audit: the only public FK without a
    // supporting index, and the full-table scan on every
    // kavora_autopilot_claim_job call.
    const migration = '20261219000000_autopilot_claim_path_indexes.sql';
    await applyMigration(db.pool, migration);
    await applyMigration(db.pool, migration); // rerun must stay a no-op
    const indexes = await db.pool.query(
      `select indexname, indexdef from pg_indexes
       where schemaname = 'public'
         and indexname in ('kavora_autopilot_workers_current_job_id_idx',
                           'kavora_autopilot_job_attempts_running_idx')
       order by indexname`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual([
      'kavora_autopilot_job_attempts_running_idx',
      'kavora_autopilot_workers_current_job_id_idx',
    ]);
    const attemptsIndex = indexes.rows.find(
      (row) => row.indexname === 'kavora_autopilot_job_attempts_running_idx',
    );
    expect(attemptsIndex?.indexdef).toContain('(job_id, attempt_number)');
    expect(attemptsIndex?.indexdef).toContain("status = 'running'");
    // General invariant behind the fix: every public foreign key is supported
    // by an index whose leading columns contain the FK columns, so no FK
    // enforcement or cascade/set-null path needs a sequential scan.
    const fks = await db.pool.query(
      `select c.conname,
              exists (
                select 1 from pg_index i
                 where i.indrelid = c.conrelid
                   and i.indpred is null
                   and (i.indkey::int2[])[0:cardinality(c.conkey)-1] @> c.conkey
              ) as has_leading_index
         from pg_constraint c
        where c.contype = 'f'
          and c.connamespace = 'public'::regnamespace`,
    );
    expect(fks.rows.length).toBeGreaterThan(0);
    expect(fks.rows.filter((row) => !row.has_leading_index)).toEqual([]);
  });

  it('gates manual autopilot job retention on explicit operator confirmation', async () => {
    const enqueue = `select public.kavora_autopilot_enqueue_job('worker_heartbeat', $1::text, 0::smallint, '{}'::jsonb, 3::smallint) as job_id`;
    const staleId = (await db.pool.query(enqueue, ['retention-fixture-stale'])).rows[0]
      .job_id as string;
    const freshId = (await db.pool.query(enqueue, ['retention-fixture-fresh'])).rows[0]
      .job_id as string;
    await db.pool.query(
      `update public.kavora_autopilot_jobs
          set status = 'succeeded', attempt_count = 1,
              completed_at = now() - interval '40 days'
        where job_id = $1`,
      [staleId],
    );
    await db.pool.query(
      `update public.kavora_autopilot_jobs
          set status = 'succeeded', attempt_count = 1, completed_at = now()
        where job_id = $1`,
      [freshId],
    );
    await db.pool.query(
      `insert into public.kavora_autopilot_job_attempts
         (job_id, attempt_number, worker_id, status, finished_at)
       values ($1, 1, 'retention-fixture', 'succeeded', now() - interval '40 days'),
              ($2, 1, 'retention-fixture', 'succeeded', now())`,
      [staleId, freshId],
    );

    const purge = await readFile('supabase/operations/purge_stale_autopilot_jobs.sql', 'utf8');
    const client = await db.pool.connect();
    try {
      await expect(client.query(purge)).rejects.toMatchObject({ code: 'P0001' });
      await client.query('rollback');
      expect(
        (
          await db.pool.query('select job_id from public.kavora_autopilot_jobs where job_id = $1', [
            staleId,
          ])
        ).rows,
      ).toHaveLength(1);
      // Confirmation is confined to this disposable database.
      await client.query("set kavora.confirm_autopilot_job_purge = 'on'");
      await client.query(purge);
      expect(
        (
          await db.pool.query(
            'select job_id from public.kavora_autopilot_jobs where job_id = any($1::uuid[]) order by job_id',
            [[staleId, freshId]],
          )
        ).rows,
      ).toEqual([{ job_id: freshId }]);
      // Attempts are removed with their stale job (FK is ON DELETE NO ACTION)
      // while the fresh pair survives the retention window.
      expect(
        (
          await db.pool.query(
            'select job_id from public.kavora_autopilot_job_attempts where job_id = any($1::uuid[]) order by job_id',
            [[staleId, freshId]],
          )
        ).rows,
      ).toEqual([{ job_id: freshId }]);
    } finally {
      await client.query('rollback');
      await client.query('reset kavora.confirm_autopilot_job_purge');
      client.release();
    }
  });
});
