import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PATCH as updateThread } from '@/app/api/threads/[id]/route';
import { POST as createThread, GET as listThreads } from '@/app/api/threads/route';
import {
  MAX_THREAD_REQUEST_BYTES,
  getDatabaseForRequest,
  resetDatabase,
} from '@/server/db/repository';
import { resetDbRateLimiters } from '@/server/db/request-owner';

const SUPABASE_URL = 'https://storage.test.supabase.co';
const TEST_SERVICE_KEY = 'test-only-service-key';

type TableName = 'kavora_threads' | 'kavora_messages';
type StoredRow = { owner_id: string | null; payload: Record<string, unknown> };

function jsonRequest(url: string, method: string, body: unknown, cookie?: string): Request {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (cookie) headers.set('cookie', cookie);
  return new Request(url, {
    method,
    headers,
    body: JSON.stringify(body),
  });
}

function cookiePairFromResponse(response: Response): string {
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  if (!cookie?.startsWith('kavora_owner='))
    throw new Error('The route did not issue an owner cookie.');
  return cookie;
}

function ownerIdFromResponse(response: Response): string {
  const cookieValue = cookiePairFromResponse(response).slice('kavora_owner='.length);
  const ownerId = cookieValue.split('.')[0];
  if (!ownerId) throw new Error('The route did not issue an owner id.');
  return ownerId;
}

function mockPostgrest(options: { failWrite?: boolean } = {}) {
  const rows: Record<TableName, StoredRow[]> = {
    kavora_threads: [],
    kavora_messages: [],
  };
  const revisions = new Map<string, number>();
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input : input.url,
    );
    const pathname = url.pathname;

    if (pathname.endsWith('/kavora_repository_versions')) {
      const scopeFilter = url.searchParams.get('scope_key') ?? '';
      const scope = scopeFilter.startsWith('eq.') ? scopeFilter.slice(3) : '';
      const revision = revisions.get(scope) ?? 0;
      return Response.json(revision === 0 ? [] : [{ revision }]);
    }

    const table = Object.keys(rows).find((name) => pathname.endsWith(`/${name}`)) as
      TableName | undefined;
    if (table) {
      const ownerFilter = url.searchParams.get('owner_id') ?? '';
      const rawOwnerId = ownerFilter.startsWith('eq.') ? ownerFilter.slice(3) : '';
      const ownerId =
        ownerFilter === 'is.null'
          ? null
          : rawOwnerId.startsWith('"') && rawOwnerId.endsWith('"')
            ? rawOwnerId.slice(1, -1)
            : rawOwnerId;
      const ownedRows = rows[table].filter((row) => row.owner_id === ownerId);
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? 1_000);
      const ordered = [...ownedRows].sort((a, b) =>
        String(a.payload.id).localeCompare(String(b.payload.id)),
      );
      const page = ordered.slice(offset, offset + limit);
      const contentRange =
        page.length === 0
          ? `*/${ordered.length}`
          : `${offset}-${offset + page.length - 1}/${ordered.length}`;
      return new Response(JSON.stringify(page), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Content-Range': contentRange },
      });
    }

    if (pathname.endsWith('/rpc/kavora_replace_thread_records')) {
      if (options.failWrite) return Response.json({ code: 'injected_failure' }, { status: 500 });
      const payload = JSON.parse(String(init?.body ?? '{}')) as {
        p_owner_id: string;
        p_scope_key: string;
        p_expected_revision: number;
        p_threads: Record<string, unknown>[];
        p_messages: Record<string, unknown>[];
      };
      const revision = revisions.get(payload.p_scope_key) ?? 0;
      if (payload.p_expected_revision !== revision) {
        return Response.json({ code: '40001' }, { status: 400 });
      }
      for (const tableName of Object.keys(rows) as TableName[]) {
        rows[tableName] = rows[tableName].filter((row) => row.owner_id !== payload.p_owner_id);
      }
      rows.kavora_threads.push(
        ...payload.p_threads.map((record) => ({ owner_id: payload.p_owner_id, payload: record })),
      );
      rows.kavora_messages.push(
        ...payload.p_messages.map((record) => ({ owner_id: payload.p_owner_id, payload: record })),
      );
      revisions.set(payload.p_scope_key, revision + 1);
      return Response.json(revision + 1);
    }

    return Response.json({ code: 'not_found' }, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { rows, fetchMock };
}

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE_URL);
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', TEST_SERVICE_KEY);
  vi.stubEnv('KAVORA_OWNER_SECRET', 'agent2-postgrest-owner-test-secret');
  resetDatabase();
  resetDbRateLimiters();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetDatabase();
  resetDbRateLimiters();
});

