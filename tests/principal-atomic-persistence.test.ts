// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  POST as deleteOwnerData,
  DELETE as deleteOwnerDataByQuery,
} from '@/app/api/user/delete-data/route';
import { HybridRetriever } from '@/server/rag/hybrid-retriever';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';
import { resetDbRateLimiters } from '@/server/db/request-owner';

const MIGRATION = 'supabase/migrations/20261203130000_principal_backend_hardening.sql';
const SUPABASE_URL = 'https://atomic.test';

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE_URL);
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'atomic-test-service-key');
  vi.stubEnv('KAVORA_OWNER_SECRET', 'atomic-test-owner-secret');
  vi.stubEnv('NODE_ENV', 'test');
  resetRateLimitStore();
  resetDbRateLimiters();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetRateLimitStore();
  resetDbRateLimiters();
});

describe('transaction-scoped Postgres migration', () => {
  it('forces RLS and exposes only service-role atomic mutation functions', () => {
    expect(existsSync(MIGRATION)).toBe(true);
    const sql = readFileSync(MIGRATION, 'utf8');
    // `kavora_artifacts` is retained (its data is not dropped by the Artifact
    // feature removal) so its RLS guarantees are still asserted here.
    for (const table of [
      'kavora_threads',
      'kavora_messages',
      'kavora_artifacts',
      'kavora_repository_versions',
    ]) {
      expect(sql).toContain(`alter table public.${table} force row level security`);
    }
    for (const fn of [
      'kavora_replace_rag_documents',
      'kavora_delete_rag_documents',
      'kavora_delete_owner_data',
    ]) {
      expect(sql).toContain(`function public.${fn}(`);
      expect(sql).toContain(`revoke all on function public.${fn}`);
      expect(sql).toContain(`grant execute on function public.${fn}`);
    }
    expect(sql).not.toMatch(
      /grant execute on function public\.kavora_(?:replace_rag_documents|delete_rag_documents|delete_owner_data)[\s\S]{0,250}to (?:public|anon|authenticated)/i,
    );
  });
});

describe('atomic RAG persistence', () => {
  it('replaces an owner partition with one RPC instead of upsert-plus-N-deletes', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        if (url.includes('/rpc/kavora_replace_rag_documents')) {
          return Response.json({ deleted: 1, documentsIndexed: 1 });
        }
        if (url.includes('/kavora_rag_documents?') && !init?.method) {
          return Response.json([
            {
              id: 'atomic-owner:old',
              title: 'Old',
              content: 'obsolete',
              tags: [],
              owner_id: 'atomic-owner',
            },
          ]);
        }
        return new Response(null, { status: 204 });
      }),
    );

    const store = new HybridRetriever();
    const result = await store.replaceForOwnerAndPersist('atomic-owner', [
      { id: 'new', title: 'New', content: 'replacement', ownerId: 'atomic-owner' },
    ]);

    expect(result.persisted).toBe(true);
    expect(result.deleted).toBe(1);
    const mutations = calls.filter(({ init }) => init?.method !== undefined);
    expect(mutations).toHaveLength(1);
    expect(mutations[0]?.url).toContain('/rpc/kavora_replace_rag_documents');
    const body = JSON.parse(String(mutations[0]?.init?.body)) as {
      p_owner_id: string;
      p_documents: Array<{ id: string; owner_id?: string }>;
    };
    expect(body.p_owner_id).toBe('atomic-owner');
    expect(body.p_documents[0]?.id).toBe('atomic-owner:new');
  });

  it('deletes a batch of RAG IDs through one owner-scoped RPC', async () => {
    const store = new HybridRetriever();
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        if (url.includes('/rpc/kavora_delete_rag_documents')) return Response.json(2);
        return Response.json([]);
      }),
    );

    const deleted = await store.removeDocumentsAndPersist(['one', 'two'], 'atomic-owner');
    expect(deleted).toBe(2);
    const rpc = calls.find(({ url }) => url.includes('/rpc/kavora_delete_rag_documents'));
    expect(rpc).toBeDefined();
    expect(calls.filter(({ init }) => init?.method === 'DELETE')).toHaveLength(0);
    expect(JSON.parse(String(rpc?.init?.body))).toMatchObject({
      p_owner_id: 'atomic-owner',
      p_document_ids: ['atomic-owner:one', 'atomic-owner:two'],
    });
  });
});

