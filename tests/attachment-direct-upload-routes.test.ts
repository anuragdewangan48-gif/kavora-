// @vitest-environment node
/**
 * Direct photo upload API spec: signed URL issuance, upload verification, and
 * the protected expiry sweep. Supabase Storage/PostgREST are mocked; no real
 * object is written and no provider is called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { POST as signUpload } from '@/app/api/attachments/sign/route';
import { POST as completeUpload } from '@/app/api/attachments/complete/route';
import { GET as runCleanup } from '@/app/api/attachments/cleanup/route';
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
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.pathname === '/storage/v1/object/upload/sign' || url.pathname.startsWith(`/storage/v1/object/upload/sign/${BUCKET}/`)) {
      const path = decodeURIComponent(url.pathname.split(`${BUCKET}/`)[1] ?? '');
      signedPaths.push(path);
      return Response.json({
        url: `/storage/v1/object/upload/sign/${BUCKET}/${encodeURIComponent(path)}?token=signed-${signedPaths.length}`,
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
    if (url.pathname === '/rest/v1/rpc/kavora_ephemeral_attachment_bucket_ready' && method === 'POST') {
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
          ? id.slice(4, -1).split(',').map((value) => decodeURIComponent(value))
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
  it('issues a path-bound signed URL under the caller owner and stores metadata', async () => {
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
    expect(upload.objectPath).toBe(`owners/dev-owner-00000000-0000-0000-0000-000000000000/${upload.id}.jpg`);
    expect(upload.objectPath).not.toContain('..');
    expect(upload.objectPath).not.toContain('passwd');
    expect(upload.objectPath).not.toContain('/etc/');
    expect(upload.token).toMatch(/^signed-/);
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

  it('rejects non-image and disallowed MIME types', async () => {
    const supabase = mockSupabase();
    vi.stubGlobal('fetch', supabase.fetchMock);
    const pdf = await signUpload(
      request('/api/attachments/sign', {
        files: [{ name: 'doc.pdf', size: 1024, type: 'application/pdf' }],
      }),
    );
    expect(pdf.status).toBe(400);

    const svg = await signUpload(
      request('/api/attachments/sign', {
        files: [{ name: 'vector.svg', size: 1024, type: 'image/svg+xml' }],
      }),
    );
    expect(svg.status).toBe(400);
    expect(supabase.rows).toHaveLength(0);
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
      attachments: Array<{ id: string; name: string; mimeType: string; size: number }>;
    };
    expect(payload.attachments).toEqual([
      { id: row.id, name: 'photo-1.jpg', mimeType: 'image/jpeg', size: JPEG.length },
    ]);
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
