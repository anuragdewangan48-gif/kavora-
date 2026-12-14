// @vitest-environment node
/**
 * Direct upload API spec: signed URL issuance for every accepted kind, upload
 * verification (bytes + bounded processing), and the protected expiry sweep.
 * Supabase Storage/PostgREST are mocked; no real object is written and no
 * provider is called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { POST as signUpload } from '@/app/api/attachments/sign/route';
import { POST as completeUpload } from '@/app/api/attachments/complete/route';
import { GET as runCleanup } from '@/app/api/attachments/cleanup/route';
import { DELETE as deleteUpload } from '@/app/api/attachments/[id]/route';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';

const SUPABASE_URL = 'https://storage.test.supabase.co';
const BUCKET = 'kavora-ephemeral-attachments';
const CRON_SECRET = 'test-cron-secret-value';

const JPEG = await sharp({
  create: { width: 32, height: 24, channels: 3, background: { r: 10, g: 120, b: 200 } },
})
  .jpeg({ quality: 80 })
  .toBuffer();

type Row = {
  id: string;
  owner_id: string;
  object_path: string;
  original_name: string;
  mime_type: string;
  size_bytes: number;
  status: 'pending' | 'uploaded' | 'used';
  client_key?: string;
  created_at: string;
  expires_at: string;
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;

function request(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'http://localhost',
      'x-forwarded-for': `direct-upload-${Math.random()}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

/** In-memory Storage + PostgREST with per-request routing on the real paths. */
function mockSupabase(
  seed: { rows?: Row[]; objects?: Map<string, Buffer>; bucketReady?: boolean } = {},
) {
  const rows = seed.rows ?? [];
  const objects = seed.objects ?? new Map<string, Buffer>();
  const signedPaths: string[] = [];
  const patchedStatuses: string[] = [];
  const deletedPrefixes: string[][] = [];

  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input : input.url,
    );
    const method = (init?.method ?? 'GET').toUpperCase();

    if (
      url.pathname === '/storage/v1/object/upload/sign' ||
      url.pathname.startsWith(`/storage/v1/object/upload/sign/${BUCKET}/`)
    ) {
      const path = decodeURIComponent(url.pathname.split(`${BUCKET}/`)[1] ?? '');
      signedPaths.push(path);
      return Response.json({
        url: `object/upload/sign/${BUCKET}/${encodeURIComponent(path)}?token=signed-${signedPaths.length}&expiresIn=7200`,
      });
    }
    if (url.pathname.startsWith(`/storage/v1/object/info/${BUCKET}/`)) {
      const path = decodeURIComponent(url.pathname.split(`${BUCKET}/`)[1] ?? '');
      const object = objects.get(path);
      if (!object) return new Response('not found', { status: 404 });
      return Response.json({ size: object.length, mimetype: 'image/jpeg' });
    }
    if (url.pathname.startsWith(`/storage/v1/object/authenticated/${BUCKET}/`)) {
      const path = decodeURIComponent(url.pathname.split(`${BUCKET}/`)[1] ?? '');
      const object = objects.get(path);
      if (!object) return new Response('not found', { status: 404 });
      return new Response(new Uint8Array(object), {
        headers: { 'content-length': String(object.length) },
      });
    }
    if (url.pathname === `/storage/v1/object/${BUCKET}` && method === 'DELETE') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { prefixes?: string[] };
      const prefixes = body.prefixes ?? [];
      deletedPrefixes.push(prefixes);
      for (const prefix of prefixes) objects.delete(prefix);
      return Response.json(prefixes.map((name) => ({ name, bucket_id: BUCKET })));
    }
    if (
      url.pathname === '/rest/v1/rpc/kavora_ephemeral_attachment_bucket_ready' &&
      method === 'POST'
    ) {
      return Response.json(seed.bucketReady ?? true);
    }
    if (url.pathname === '/rest/v1/rpc/kavora_expired_attachments' && method === 'POST') {
      // Mirrors the migration's service_role-only sweep: expired rows only,
      // ordered oldest-first and bounded by batch_size.
      const body = JSON.parse(String(init?.body ?? '{}')) as { batch_size?: number };
      const limit = Math.max(1, Math.min(500, Math.trunc(body.batch_size ?? 100)));
      const now = Date.now();
      return Response.json(
        rows
          .filter((row) => Date.parse(row.expires_at) < now)
          .sort((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at))
          .slice(0, limit)
          .map((row) => ({ id: row.id, object_path: row.object_path })),
      );
    }
    if (url.pathname === '/rest/v1/kavora_ephemeral_attachments') {
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Row[];
        rows.push(...body);
        return Response.json(body);
      }
      if (method === 'GET') {
        const id = url.searchParams.get('id');
        const owner = url.searchParams.get('owner_id')?.replace(/^eq\./, '');
        const inList = id?.startsWith('in.(')
          ? id
              .slice(4, -1)
              .split(',')
              .map((value) => decodeURIComponent(value))
          : null;
        const expiry = url.searchParams.get('expires_at');
        const matched = rows.filter(
          (row) =>
            (!owner || row.owner_id === owner) &&
            (!id || (inList ? inList.includes(row.id) : id === `eq.${row.id}`)) &&
            (!expiry || Date.parse(row.expires_at) < Date.parse(expiry.replace(/^lt\./, ''))),
        );
        return Response.json(matched);
      }
      if (method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { status?: string };
        if (body.status) patchedStatuses.push(body.status);
        return new Response(null, { status: 204 });
      }
      if (method === 'DELETE') {
        return Response.json([]);
      }
    }
    return new Response('unexpected request', { status: 500 });
  });

  return { fetchMock, rows, objects, signedPaths, patchedStatuses, deletedPrefixes };
}

