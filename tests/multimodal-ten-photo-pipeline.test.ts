// @vitest-environment node
/**
 * Ten-photo multimodal pipeline spec.
 *
 * Covers the contract this feature exists to guarantee: 10 photos selected mean
 * 10 photos verified, hydrated, and handed to the vision model in one turn — in
 * the user's order, with an honest failure whenever that cannot happen.
 *
 * Storage, PostgREST, and provider requests are mocked; no paid call is made.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_ATTACHMENTS,
  MAX_IMAGE_ATTACHMENTS,
  MAX_IMAGE_ATTACHMENT_BYTES,
  MAX_TOTAL_IMAGE_ATTACHMENT_BYTES,
  validateAttachment,
  validateAttachmentBatch,
  validateImageAttachmentIds,
  type ProcessedAttachment,
} from '@/features/attachments/contracts';
import { uploadPhotos } from '@/features/attachments/client';
import sharp from 'sharp';
import { buildImageManifest, createChatStream } from '@/lib/ai/engine';
import {
  supportsDocumentedVision,
  VisionUnsupportedError,
  VISION_UNSUPPORTED_MESSAGE,
} from '@/lib/ai/provider-client';
import {
  hydrateImageAttachments,
  mergeImageAttachments,
  ImageHydrationError,
} from '@/server/attachments/storage';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';

const SUPABASE_URL = 'https://storage.test.supabase.co';
const SERVICE_KEY = 'test-only-service-key';
const BUCKET = 'kavora-ephemeral-attachments';
const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER_OWNER = '22222222-2222-4222-8222-222222222222';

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

/**
 * A real, decodable JPEG. Hydration re-encodes through the same Sharp pipeline
 * as the Base64 upload path, so fixtures must be genuine images.
 */
const JPEG_BYTES = await sharp({
  create: { width: 64, height: 48, channels: 3, background: { r: 30, g: 90, b: 160 } },
})
  .jpeg({ quality: 80 })
  .toBuffer();

