import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSignedUploadUrl } from '@/server/supabase/storage';

const PROJECT_URL = 'https://storage.test.supabase.co';
const BUCKET = 'kavora-ephemeral-attachments';
const SERVICE_ROLE_KEY = 'server-only-test-service-role-key';
const OBJECT_PATH = 'owners/guest-test/12345678-1234-4123-8123-123456789abc.jpg';

function storageResponse(url: string) {
  return vi.fn<typeof fetch>(async () => Response.json({ url }));
}

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('VERCEL_ENV', '');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', PROJECT_URL);
  vi.stubEnv('SUPABASE_URL', '');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', SERVICE_ROLE_KEY);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('createSignedUploadUrl', () => {
  it('resolves Storage-relative paths under /storage/v1 and preserves every signed query parameter', async () => {
    const token = 'signed-token-01';
    const query =
      'token=signed-token-01&expiresIn=7200&client=browser%20upload&tag=first&tag=second';
    const relative = `object/upload/sign/${BUCKET}/${OBJECT_PATH}?${query}`;
    const fetchImpl = storageResponse(relative);

    const result = await createSignedUploadUrl(OBJECT_PATH, { fetchImpl });

    expect(result).not.toBeNull();
    expect(result?.signedUrl).toBe(`${PROJECT_URL}/storage/v1/${relative}`);
    const signedUrl = new URL(result!.signedUrl);
    expect(signedUrl.origin).toBe(PROJECT_URL);
    expect(signedUrl.pathname).toBe(`/storage/v1/object/upload/sign/${BUCKET}/${OBJECT_PATH}`);
    expect(signedUrl.search).toBe(`?${query}`);
    expect(signedUrl.searchParams.get('token')).toBe(token);
    expect(signedUrl.searchParams.get('expiresIn')).toBe('7200');
    expect(signedUrl.searchParams.get('client')).toBe('browser upload');
    expect(signedUrl.searchParams.getAll('tag')).toEqual(['first', 'second']);
    expect(result?.token).toBe(token);
    expect(JSON.stringify(result)).not.toContain(SERVICE_ROLE_KEY);
  });

  it('normalizes a Storage-root-relative path under the Storage API base', async () => {
    const relative = `/object/upload/sign/${BUCKET}/${OBJECT_PATH}?token=leading-slash`;
    const result = await createSignedUploadUrl(OBJECT_PATH, {
      fetchImpl: storageResponse(relative),
    });

    expect(result?.signedUrl).toBe(`${PROJECT_URL}/storage/v1${relative}`);
    expect(new URL(result!.signedUrl).pathname).toBe(
      `/storage/v1/object/upload/sign/${BUCKET}/${OBJECT_PATH}`,
    );
    expect(result?.token).toBe('leading-slash');
  });

  it.each([
    [
      'external absolute URL',
      `https://evil.example/${`storage/v1/object/upload/sign/${BUCKET}/${OBJECT_PATH}`}?token=outside`,
    ],
    [
      'same-project absolute URL',
      `${PROJECT_URL}/storage/v1/object/upload/sign/${BUCKET}/${OBJECT_PATH}?token=absolute`,
    ],
    [
      'wrong-protocol HTTP URL',
      `http://storage.test.supabase.co/storage/v1/object/upload/sign/${BUCKET}/${OBJECT_PATH}?token=http`,
    ],
    [
      'non-web protocol URL',
      `ftp://storage.test.supabase.co/storage/v1/object/upload/sign/${BUCKET}/${OBJECT_PATH}?token=ftp`,
    ],
    [
      'protocol-relative URL',
      `//evil.example/storage/v1/object/upload/sign/${BUCKET}/${OBJECT_PATH}?token=outside`,
    ],
    ['unexpected endpoint', `object/info/${BUCKET}/${OBJECT_PATH}?token=wrong-endpoint`],
    ['unexpected bucket', `object/upload/sign/another-bucket/${OBJECT_PATH}?token=wrong-bucket`],
    [
      'unexpected object',
      `object/upload/sign/${BUCKET}/owners/someone-else/file.jpg?token=wrong-object`,
    ],
  ])('rejects %s instead of returning an unsafe signed URL', async (_name, url) => {
    const fetchImpl = storageResponse(url);

    await expect(createSignedUploadUrl(OBJECT_PATH, { fetchImpl })).resolves.toBeNull();
  });

  it.each([
    ['missing token', `object/upload/sign/${BUCKET}/${OBJECT_PATH}?expiresIn=7200`],
    ['empty token', `object/upload/sign/${BUCKET}/${OBJECT_PATH}?token=`],
    ['duplicate token', `object/upload/sign/${BUCKET}/${OBJECT_PATH}?token=first&token=second`],
  ])('rejects a response with a %s', async (_name, url) => {
    await expect(
      createSignedUploadUrl(OBJECT_PATH, { fetchImpl: storageResponse(url) }),
    ).resolves.toBeNull();
  });

  it.each([
    ['whitespace-only token', '%20%20'],
    ['padded token', 'leading%20space'],
    ['control character in token', 'bad%0Atoken'],
  ])('rejects a %s', async (_name, token) => {
    const url = `object/upload/sign/${BUCKET}/${OBJECT_PATH}?token=${token}`;

    await expect(
      createSignedUploadUrl(OBJECT_PATH, { fetchImpl: storageResponse(url) }),
    ).resolves.toBeNull();
  });

  it('fails closed if an HTTP project URL is configured for production', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://localhost:54321');
    const fetchImpl = storageResponse(`object/upload/sign/${BUCKET}/${OBJECT_PATH}?token=valid`);

    await expect(createSignedUploadUrl(OBJECT_PATH, { fetchImpl })).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