describe('atomic owner-data deletion route', () => {
  it('uses one transaction RPC and returns its counts without independent domain writes', async () => {
    const counts = {
      threads: 2,
      messages: 5,
      memoryDocuments: 0,
      settings: false,
    };
    const fetchMock = vi.fn(async () => Response.json(counts));
    vi.stubGlobal('fetch', fetchMock);

    const response = await deleteOwnerData(
      new Request('https://atomic.test/api/user/delete-data', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.130' },
        body: JSON.stringify({ scope: 'chats' }),
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, scope: 'chats', deleted: counts });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${SUPABASE_URL}/rest/v1/rpc/kavora_delete_owner_data`);
    expect(JSON.parse(String(init.body))).toMatchObject({ p_scope: 'chats' });
  });

  it('retains bare DELETE as an atomic full wipe with deletedAt', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        threads: 1,
        messages: 2,
        memoryDocuments: 4,
        settings: false,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const response = await deleteOwnerDataByQuery(
      new Request('https://atomic.test/api/user/delete-data', {
        method: 'DELETE',
        headers: { 'x-real-ip': '203.0.113.132' },
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { scope: string; deletedAt: string };
    expect(body.scope).toBe('all');
    expect(body.deletedAt).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({
      p_scope: 'all',
      p_settings_user_id: null,
    });
  });

  it.each([
    [401, 401, 'AUTH_REQUIRED'],
    [503, 503, 'AUTH_UNAVAILABLE'],
  ])('does not delete any data when Auth returns %s', async (upstream, status, code) => {
    const fetchMock = vi.fn(async () => new Response('private upstream detail', { status: upstream }));
    vi.stubGlobal('fetch', fetchMock);
    const response = await deleteOwnerDataByQuery(
      new Request('https://atomic.test/api/user/delete-data', {
        method: 'DELETE',
        headers: { authorization: 'Bearer synthetic-token', 'x-real-ip': '203.0.113.133' },
      }),
    );
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toMatchObject({ error: { code } });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`${SUPABASE_URL}/auth/v1/user`, expect.anything());
  });

  it('passes a verified settings user to the full-wipe RPC', async () => {
    const userId = '11111111-1111-4111-8111-111111111111';
    const fetchMock = vi.fn(async (url: string) =>
      url.endsWith('/auth/v1/user')
        ? Response.json({ id: userId })
        : Response.json({ threads: 1, messages: 1, memoryDocuments: 0, settings: true }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const response = await deleteOwnerDataByQuery(
      new Request('https://atomic.test/api/user/delete-data', {
        method: 'DELETE',
        headers: { authorization: 'Bearer synthetic-token', 'x-real-ip': '203.0.113.134' },
      }),
    );
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith(
      `${SUPABASE_URL}/rest/v1/rpc/kavora_delete_owner_data`,
      expect.objectContaining({ body: expect.stringContaining(userId) }),
    );
  });

  it('returns a sanitized 503 when the atomic deletion RPC fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('secret database detail', { status: 500 })),
    );
    const response = await deleteOwnerData(
      new Request('https://atomic.test/api/user/delete-data', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.131' },
        body: JSON.stringify({ scope: 'memory' }),
      }),
    );
    expect(response.status).toBe(503);
    const raw = await response.text();
    expect(raw).toContain('PERSISTENCE_UNAVAILABLE');
    expect(raw).not.toContain('secret database detail');
  });
});