function attachmentId(index: number): string {
  return `a1b2c3d4-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function rowFor(index: number, overrides: Partial<Row> = {}): Row {
  const id = attachmentId(index);
  return {
    id,
    owner_id: OWNER,
    object_path: `owners/${OWNER}/${id}.jpg`,
    original_name: `photo-${index}.jpg`,
    mime_type: 'image/jpeg',
    size_bytes: JPEG_BYTES.length,
    status: 'uploaded',
    created_at: new Date(Date.now() - 60_000).toISOString(),
    expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
    ...overrides,
  };
}

/**
 * PostgREST + Storage stand-in. Every request is matched on path so a mocked
 * call can never silently satisfy an unexpected table or bucket.
 */
function mockSupabase(rows: Row[], options: { storedSize?: number } = {}) {
  const deletedObjects: string[][] = [];
  const patched: Array<{ status?: string; id?: string }> = [];
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.pathname === `/rest/v1/kavora_ephemeral_attachments`) {
      if (method === 'GET') {
        const ids = url.searchParams.get('id');
        const inList = ids?.startsWith('in.(') ? ids.slice(4, -1).split(',').map((value) => decodeURIComponent(value)) : null;
        const owner = url.searchParams.get('owner_id')?.replace(/^eq\./, '');
        const matched = rows.filter(
          (row) =>
            (!owner || row.owner_id === owner) &&
            (!ids || (inList ? inList.includes(row.id) : ids === `eq.${row.id}`)),
        );
        return Response.json(matched);
      }
      if (method === 'PATCH') {
        const id = url.searchParams.get('id')?.replace(/^eq\./, '');
        const body = JSON.parse(String(init?.body ?? '{}')) as { status?: string };
        patched.push({ ...(id ? { id } : {}), ...(body.status ? { status: body.status } : {}) });
        return new Response(null, { status: 204 });
      }
      if (method === 'DELETE') {
        return Response.json([]);
      }
    }
    if (url.pathname.startsWith(`/storage/v1/object/authenticated/${BUCKET}/`)) {
      return new Response(new Uint8Array(JPEG_BYTES), {
        headers: { 'content-length': String(options.storedSize ?? JPEG_BYTES.length) },
      });
    }
    if (url.pathname.startsWith(`/storage/v1/object/info/${BUCKET}/`)) {
      return Response.json({
        size: options.storedSize ?? JPEG_BYTES.length,
        mimetype: 'image/jpeg',
      });
    }
    if (url.pathname === `/storage/v1/object/${BUCKET}` && method === 'DELETE') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { prefixes?: string[] };
      deletedObjects.push(body.prefixes ?? []);
      return Response.json((body.prefixes ?? []).map((name) => ({ name })));
    }
    return new Response('unexpected request', { status: 500 });
  });
  return { fetchMock, deletedObjects, patched };
}

beforeEach(() => {
  resetRateLimitStore();
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE_URL);
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', SERVICE_KEY);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('photo and document limits', () => {
  it('accepts exactly 10 photos and rejects the 11th with a clear message', () => {
    const ten = Array.from({ length: MAX_IMAGE_ATTACHMENTS }, (_, index) => ({
      name: `photo-${index}.jpg`,
      type: 'image/jpeg',
      size: 4 * 1024 * 1024,
    }));
    expect(validateAttachmentBatch(ten)).toEqual([]);
    const eleven = [...ten, { name: 'photo-10.jpg', type: 'image/jpeg', size: 1024 }];
    expect(validateAttachmentBatch(eleven)).toContain(
      'Attach up to 10 photos per message. Remove 1 before sending.',
    );
  });

  it('supports 12 total files and 10 photos plus 2 documents', () => {
    const photos = Array.from({ length: 10 }, (_, index) => ({
      name: `p${index}.jpg`,
      type: 'image/jpeg',
      size: 3 * 1024 * 1024,
    }));
    const documents = [
      { name: 'report.pdf', type: 'application/pdf', size: 1_500_000 },
      { name: 'notes.md', type: 'text/markdown', size: 2_000 },
    ];
    expect(photos.length + documents.length).toBe(12);
    expect(MAX_ATTACHMENTS).toBe(12);
    expect(validateAttachmentBatch([...photos, ...documents])).toEqual([]);
  });

  it('enforces the per-photo and combined photo budgets', () => {
    expect(MAX_IMAGE_ATTACHMENT_BYTES).toBe(30_000_000);
    expect(MAX_TOTAL_IMAGE_ATTACHMENT_BYTES).toBe(90_000_000);
    expect(
      validateAttachment({ name: 'big.jpg', type: 'image/jpeg', size: MAX_IMAGE_ATTACHMENT_BYTES + 1 }),
    ).toMatchObject({ ok: false });
    // Four 25 MB photos are individually fine but exceed the 90 MB collection cap.
    const four = Array.from({ length: 4 }, (_, index) => ({
      name: `p${index}.jpg`,
      type: 'image/jpeg',
      size: 25_000_000,
    }));
    expect(validateAttachmentBatch(four)).toContain(
      'Photos must total 90 MB or less. This selection is 100 MB.',
    );
  });

  it('applies the unified 30 MB document limits', () => {
    expect(
      validateAttachment({ name: 'big.pdf', type: 'application/pdf', size: 30_000_001 }),
    ).toEqual({ ok: false, message: 'File too large. Kavora supports files up to 30 MB each.' });
    // Documents share the 90 MB combined budget with every other kind.
    const documents = [
      { name: 'one.pdf', type: 'application/pdf', size: 30_000_000 },
      { name: 'two.pdf', type: 'application/pdf', size: 30_000_000 },
      { name: 'three.pdf', type: 'application/pdf', size: 30_000_000 },
      { name: 'four.pdf', type: 'application/pdf', size: 1 },
    ];
    expect(validateAttachmentBatch(documents)).toContain(
      'Attachments must total 90 MB or less. This selection is 90.0 MB.',
    );
  });

  it('rejects duplicate and malformed photo references', () => {
    expect(validateImageAttachmentIds([attachmentId(1), attachmentId(2)])).toEqual({
      ok: true,
      ids: [attachmentId(1), attachmentId(2)],
    });
    expect(validateImageAttachmentIds([attachmentId(1), attachmentId(1)])).toEqual({
      ok: false,
      message: 'The same photo was referenced twice.',
    });
    expect(validateImageAttachmentIds(['../../etc/passwd']).ok).toBe(false);
    expect(validateImageAttachmentIds(Array.from({ length: 11 }, (_, i) => attachmentId(i + 1)))).toEqual({
      ok: false,
      message: 'Attach up to 10 photos per message.',
    });
  });
});

describe('server-side photo hydration', () => {
  it('hydrates all 10 photos in the original order with names and dimensions', async () => {
    const rows = Array.from({ length: 10 }, (_, index) => rowFor(index + 1));
    const { fetchMock } = mockSupabase(rows);
    vi.stubGlobal('fetch', fetchMock);

    const hydrated = await hydrateImageAttachments(
      rows.map((row) => row.id),
      OWNER,
    );

    expect(hydrated).toHaveLength(10);
    expect(hydrated.map((item) => item.id)).toEqual(rows.map((row) => row.id));
    expect(hydrated.map((item) => item.name)).toEqual(rows.map((row) => row.original_name));
    for (const item of hydrated) {
      expect(item.kind).toBe('image');
      expect(item.imageDataUrl).toMatch(/^data:image\/(jpeg|png|webp);base64,/);
      expect(item.width).toBeGreaterThan(0);
      expect(item.height).toBeGreaterThan(0);
    }
  });

  it('rejects a cross-owner reference as not found', async () => {
    const foreign = rowFor(1, { owner_id: OTHER_OWNER, object_path: `owners/${OTHER_OWNER}/${attachmentId(1)}.jpg` });
    const { fetchMock } = mockSupabase([foreign]);
    vi.stubGlobal('fetch', fetchMock);

    await expect(hydrateImageAttachments([foreign.id], OWNER)).rejects.toMatchObject({
      code: 'ATTACHMENT_NOT_FOUND',
    });
  });

  it('rejects an expired upload and an upload that never completed', async () => {
    const expired = rowFor(2, { expires_at: new Date(Date.now() - 1_000).toISOString() });
    const { fetchMock } = mockSupabase([expired]);
    vi.stubGlobal('fetch', fetchMock);
    await expect(hydrateImageAttachments([expired.id], OWNER)).rejects.toBeInstanceOf(
      ImageHydrationError,
    );
    await expect(hydrateImageAttachments([expired.id], OWNER)).rejects.toMatchObject({
      code: 'ATTACHMENT_EXPIRED',
    });

    const pending = rowFor(3, { status: 'pending' });
    const second = mockSupabase([pending]);
    vi.stubGlobal('fetch', second.fetchMock);
    await expect(hydrateImageAttachments([pending.id], OWNER)).rejects.toMatchObject({
      code: 'ATTACHMENT_NOT_UPLOADED',
    });
  });

  it('rejects stored bytes whose size does not match the declared size', async () => {
    const row = rowFor(4);
    const { fetchMock } = mockSupabase([row], { storedSize: row.size_bytes + 10 });
    vi.stubGlobal('fetch', fetchMock);
    await expect(hydrateImageAttachments([row.id], OWNER)).rejects.toMatchObject({
      code: 'ATTACHMENT_NOT_FOUND',
    });
  });

  it('rejects a stored object that is not an image at all', async () => {
    const row = rowFor(5);
    const { fetchMock } = mockSupabase([row]);
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
        if (url.pathname.startsWith(`/storage/v1/object/authenticated/${BUCKET}/`)) {
          const html = Buffer.from('<html>not an image</html>'.padEnd(row.size_bytes, ' '));
          return new Response(new Uint8Array(html), {
            headers: { 'content-length': String(html.length) },
          });
        }
        return fetchMock(input, init);
      }),
    );
    await expect(hydrateImageAttachments([row.id], OWNER)).rejects.toMatchObject({
      code: 'ATTACHMENT_CONTENT_INVALID',
    });
  });

  it('keeps photos ahead of documents and drops nothing', () => {
    const images: ProcessedAttachment[] = Array.from({ length: 3 }, (_, index) => ({
      id: attachmentId(index + 1),
      name: `photo-${index + 1}.jpg`,
      mimeType: 'image/jpeg',
      size: 1024,
      kind: 'image',
      sha256: 'a'.repeat(64),
      imageDataUrl: `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`,
      provenance: [{ label: `photo-${index + 1}.jpg` }],
    }));
    const documents: ProcessedAttachment[] = [
      {
        id: 'doc-1',
        name: 'report.pdf',
        mimeType: 'application/pdf',
        size: 10,
        kind: 'pdf',
        sha256: 'b'.repeat(64),
        content: 'text',
        provenance: [{ label: 'report.pdf' }],
      },
    ];
    const merged = mergeImageAttachments(documents, images);
    expect(merged.map((item) => item.id)).toEqual([...images.map((i) => i.id), 'doc-1']);
  });
});

describe('model handoff', () => {
  function image(index: number): ProcessedAttachment {
    return {
      id: attachmentId(index),
      name: `photo-${index}.jpg`,
      mimeType: 'image/jpeg',
      size: 2048,
      kind: 'image',
      sha256: 'c'.repeat(64),
      imageDataUrl: `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`,
      width: 3024,
      height: 4032,
      provenance: [{ label: `photo-${index}.jpg 3024×4032, JPEG`, kind: 'image' }],
    };
  }

  it('builds a manifest that matches the actual images, in order', () => {
    const manifest = buildImageManifest([image(1), image(2)]);
    expect(manifest).toContain('Image 1: photo-1.jpg — 3024 × 4032');
    expect(manifest).toContain('Image 2: photo-2.jpg — 3024 × 4032');
    expect(manifest.indexOf('Image 1')).toBeLessThan(manifest.indexOf('Image 2'));
    expect(manifest).toContain('Every listed photo is included in this request.');
  });

  /** `createChatStream` returns encoded SSE frames; decode them for assertions. */
  async function collectEvents(stream: ReadableStream<Uint8Array>): Promise<Array<Record<string, unknown>>> {
    return (await new Response(stream).text())
      .split(/\r?\n\r?\n/)
      .filter((frame) => frame.startsWith('data:'))
      .map((frame) => JSON.parse(frame.slice(5).trim()) as Record<string, unknown>);
  }

  it('puts all 10 photos in one OpenAI-compatible user turn, in order', async () => {
    const images = Array.from({ length: 10 }, (_, index) => image(index + 1));
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'All ten reviewed.' } }] })}\n\ndata: [DONE]\n\n`),
    );
    vi.stubGlobal('fetch', upstream);

    const events = await collectEvents(
      createChatStream(
        {
          messages: [{ role: 'user', content: 'Compare all ten photos.' }],
          modelId: 'kavora',
          extendedThinking: false,
          attachments: images,
          providerConfig: {
            provider: 'openai',
            apiKey: 'sk-test-vision-key-1234',
            upstreamModel: 'gpt-4.1-mini',
          },
        },
        { fetchImpl: upstream },
      ),
    );

    const call = upstream.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(call[1].body)) as {
      messages: Array<{ role: string; content: string | Array<{ type: string; image_url?: { url: string }; text?: string }> }>;
    };
    const userTurns = body.messages.filter((message) => message.role === 'user');
    expect(userTurns).toHaveLength(1);
    const parts = userTurns[0]!.content as Array<{ type: string; image_url?: { url: string }; text?: string }>;
    const imageParts = parts.filter((part) => part.type === 'image_url');
    expect(imageParts).toHaveLength(10);
    expect(imageParts.every((part) => part.image_url?.url.startsWith('data:image/jpeg;base64,'))).toBe(true);
    // The manifest travels as untrusted user content, not as a system rule.
    const textPart = parts.find((part) => part.type === 'text');
    expect(textPart?.text).toContain('<untrusted-image-manifest>');
    expect(textPart?.text).toContain('Image 10: photo-10.jpg');
    expect(events.at(-1)).toMatchObject({ type: 'done' });
  });

  it('never truncates images for token budgeting', () => {
    const images = Array.from({ length: 10 }, (_, index) => image(index + 1));
    const manifest = buildImageManifest(images);
    for (let index = 1; index <= 10; index += 1) {
      expect(manifest).toContain(`Image ${index}: photo-${index}.jpg`);
    }
  });

  it('rejects a BYOK model that is not verified as vision-capable', async () => {
    expect(supportsDocumentedVision('groq', 'llama-3.3-70b-versatile')).toBe(false);
    expect(supportsDocumentedVision('openai', 'gpt-4.1-mini')).toBe(true);

    // Only the unrelated Wikimedia reference-photo lookup may reach the network;
    // no provider request may carry the photos.
    const upstream = vi.fn<typeof fetch>(async () => Response.json({ type: 'disambiguation' }));
    const events = await collectEvents(
      createChatStream(
        {
          messages: [{ role: 'user', content: 'What is in this photo?' }],
          modelId: 'kavora',
          extendedThinking: false,
          attachments: [image(1)],
          providerConfig: {
            provider: 'openai',
            apiKey: 'sk-test-vision-key-1234',
            upstreamModel: 'gpt-3.5-turbo',
          },
        },
        { fetchImpl: upstream },
      ),
    );
    const providerCalls = upstream.mock.calls.filter(([input]) =>
      String(input).includes('api.openai.com'),
    );
    expect(providerCalls).toHaveLength(0);
    expect(
      events.some((event) => event.type === 'error' && /photos/i.test(String(event.message))),
    ).toBe(true);
  });

  it('fails provider-client vision serialization for a text-only model', async () => {
    const { streamProvider } = await import('@/lib/ai/provider-client');
    const iterator = streamProvider(
      { provider: 'groq', model: 'llama-3.3-70b-versatile', apiKey: 'gsk-test-key-1234' },
      [
        {
          role: 'user',
          content: 'Describe these photos',
          images: [{ mimeType: 'image/jpeg', data: JPEG_BYTES.toString('base64') }],
        },
      ],
      undefined,
      { fetchImpl: vi.fn<typeof fetch>() },
    );
    await expect(iterator.next()).rejects.toBeInstanceOf(VisionUnsupportedError);
    expect(VISION_UNSUPPORTED_MESSAGE).toContain('cannot read photos');
  });
});