describe('durable thread repository adapter', () => {
  it('returns 503 when a mutation cannot be persisted', async () => {
    mockPostgrest({ failWrite: true });

    const response = await createThread(
      jsonRequest(`${SUPABASE_URL}/api/threads`, 'POST', { title: 'Must not report success' }),
    );

    expect(response.status).toBe(503);
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('PERSISTENCE_UNAVAILABLE');
    expect(body.error.message).not.toContain(TEST_SERVICE_KEY);
  });

  it('rejects oversized thread bodies with 413 before parsing', async () => {
    const threadResponse = await createThread(
      new Request(`${SUPABASE_URL}/api/threads`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(MAX_THREAD_REQUEST_BYTES + 1),
        },
        body: '{}',
      }),
    );
    const updateResponse = await updateThread(
      new Request(`${SUPABASE_URL}/api/threads/oversized`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          'content-length': String(MAX_THREAD_REQUEST_BYTES + 1),
        },
        body: '{}',
      }),
      { params: { id: 'oversized' } },
    );
    expect(threadResponse.status).toBe(413);
    expect(updateResponse.status).toBe(413);
  });

  it('isolates PostgREST snapshots by the signed request owner', async () => {
    const storage = mockPostgrest();
    const ownerAResponse = await createThread(
      jsonRequest(`${SUPABASE_URL}/api/threads`, 'POST', { title: 'Owner A durable thread' }),
    );
    const ownerBResponse = await createThread(
      jsonRequest(`${SUPABASE_URL}/api/threads`, 'POST', {
        title: 'Owner B durable thread',
        ownerId: ownerIdFromResponse(ownerAResponse),
      }),
    );
    expect(ownerAResponse.status).toBe(201);
    expect(ownerBResponse.status).toBe(201);
    const ownerAId = ownerIdFromResponse(ownerAResponse);
    const ownerBId = ownerIdFromResponse(ownerBResponse);
    expect(ownerAId).not.toBe(ownerBId);

    const ownerAPage = await listThreads(
      new Request(`${SUPABASE_URL}/api/threads`, {
        headers: { cookie: cookiePairFromResponse(ownerAResponse) },
      }),
    );
    const ownerBPage = await listThreads(
      new Request(`${SUPABASE_URL}/api/threads`, {
        headers: { cookie: cookiePairFromResponse(ownerBResponse) },
      }),
    );
    const ownerAItems = (await ownerAPage.json()) as { items: Array<{ title: string }> };
    const ownerBItems = (await ownerBPage.json()) as { items: Array<{ title: string }> };
    expect(ownerAItems.items.map((item) => item.title)).toEqual(['Owner A durable thread']);
    expect(ownerBItems.items.map((item) => item.title)).toEqual(['Owner B durable thread']);
    expect(storage.rows.kavora_threads.map((row) => row.owner_id).sort()).toEqual(
      [ownerAId, ownerBId].sort(),
    );
  });

  it('reloads persisted threads and messages into a fresh repository', async () => {
    mockPostgrest();
    const created = await createThread(
      jsonRequest(`${SUPABASE_URL}/api/threads`, 'POST', {
        title: 'Durable conversation',
        messages: [
          {
            role: 'assistant',
            content: 'The stored answer.',
          },
        ],
      }),
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      thread: { id: string };
    };

    // Each API request initializes a new ServerDatabase from the mocked
    // PostgREST records instead of depending on the previous process instance.
    const ownerCookie = cookiePairFromResponse(created);
    const detailResponse = await listThreads(
      new Request(`${SUPABASE_URL}/api/threads`, { headers: { cookie: ownerCookie } }),
    );
    expect(detailResponse.status).toBe(200);
    const page = (await detailResponse.json()) as {
      items: Array<{ id: string; title: string; messageCount: number }>;
    };
    expect(page.items).toContainEqual(
      expect.objectContaining({
        id: createdBody.thread.id,
        title: 'Durable conversation',
        messageCount: 1,
      }),
    );

    const ownerId = ownerIdFromResponse(created);
    const freshRepository = await getDatabaseForRequest(ownerId);
    const detail = freshRepository.getThreadDetail(ownerId, createdBody.thread.id);
    expect(detail.messages.map((message) => message.content)).toEqual(['The stored answer.']);
  });

  it('reads and appends a thread after the creating request commits it', async () => {
    mockPostgrest();
    const created = await createThread(
      jsonRequest(`${SUPABASE_URL}/api/threads`, 'POST', { title: 'Cross-request append' }),
    );
    const ownerCookie = cookiePairFromResponse(created);
    const body = (await created.json()) as { thread: { id: string; version: number } };

    const appended = await updateThread(
      jsonRequest(
        `${SUPABASE_URL}/api/threads/${body.thread.id}`,
        'PATCH',
        {
          expectedVersion: body.thread.version,
          messages: [{ role: 'assistant', content: 'Persisted after reload.' }],
        },
        ownerCookie,
      ),
      { params: { id: body.thread.id } },
    );

    expect(appended.status).toBe(200);
    const result = (await appended.json()) as { messages: Array<{ content: string }> };
    expect(result.messages.map((message) => message.content)).toEqual(['Persisted after reload.']);
  });
});
