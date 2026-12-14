import { afterEach, describe, expect, it, vi } from 'vitest';
import { uploadAttachmentPool, uploadAttachment } from '@/features/attachments/client';

const SIGNED_UPLOAD_URL =
  'https://storage.test.supabase.co/storage/v1/object/upload/sign/kavora-ephemeral-attachments/owners/guest-test/file.jpg';
const UPLOAD_ID = '12345678-1234-4123-8123-123456789abc';

type XhrOutcome = { kind: 'http'; status: number; responseText?: string } | { kind: 'network' };

type RecordedRequest = {
  method: string;
  url: string;
  headers: Map<string, string>;
  body: unknown;
};

function installXhr(outcomes: XhrOutcome[]): RecordedRequest[] {
  const requests: RecordedRequest[] = [];

  class FakeXMLHttpRequest {
    upload = { onprogress: null as ((event: ProgressEvent) => void) | null };
    status = 0;
    responseText = '';
    responseType = '';
    onload: (() => void) | null = null;
    onerror: ((event?: ProgressEvent) => void) | null = null;
    onabort: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    private request: RecordedRequest = {
      method: '',
      url: '',
      headers: new Map(),
      body: null,
    };

    constructor() {
      requests.push(this.request);
    }

    open(method: string, url: string) {
      this.request.method = method;
      this.request.url = url;
    }

    setRequestHeader(name: string, value: string) {
      this.request.headers.set(name.toLowerCase(), value);
    }

    send(body: unknown) {
      this.request.body = body;
      const outcome = outcomes.shift();
      if (!outcome) throw new Error('The test did not configure an XHR outcome.');
      queueMicrotask(() => {
        if (outcome.kind === 'network') {
          this.onerror?.(new ProgressEvent('error'));
          return;
        }
        this.status = outcome.status;
        this.responseText = outcome.responseText ?? '';
        this.onload?.();
      });
    }

    abort() {
      this.onabort?.();
    }
  }

  vi.stubGlobal('XMLHttpRequest', FakeXMLHttpRequest);
  return requests;
}

function signedResponse(token: string) {
  return {
    uploads: [
      {
        id: UPLOAD_ID,
        objectPath: 'owners/guest-test/file.jpg',
        signedUrl: `${SIGNED_UPLOAD_URL}?token=${token}&expiresIn=7200`,
        token,
        expiresAt: '2026-12-15T00:00:00.000Z',
      },
    ],
  };
}

function installApiFetch(file: File) {
  let signCount = 0;
  const signBodies: unknown[] = [];
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url === '/api/attachments/sign') {
      signCount += 1;
      signBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return Response.json(signedResponse(`signed-${signCount}`));
    }
    if (url === '/api/attachments/complete') {
      return Response.json({
        attachments: [
          {
            id: UPLOAD_ID,
            name: file.name,
            mimeType: file.type,
            size: file.size,
            kind: 'image',
            processingStatus: 'ready',
          },
        ],
      });
    }
    return new Response('unexpected request', { status: 500 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, signBodies };
}

function makeJpeg() {
  return new File([new Uint8Array([0xff, 0xd8, 0xff, 0x11, 0x22, 0x33])], 'test.jpg', {
    type: 'image/jpeg',
  });
}

function readFileBytes(file: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read test file bytes.'));
    reader.readAsArrayBuffer(file);
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('direct signed upload client', () => {
  it('surfaces the actual Storage HTTP status and response message to the failed-upload callback', async () => {
    const file = makeJpeg();
    installApiFetch(file);
    installXhr([
      {
        kind: 'http',
        status: 403,
        responseText: JSON.stringify({
          statusCode: '403',
          error: 'Unauthorized',
          message: 'The signed upload token was rejected by Storage.',
        }),
      },
    ]);
    const errors: string[] = [];

    await uploadAttachmentPool(
      [{ key: 'item-1', file, uploadKey: 'retry-key-123' }],
      { onError: (_key, message) => errors.push(message) },
      { maxAttempts: 1 },
    );

    expect(errors).toEqual([
      expect.stringContaining('HTTP 403: The signed upload token was rejected by Storage.'),
    ]);
  });

  it('identifies an XHR network failure when no HTTP response was received', async () => {
    const file = makeJpeg();
    installApiFetch(file);
    installXhr([{ kind: 'network' }]);
    const errors: string[] = [];

    await uploadAttachmentPool(
      [{ key: 'item-1', file, uploadKey: 'retry-key-123' }],
      { onError: (_key, message) => errors.push(message) },
      { maxAttempts: 1 },
    );

    expect(errors[0]).toMatch(/network error/i);
    expect(errors[0]).toMatch(/no HTTP response/i);
  });

  it('requests a fresh signed URL on retry, sends original bytes, and keeps upsert disabled', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const file = makeJpeg();
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0x11, 0x22, 0x33]);
    const { fetchMock, signBodies } = installApiFetch(file);
    const requests = installXhr([
      { kind: 'http', status: 403, responseText: '{"message":"expired token"}' },
      { kind: 'http', status: 200 },
    ]);

    const result = await uploadAttachment(file, { uploadKey: 'retry-key-123', maxAttempts: 2 });

    const signCalls = fetchMock.mock.calls.filter(
      ([input]) => String(input) === '/api/attachments/sign',
    );
    expect(signCalls).toHaveLength(2);
    expect(signBodies).toHaveLength(2);
    expect(signBodies[0]).toEqual(signBodies[1]);
    expect(JSON.stringify(signBodies[0])).toContain('retry-key-123');
    expect(requests.map((request) => new URL(request.url).searchParams.get('token'))).toEqual([
      'signed-1',
      'signed-2',
    ]);
    expect(requests.map((request) => request.method)).toEqual(['PUT', 'PUT']);
    expect(requests.map((request) => request.headers.get('x-upsert'))).toEqual(['false', 'false']);
    expect(requests.map((request) => request.body)).toEqual([file, file]);

    const sentBytes = await readFileBytes(requests[1]!.body as Blob);
    expect(sentBytes).toEqual(bytes);
    expect(result).toMatchObject({
      id: UPLOAD_ID,
      name: 'test.jpg',
      size: bytes.length,
      processingStatus: 'ready',
    });
  });

  it('verifies an existing uploaded object without issuing another browser PUT', async () => {
    const file = makeJpeg();
    const requests = installXhr([]);
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      if (String(input) === '/api/attachments/sign') {
        return Response.json({
          uploads: [
            {
              id: UPLOAD_ID,
              objectPath: 'owners/guest-test/file.jpg',
              expiresAt: '2026-12-15T00:00:00.000Z',
              alreadyUploaded: true,
            },
          ],
        });
      }
      if (String(input) === '/api/attachments/complete') {
        return Response.json({
          attachments: [
            {
              id: UPLOAD_ID,
              name: file.name,
              mimeType: file.type,
              size: file.size,
              kind: 'image',
              processingStatus: 'ready',
            },
          ],
        });
      }
      return new Response('unexpected request', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      uploadAttachment(file, { uploadKey: 'retry-key-123', maxAttempts: 1 }),
    ).resolves.toMatchObject({
      id: UPLOAD_ID,
      processingStatus: 'ready',
    });

    expect(requests).toHaveLength(0);
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      '/api/attachments/sign',
      '/api/attachments/complete',
    ]);
  });
});