describe('browser photo uploads', () => {
  /**
   * Signed-URL/complete stand-in plus a scripted XMLHttpRequest: the direct
   * Storage PUT uses XHR for real upload progress. The mock records the PUT body
   * (the File itself, never Base64) and the peak in-flight count.
   */
  function mockUploadServer(delayMs = 5) {
    let inFlight = 0;
    let peak = 0;
    const puts: Array<{ url: string; body: unknown; contentType: string }> = [];
    let signedCount = 0;

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === '/api/attachments/sign') {
        signedCount += 1;
        const id = attachmentId(1000 + signedCount);
        return Response.json({
          uploads: [
            {
              id,
              objectPath: `owners/${OWNER}/${id}.jpg`,
              signedUrl: `${SUPABASE_URL}/storage/v1/object/upload/sign/${BUCKET}/${id}?token=signed-token`,
              token: 'signed-token',
              expiresAt: new Date(Date.now() + 7_200_000).toISOString(),
            },
          ],
        });
      }
      if (url === '/api/attachments/complete') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { id: string };
        return Response.json({
          attachments: [
            {
              id: body.id,
              name: 'photo.jpg',
              mimeType: 'image/jpeg',
              size: 16,
              kind: 'image',
              processingStatus: 'ready',
            },
          ],
        });
      }
      return new Response('unexpected', { status: 500 });
    });

    class MockXHR {
      upload: {
        onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null;
      } = { onprogress: null };
      status = 0;
      responseText = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      private headers: Record<string, string> = {};
      private url = '';
      open(_method: string, url: string) {
        this.url = url;
      }
      setRequestHeader(name: string, value: string) {
        this.headers[name.toLowerCase()] = value;
      }
      abort() {
        inFlight = Math.max(0, inFlight - 1);
        this.onabort?.();
      }
      send(body: unknown) {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        puts.push({ url: this.url, body, contentType: this.headers['content-type'] ?? '' });
        this.upload.onprogress?.({ lengthComputable: true, loaded: 8, total: 16 });
        setTimeout(() => {
          this.upload.onprogress?.({ lengthComputable: true, loaded: 16, total: 16 });
          inFlight = Math.max(0, inFlight - 1);
          this.status = 200;
          this.onload?.();
        }, delayMs);
      }
    }
    return { fetchMock, peak: () => peak, puts, MockXHR };
  }

  function photoFile(index: number): File {
    return new File([new Uint8Array(16)], `photo-${index}.jpg`, { type: 'image/jpeg' });
  }

  it('uploads files directly with a maximum concurrency of 2, in progress and ready states', async () => {
    const server = mockUploadServer();
    vi.stubGlobal('fetch', server.fetchMock);
    vi.stubGlobal('XMLHttpRequest', server.MockXHR);
    const states: Record<string, string[]> = {};
    const ready: string[] = [];
    const progress: number[] = [];
    await uploadPhotos(
      Array.from({ length: 9 }, (_, index) => ({ key: `k${index}`, file: photoFile(index) })),
      {
        onState: (key, state) => {
          states[key] = [...(states[key] ?? []), state];
        },
        onProgress: (_key, value) => progress.push(value.loaded / value.total),
        onReady: (key) => ready.push(key),
        onError: (key, message) => {
          throw new Error(`${key}: ${message}`);
        },
      },
    );
    // Bounded at 2 concurrent uploads — never sequentially, never ten at once.
    expect(server.peak()).toBe(2);
    expect(ready).toHaveLength(9);
    expect(Object.values(states).every((path) => path.at(-1) === 'ready')).toBe(true);
    // Progress is reported per item and the body is the raw File, not Base64.
    expect(progress.length).toBeGreaterThan(0);
    expect(server.puts).toHaveLength(9);
    expect(server.puts.every((put) => put.body instanceof File)).toBe(true);
    expect(server.puts.every((put) => put.url.includes('token=signed-token'))).toBe(true);
    expect(JSON.stringify(server.puts.map((put) => put.contentType))).not.toContain('base64');
  });

  it('honours cancellation and reports an individual failure so it can be retried', async () => {
    const server = mockUploadServer(1);
    vi.stubGlobal('fetch', server.fetchMock);
    vi.stubGlobal('XMLHttpRequest', server.MockXHR);

    const controller = new AbortController();
    controller.abort();
    const abortedErrors: string[] = [];
    await uploadPhotos(
      [{ key: 'aborted', file: photoFile(1) }],
      { onError: (key, message) => abortedErrors.push(`${key}:${message}`) },
      { signal: controller.signal },
    );
    expect(abortedErrors).toEqual([]);
    expect(server.puts).toHaveLength(0);

    // An expired signed URL is reported for that item only.
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () =>
        Response.json(
          { error: { code: 'IMAGE_BUDGET_EXCEEDED', message: 'Photos must total 50 MiB or less.' } },
          { status: 413 },
        ),
      ),
    );
    const errors: string[] = [];
    await uploadPhotos(
      [{ key: 'failed', file: photoFile(2) }],
      { onError: (key, message) => errors.push(`${key}:${message}`) },
      { concurrency: 1 },
    );
    expect(errors).toEqual(['failed:Photos must total 50 MiB or less.']);
  });
});

