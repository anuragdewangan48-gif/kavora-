import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Client, Pool } from 'pg';

/** Only a dedicated loopback test cluster may create disposable databases. */
export function disposableClusterUrl(raw = process.env.TEST_DATABASE_URL): URL {
  if (!raw)
    throw new Error(
      'TEST_DATABASE_URL is required; see docs/TESTING.md (no database tests were run).',
    );
  const url = new URL(raw);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.search ||
    url.hash ||
    !/^\/kavora_test(?:_[a-z0-9_]+)?$/.test(url.pathname)
  ) {
    throw new Error(
      'Refusing database tests: use a dedicated loopback PostgreSQL database named kavora_test[_...].',
    );
  }
  return url;
}

export async function createTestDatabase() {
  const cluster = disposableClusterUrl();
  const admin = new Client({ connectionString: cluster.href });
  await admin.connect();
  const name = `kavora_test_${randomUUID().replaceAll('-', '')}`;
  // Roles are cluster-scoped. Never point this harness at a shared/prod cluster.
  await admin.query(`do $$ begin
    if not exists (select from pg_roles where rolname = 'anon') then create role anon nologin; end if;
    if not exists (select from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
    if not exists (select from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
  end $$`);
  await admin.query(`create database "${name}"`);
  const target = new URL(cluster.href);
  target.pathname = `/${name}`;
  const pool = new Pool({ connectionString: target.href, max: 16 });
  const disconnected: Promise<void>[] = [];
  pool.on('connect', (client) => {
    disconnected.push(new Promise<void>((resolve) => client.once('end', resolve)));
  });
  try {
    // The only platform fixtures are the Supabase roles, the Auth identity
    // primitive, and the Supabase vault primitive (schema + secrets table +
    // decrypted_secrets view). All Kavora tables/functions MUST come from
    // actual migrations.
    await pool.query(`create schema auth;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable set search_path = pg_catalog
        as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      grant usage on schema auth to anon, authenticated, service_role;
      create schema vault;
      create table vault.secrets (
        id uuid primary key default gen_random_uuid(),
        name text,
        description text,
        secret text,
        key_id uuid,
        nonce bytea,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      );
      create view vault.decrypted_secrets as
        select id, name, description, secret, secret as decrypted_secret,
               key_id, nonce, created_at, updated_at
        from vault.secrets;
      grant usage on schema vault to anon, authenticated, service_role;
      grant usage on schema public to anon, authenticated, service_role;`);
  } catch (error) {
    await pool.end();
    await Promise.all(disconnected);
    await admin.query(`drop database "${name}"`);
    await admin.end();
    throw error;
  }
  return {
    pool,
    async asRole(
      role: 'anon' | 'authenticated' | 'service_role',
      sql: string,
      params: unknown[] = [],
      ownerId?: string,
    ) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query(`set local role ${role}`);
        if (ownerId)
          await client.query("select set_config('request.jwt.claim.sub', $1, true)", [ownerId]);
        const result = await client.query(sql, params);
        await client.query('commit');
        return result;
      } catch (error) {
        await client.query('rollback');
        throw error;
      } finally {
        client.release();
      }
    },
    async dispose() {
      await pool.end();
      await Promise.all(disconnected);
      await admin.query(`drop database "${name}"`);
      await admin.end();
    },
  };
}

export async function migrationFiles() {
  return (await readdir(join(process.cwd(), 'supabase/migrations')))
    .filter((name) => name.endsWith('.sql'))
    .sort();
}
export async function applyMigration(pool: Pool, name: string) {
  try {
    await pool.query(await readFile(join(process.cwd(), 'supabase/migrations', name), 'utf8'));
  } catch (error) {
    await pool.query('rollback');
    throw new Error(
      `Migration ${name} failed: ${error instanceof Error ? error.message : 'database error'}`,
      { cause: error },
    );
  }
}