beforeEach(() => {
  resetRateLimitStore();
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE_URL);
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-only-service-key');
  vi.stubEnv('CRON_SECRET', CRON_SECRET);
  vi.stubEnv('KAVORA_OWNER_SECRET', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('POST /api/attachments/sign', () => {
  it('issues a path-bound guest upload URL without Supabase Auth and stores owner-scoped metadata', async () => {
    const supabase = mockSupabase();
    vi.stubGlobal('fetch', supabase.fetchMock);
    const response = await signUpload(
      request('/api/attachments/sign', {
        files: [{ name: '../../etc/passwd.jpg', size: 2048, type: 'image/jpeg' }],
      }),
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      uploads: Array<{ id: string; objectPath: string; signedUrl: string; token: string }>;
    };
    expect(payload.uploads).toHaveLength(1);
    const upload = payload.uploads[0]!;
    expect(upload.id).toMatch(UUID);
    // The path is server-generated: owner-scoped, opaque, no traversal.
    expect(upload.objectPath).toBe(
      `owners/dev-owner-00000000-0000-0000-0000-000000000000/${upload.id}.jpg`,
    );
    expect(upload.objectPath).not.toContain('..');
    expect(upload.objectPath).not.toContain('passwd');
    expect(upload.objectPath).not.toContain('/etc/');
    expect(upload.token).toMatch(/^signed-/);
    const signedUrl = new URL(upload.signedUrl);
    expect(signedUrl.origin).toBe(SUPABASE_URL);
    const signedObjectKey = signedUrl.pathname.slice(
      `/storage/v1/object/upload/sign/${BUCKET}/`.length,
    );
    expect(decodeURIComponent(signedObjectKey)).toBe(upload.objectPath);
    expect(signedUrl.searchParams.get('token')).toBe(upload.token);
    expect(signedUrl.searchParams.get('expiresIn')).toBe('7200');
    expect(JSON.stringify(payload)).not.toContain('test-only-service-key');
    expect(supabase.rows.at(-1)).toMatchObject({
      id: upload.id,
      object_path: upload.objectPath,
      original_name: 'passwd.jpg',
      mime_type: 'image/jpeg',
      size_bytes: 2048,
      status: 'pending',
    });
    // The owner cookie is attached to the response.
    expect(response.headers.get('set-cookie')).toContain('kavora_owner=');
  });

  it('issues a fresh signed URL for a pending retry without creating another record', async () => {
    const supabase = mockSupabase();
    vi.stubGlobal('fetch', supabase.fetchMock);
    const body = {
      files: [
        {
          name: 'retry.jpg',
          size: JPEG.length,
          type: 'image/jpeg',
          uploadKey: 'retry-key-123',
        },
      ],
    };

    const first = await signUpload(request('/api/attachments/sign', body));
    const firstPayload = (await first.json()) as {
      uploads: Array<{ id: string; objectPath: string; signedUrl: string; token: string }>;
    };
    const ownerCookie = first.headers.get('set-cookie')?.split(';', 1)[0];
    expect(ownerCookie).toMatch(/^kavora_owner=/);

    const retry = await signUpload(
      request('/api/attachments/sign', body, { cookie: ownerCookie! }),
    );
    const retryPayload = (await retry.json()) as {
      uploads: Array<{ id: string; objectPath: string; signedUrl: string; token: string }>;
    };
    const original = firstPayload.uploads[0]!;
    const renewed = retryPayload.uploads[0]!;

    expect(retry.status).toBe(200);
    expect(supabase.rows).toHaveLength(1);
    expect(renewed.id).toBe(original.id);
    expect(renewed.objectPath).toBe(original.objectPath);
    expect(renewed.signedUrl).not.toBe(original.signedUrl);
    expect(renewed.token).not.toBe(original.token);
    expect(new URL(renewed.signedUrl).pathname).toContain('/storage/v1/object/upload/sign/');
    expect(new URL(renewed.signedUrl).searchParams.get('token')).toBe(renewed.token);
  });

  it('preserves an already-uploaded object when an idempotent retry arrives', async () => {
    const owner = 'dev-owner-00000000-0000-0000-0000-000000000000';
    const id = 'a1b2c3d4-0000-4000-8000-0000000000c1';
    const objectPath = `owners/${owner}/${id}.jpg`;
    const row: Row = {
      id,
      owner_id: owner,
      object_path: objectPath,
      original_name: 'retry.jpg',
      mime_type: 'image/jpeg',
      size_bytes: JPEG.length,
      status: 'uploaded',
      client_key: 'retry-key-123',
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    };
    const supabase = mockSupabase({ rows: [row], objects: new Map([[objectPath, JPEG]]) });
    vi.stubGlobal('fetch', supabase.fetchMock);

    const response = await signUpload(
      request('/api/attachments/sign', {
        files: [
          {
            name: row.original_name,
            size: row.size_bytes,
            type: row.mime_type,
            uploadKey: row.client_key,
          },
        ],
      }),
    );
    const payload = (await response.json()) as {
      uploads: Array<{
        id: string;
        objectPath: string;
        alreadyUploaded?: boolean;
        signedUrl?: string;
        token?: string;
      }>;
    };

    expect(response.status).toBe(200);
    expect(payload.uploads[0]).toMatchObject({ id, objectPath, alreadyUploaded: true });
    expect(payload.uploads[0]?.signedUrl).toBeUndefined();
    expect(payload.uploads[0]?.token).toBeUndefined();
    expect(supabase.objects.get(objectPath)).toEqual(JPEG);
    expect(supabase.deletedPrefixes).toEqual([]);
    expect(supabase.signedPaths).toEqual([]);
  });

  it('never accepts a client-supplied object path', async () => {
    const supabase = mockSupabase();
    vi.stubGlobal('fetch', supabase.fetchMock);
    const response = await signUpload(
      request('/api/attachments/sign', {
        files: [
          {
            name: 'photo.jpg',
            size: 1024,
            type: 'image/jpeg',
            objectPath: 'owners/someone-else/steal.jpg',
            path: '../secret.png',
          },
        ],
      }),
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as { uploads: Array<{ objectPath: string }> };
    expect(payload.uploads[0]!.objectPath).toMatch(
      /^owners\/dev-owner-00000000-0000-0000-0000-000000000000\/[0-9a-f-]{36}\.jpg$/,
    );
    expect(supabase.signedPaths[0]).toBe(payload.uploads[0]!.objectPath);
  });

  it('rejects an 11th photo with a clear message instead of dropping it', async () => {
    const supabase = mockSupabase();
    vi.stubGlobal('fetch', supabase.fetchMock);
    const response = await signUpload(
      request('/api/attachments/sign', {
        files: Array.from({ length: 11 }, (_, index) => ({
          name: `photo-${index}.jpg`,
          size: 1024,
          type: 'image/jpeg',
        })),
      }),
    );
    expect(response.status).toBe(400);
    const payload = (await response.json()) as { error: { code: string; message: string } };
    expect(payload.error.code).toBe('TOO_MANY_IMAGES');
    expect(payload.error.message).toContain('Attach up to 10 photos per message');
    expect(supabase.rows).toHaveLength(0);
  });

  it('signs documents but still rejects disallowed MIME types', async () => {
    const supabase = mockSupabase();
    vi.stubGlobal('fetch', supabase.fetchMock);
    // PDFs are first-class multimodal attachments now.
    const pdf = await signUpload(
      request('/api/attachments/sign', {
        files: [{ name: 'doc.pdf', size: 1024, type: 'application/pdf' }],
      }),
    );
    expect(pdf.status).toBe(200);

    // SVG (and other actively dangerous types) remain refused everywhere.
    const svg = await signUpload(
      request('/api/attachments/sign', {
        files: [{ name: 'vector.svg', size: 1024, type: 'image/svg+xml' }],
      }),
    );
    expect(svg.status).toBe(400);
    expect(supabase.rows).toHaveLength(1);
    expect(supabase.rows[0]).toMatchObject({
      original_name: 'doc.pdf',
      mime_type: 'application/pdf',
    });
  });

  it('rejects a cross-origin request before touching Storage', async () => {
    const supabase = mockSupabase();
    vi.stubGlobal('fetch', supabase.fetchMock);
    const response = await signUpload(
      request(
        '/api/attachments/sign',
        { files: [{ name: 'photo.jpg', size: 1024, type: 'image/jpeg' }] },
        { origin: 'https://evil.example.com' },
      ),
    );
    expect(response.status).toBe(403);
    expect(supabase.rows).toHaveLength(0);
  });

  it('fails closed when the private bucket was never provisioned', async () => {
    const supabase = mockSupabase({ bucketReady: false });
    vi.stubGlobal('fetch', supabase.fetchMock);
    const response = await signUpload(
      request('/api/attachments/sign', {
        files: [{ name: 'photo.jpg', size: JPEG.length, type: 'image/jpeg' }],
      }),
    );
    expect(response.status).toBe(503);
    // No upload URL for a bucket that does not exist, and no metadata row.
    expect(supabase.signedPaths).toEqual([]);
    expect(supabase.rows).toEqual([]);
  });

  it('fails closed when Supabase Storage is not configured', async () => {
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
    const supabase = mockSupabase();
    vi.stubGlobal('fetch', supabase.fetchMock);
    const response = await signUpload(
      request('/api/attachments/sign', {
        files: [{ name: 'photo.jpg', size: 1024, type: 'image/jpeg' }],
      }),
    );
    expect(response.status).toBe(503);
  });
});

describe('POST /api/attachments/complete', () => {
  function seededRow(overrides: Partial<Row> = {}): Row {
    const id = 'a1b2c3d4-0000-4000-8000-000000000001';
    const owner = 'dev-owner-00000000-0000-0000-0000-000000000000';
    return {
      id,
      owner_id: owner,
      object_path: `owners/${owner}/${id}.jpg`,
      original_name: 'photo-1.jpg',
      mime_type: 'image/jpeg',
      size_bytes: JPEG.length,
      status: 'pending',
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      ...overrides,
    };
  }

  it('verifies the stored object and marks the upload ready', async () => {
    const row = seededRow();
    const supabase = mockSupabase({ rows: [row], objects: new Map([[row.object_path, JPEG]]) });
    vi.stubGlobal('fetch', supabase.fetchMock);
    const response = await completeUpload(request('/api/attachments/complete', { id: row.id }));
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      attachments: Array<{
        id: string;
        name: string;
        mimeType: string;
        size: number;
        kind: string;
        processingStatus: string;
        meta?: Record<string, unknown>;
      }>;
    };
    expect(payload.attachments).toHaveLength(1);
    expect(payload.attachments[0]).toMatchObject({
      id: row.id,
      name: 'photo-1.jpg',
      mimeType: 'image/jpeg',
      size: JPEG.length,
      kind: 'image',
      // The bounded processing pass runs inline and reports its outcome.
      processingStatus: 'ready',
    });
    // Images carry no text/meta at complete time — they are normalized per
    // provider during chat hydration, not here.
    expect(payload.attachments[0]?.meta).toBeUndefined();
    expect(supabase.patchedStatuses).toEqual(['uploaded']);
  });

  it('rejects a cross-owner completion as not found', async () => {
    const row = seededRow({ owner_id: '22222222-2222-4222-8222-222222222222' });
    row.object_path = `owners/${row.owner_id}/${row.id}.jpg`;
    const supabase = mockSupabase({ rows: [row], objects: new Map([[row.object_path, JPEG]]) });
    vi.stubGlobal('fetch', supabase.fetchMock);
    const response = await completeUpload(request('/api/attachments/complete', { id: row.id }));
    expect(response.status).toBe(404);
    expect(supabase.patchedStatuses).toEqual([]);
  });

  it('rejects an expired upload', async () => {
    const row = seededRow({ expires_at: new Date(Date.now() - 1_000).toISOString() });
    const supabase = mockSupabase({ rows: [row], objects: new Map([[row.object_path, JPEG]]) });
    vi.stubGlobal('fetch', supabase.fetchMock);
    const response = await completeUpload(request('/api/attachments/complete', { id: row.id }));
    expect(response.status).toBe(410);
  });

  it('rejects an object whose stored size differs from the declared size', async () => {
    const row = seededRow({ size_bytes: JPEG.length + 10 });
    const supabase = mockSupabase({ rows: [row], objects: new Map([[row.object_path, JPEG]]) });
    vi.stubGlobal('fetch', supabase.fetchMock);
    const response = await completeUpload(request('/api/attachments/complete', { id: row.id }));
    expect(response.status).toBe(409);
    expect(supabase.patchedStatuses).toEqual([]);
  });

  it('rejects a stored object whose bytes are not an allowed image', async () => {
    const row = seededRow({ size_bytes: JPEG.length, mime_type: 'image/jpeg' });
    // A PNG is allowed; a text file with the same length is not.
    const text = Buffer.alloc(JPEG.length, 61);
    const supabase = mockSupabase({ rows: [row], objects: new Map([[row.object_path, text]]) });
    vi.stubGlobal('fetch', supabase.fetchMock);
    const response = await completeUpload(request('/api/attachments/complete', { id: row.id }));
    expect(response.status).toBe(400);
    expect(supabase.patchedStatuses).toEqual([]);
  });

  it('rejects a malformed reference', async () => {
    const supabase = mockSupabase();
    vi.stubGlobal('fetch', supabase.fetchMock);
    const response = await completeUpload(
      request('/api/attachments/complete', { id: 'owners/x/y.jpg' }),
    );
    expect(response.status).toBe(400);
  });
});

describe('DELETE /api/attachments/[id]', () => {
  const OWNER = 'dev-owner-00000000-0000-0000-0000-000000000000';

  function deleteRequest(id: string, headers: Record<string, string> = {}): Request {
    return new Request(`http://localhost/api/attachments/${id}`, {
      method: 'DELETE',
      headers: {
        origin: 'http://localhost',
        'x-forwarded-for': `attachment-delete-${Math.random()}`,
        ...headers,
      },
    });
  }

  function rowFor(overrides: Partial<Row> = {}): Row {
    const id = 'a1b2c3d4-0000-4000-8000-0000000000d1';
    return {
      id,
      owner_id: OWNER,
      object_path: `owners/${OWNER}/${id}.jpg`,
      original_name: 'photo-1.jpg',
      mime_type: 'image/jpeg',
      size_bytes: JPEG.length,
      status: 'uploaded',
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      ...overrides,
    };
  }

  it('removes the Storage object first, then the metadata row', async () => {
    const row = rowFor();
    const supabase = mockSupabase({ rows: [row], objects: new Map([[row.object_path, JPEG]]) });
    vi.stubGlobal('fetch', supabase.fetchMock);

    const response = await deleteUpload(deleteRequest(row.id), { params: { id: row.id } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    // Object gone before the row: a failure in between keeps the row retryable.
    expect(supabase.deletedPrefixes).toEqual([[row.object_path]]);
    expect(supabase.objects.has(row.object_path)).toBe(false);
    expect(response.headers.get('set-cookie')).toContain('kavora_owner=');
  });

  it('answers foreign and unknown ids exactly alike (404)', async () => {
    const foreign = rowFor({ owner_id: '22222222-2222-4222-8222-222222222222' });
    foreign.object_path = `owners/${foreign.owner_id}/${foreign.id}.jpg`;
    const supabase = mockSupabase({
      rows: [foreign],
      objects: new Map([[foreign.object_path, JPEG]]),
    });
    vi.stubGlobal('fetch', supabase.fetchMock);

    const foreignResponse = await deleteUpload(deleteRequest(foreign.id), {
      params: { id: foreign.id },
    });
    expect(foreignResponse.status).toBe(404);
    expect((await foreignResponse.json()).error.code).toBe('ATTACHMENT_NOT_FOUND');

    const unknownId = 'a1b2c3d4-0000-4000-8000-0000000000ff';
    const unknownResponse = await deleteUpload(deleteRequest(unknownId), {
      params: { id: unknownId },
    });
    expect(unknownResponse.status).toBe(404);
    expect((await unknownResponse.json()).error.code).toBe('ATTACHMENT_NOT_FOUND');
    // Nothing was touched for either.
    expect(supabase.deletedPrefixes).toEqual([]);
    expect(supabase.objects.size).toBe(1);
  });

  it('rejects malformed ids and cross-origin requests', async () => {
    const supabase = mockSupabase();
    vi.stubGlobal('fetch', supabase.fetchMock);
    const malformed = await deleteUpload(deleteRequest('owners/x/y.jpg'), {
      params: { id: 'owners/x/y.jpg' },
    });
    expect(malformed.status).toBe(400);
    const crossOrigin = await deleteUpload(
      deleteRequest('a1b2c3d4-0000-4000-8000-0000000000e1', {
        origin: 'https://evil.example.com',
      }),
      { params: { id: 'a1b2c3d4-0000-4000-8000-0000000000e1' } },
    );
    expect(crossOrigin.status).toBe(403);
    expect(supabase.deletedPrefixes).toEqual([]);
  });
});

describe('GET /api/attachments/cleanup', () => {
  function cleanupRequest(secret?: string): Request {
    return new Request('http://localhost/api/attachments/cleanup', {
      method: 'GET',
      headers: secret ? { authorization: `Bearer ${secret}` } : {},
    });
  }

  it('requires the cron secret and has no public access', async () => {
    const supabase = mockSupabase();
    vi.stubGlobal('fetch', supabase.fetchMock);
    expect((await runCleanup(cleanupRequest())).status).toBe(401);
    expect((await runCleanup(cleanupRequest('wrong-secret'))).status).toBe(401);
    expect(supabase.deletedPrefixes).toEqual([]);
  });

  it('deletes expired objects and then their metadata rows', async () => {
    const owner = 'dev-owner-00000000-0000-0000-0000-000000000000';
    const expired: Row = {
      id: 'a1b2c3d4-0000-4000-8000-0000000000aa',
      owner_id: owner,
      object_path: `owners/${owner}/a1b2c3d4-0000-4000-8000-0000000000aa.jpg`,
      original_name: 'old.jpg',
      mime_type: 'image/jpeg',
      size_bytes: JPEG.length,
      status: 'used',
      created_at: new Date(Date.now() - 48 * 3_600_000).toISOString(),
      expires_at: new Date(Date.now() - 24 * 3_600_000).toISOString(),
    };
    const live: Row = { ...expired, id: 'a1b2c3d4-0000-4000-8000-0000000000bb' };
    live.object_path = `owners/${owner}/${live.id}.jpg`;
    live.expires_at = new Date(Date.now() + 3_600_000).toISOString();
    const supabase = mockSupabase({
      rows: [expired, live],
      objects: new Map([
        [expired.object_path, JPEG],
        [live.object_path, JPEG],
      ]),
    });
    vi.stubGlobal('fetch', supabase.fetchMock);

    const response = await runCleanup(cleanupRequest(CRON_SECRET));
    expect(response.status).toBe(200);
    const payload = (await response.json()) as { deletedObjects: number; failures: string[] };
    expect(payload.deletedObjects).toBe(1);
    expect(payload.failures).toEqual([]);
    expect(supabase.deletedPrefixes).toEqual([[expired.object_path]]);
    expect(supabase.objects.has(expired.object_path)).toBe(false);
    // The unexpired object is never touched.
    expect(supabase.objects.has(live.object_path)).toBe(true);
  });
});