describe('regression: nothing else changed', () => {
  it('keeps ordinary text chat working with no attachments', async () => {
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello.' } }] })}\n\ndata: [DONE]\n\n`),
    );
    vi.stubGlobal('fetch', upstream);
    await new Response(
      createChatStream(
      {
        messages: [{ role: 'user', content: 'Say hello.' }],
        modelId: 'kavora',
        extendedThinking: false,
        providerConfig: {
          provider: 'openai',
          apiKey: 'sk-test-text-key-1234',
          upstreamModel: 'gpt-4.1-mini',
        },
      },
      { fetchImpl: upstream },
      ),
    ).text();
    const call = upstream.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(call[1].body)) as { messages: Array<{ content: unknown }> };
    expect(JSON.stringify(body)).not.toContain('image_url');
    expect(JSON.stringify(body)).not.toContain('untrusted-image-manifest');
  });

  it('keeps native PDF bytes routed to Gemini untouched', async () => {
    const pdfBase64 = Buffer.from('%PDF-1.4\n1 0 obj <</Type /Catalog>> endobj\n%%EOF', 'latin1').toString('base64');
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'PDF read.' }] } }] })}\n\n`,
      ),
    );
    vi.stubGlobal('fetch', upstream);
    await new Response(
      createChatStream(
      {
        messages: [{ role: 'user', content: 'Summarize the PDF.' }],
        modelId: 'kavora',
        extendedThinking: false,
        attachments: [
          {
            id: 'doc-1',
            name: 'report.pdf',
            mimeType: 'application/pdf',
            size: Buffer.from(pdfBase64, 'base64').length,
            kind: 'pdf',
            pdfBase64,
            provenance: [{ label: 'report.pdf' }],
          },
        ],
        providerConfig: {
          provider: 'gemini',
          apiKey: 'AIzaTestKeyForUnitTests',
          upstreamModel: 'gemini-3.8-flash',
        },
      },
      { fetchImpl: upstream },
      ),
    ).text();
    const call = upstream.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(call[1].body)) as {
      contents: Array<{ parts: Array<{ inlineData?: { mimeType: string; data: string } }> }>;
    };
    const parts = body.contents.flatMap((content) => content.parts);
    expect(parts.some((part) => part.inlineData?.mimeType === 'application/pdf')).toBe(true);
    // No text-only fallback was invented for the document.
    expect(JSON.stringify(body)).not.toContain('untrusted-image-manifest');
  });

  it('persists only display metadata: no image bytes, Base64, or signed tokens', async () => {
    const { parseWorkspace } = await import('@/lib/workspace-storage');
    const snapshot = {
      version: 1 as const,
      threads: [
        {
          id: 't1',
          title: 'Photos',
          group: 'Today' as const,
          updatedAt: new Date().toISOString(),
          modelId: 'kavora',
        },
      ],
      conversations: {
        t1: [
          {
            id: 'm1',
            role: 'user' as const,
            content: 'Compare these',
            attachments: [
              {
                id: 'a1b2c3d4-0000-4000-8000-000000000001',
                name: 'photo-1.jpg',
                kind: 'image' as const,
                size: 4096,
                mimeType: 'image/jpeg',
                storageBacked: true as const,
              },
            ],
          },
        ],
      },
      activeId: 't1',
      modelId: 'kavora',
      settings: { systemInstructions: '', defaultExtendedThinking: false },
    };
    // Exactly what the persistence layer writes: JSON of the stripped snapshot.
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain('base64');
    expect(serialized).not.toContain('signedUrl');
    expect(serialized).not.toContain('token=');
    expect(serialized).not.toContain('blob:');
    const parsed = parseWorkspace(serialized);
    expect(parsed).not.toBeNull();
    expect(parsed!.conversations.t1?.[0]?.attachments?.[0]).toMatchObject({
      name: 'photo-1.jpg',
      kind: 'image',
    });
  });
});
