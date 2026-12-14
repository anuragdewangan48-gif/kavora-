// @vitest-environment node
/**
 * Attachment upload boundary spec:
 * - The per-file cap is 30,000,000 bytes; the legacy Base64 request stays
 *   capped at 4 MiB per turn (the direct-upload path uses multipart instead).
 * - Base64 JSON upload batches and attachment-bearing chat bodies are capped at 4 MiB.
 * - Oversized input is rejected with 413 before attachment processing/model work.
 * - Valid uploads still process; malformed JSON, cross-origin requests, and rate limits
 *   retain their existing 400, 403, and 429 behavior.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as postAttachments, ATTACHMENT_REQUEST_MAX_BYTES } from '@/app/api/attachments/route';
import { MAX_ATTACHMENT_BYTES } from '@/features/attachments/contracts';
import { chatRateLimiter, resetRateLimitStore } from '@/lib/ai/rate-limit';

const EXPECTED_ATTACHMENT_REQUEST_MAX_BYTES = 4 * 1024 * 1024;

function request(body: string, headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/api/attachments', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': 'attachment-limit-client',
      ...headers,
    },
    body,
  });
}

function validBody(): string {
  const bytes = Buffer.from('# Kavora attachment');
  return JSON.stringify({
    attachments: [
      {
        id: 'attachment-1',
        name: 'notes.md',
        mimeType: 'text/markdown',
        size: bytes.length,
        kind: 'text',
        dataUrl: `data:text/markdown;base64,${bytes.toString('base64')}`,
      },
    ],
  });
}

beforeEach(() => resetRateLimitStore());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('attachment upload request limits', () => {
  it('uses a 4 MiB request cap for both attachment and chat payloads', async () => {
    expect(ATTACHMENT_REQUEST_MAX_BYTES).toBe(EXPECTED_ATTACHMENT_REQUEST_MAX_BYTES);
  });

  it('processes a valid small attachment', async () => {
    const response = await postAttachments(request(validBody()));
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      attachments: Array<{ name: string; content: string }>;
    };
    expect(payload.attachments[0]).toMatchObject({
      name: 'notes.md',
      content: '# Kavora attachment',
    });
  });

  it('returns 400 for malformed JSON', async () => {
    const response = await postAttachments(request('{'));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_JSON' } });
  });

  it('rejects cross-origin uploads before checking the rate limiter', async () => {
    const limiter = vi.spyOn(chatRateLimiter, 'checkAsync');
    const response = await postAttachments(
      request(validBody(), { origin: 'https://attacker.example' }),
    );
    expect(response.status).toBe(403);
    expect(limiter).not.toHaveBeenCalled();
  });

  it('returns 429 when the attachment rate limit is exhausted', async () => {
    vi.spyOn(chatRateLimiter, 'checkAsync').mockResolvedValue({
      allowed: false,
      limit: 30,
      remaining: 0,
      resetAt: Date.now() + 60_000,
      retryAfterMs: 60_000,
    });
    const response = await postAttachments(request(validBody()));
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });
  });

  it('returns 413 for a declared body over 4 MiB before rate limiting', async () => {
    const limiter = vi.spyOn(chatRateLimiter, 'checkAsync');
    const response = await postAttachments(
      request('{}', {
        'content-length': String(EXPECTED_ATTACHMENT_REQUEST_MAX_BYTES + 1),
      }),
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: 'PAYLOAD_TOO_LARGE' } });
    expect(limiter).not.toHaveBeenCalled();
  });

  it('returns 413 for an over-limit streamed body without attempting JSON parsing', async () => {
    const response = await postAttachments(
      request(`{"padding":"${'x'.repeat(EXPECTED_ATTACHMENT_REQUEST_MAX_BYTES + 1)}"}`),
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: 'PAYLOAD_TOO_LARGE' } });
  });

  it('returns 413 when a declared file size exceeds the 30 MB per-file limit', async () => {
    const body = JSON.stringify({
      attachments: [
        {
          id: 'oversized',
          name: 'large.txt',
          mimeType: 'text/plain',
          size: MAX_ATTACHMENT_BYTES + 1,
          dataUrl: 'data:text/plain;base64,eA==',
        },
      ],
    });
    const response = await postAttachments(request(body));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      error: {
        code: 'ATTACHMENT_TOO_LARGE',
        message: 'File too large. Kavora supports files up to 30 MB each.',
      },
    });
  });

  it('returns 413 when declared raw files exceed the request combined limit before decoding', async () => {
    // Two files that pass the per-file cap but together exceed the 4 MiB the
    // legacy Base64 request can carry — rejected before any byte is decoded.
    const sizes = [2_500_001, 2_000_000];
    const body = JSON.stringify({
      attachments: sizes.map((size, index) => ({
        id: `combined-${index}`,
        name: `part-${index}.txt`,
        mimeType: 'text/plain',
        size,
        // Aggregate size validation must reject before decoding untrusted bytes.
        dataUrl: 'data:text/plain;base64,eA==',
      })),
    });
    expect(new TextEncoder().encode(body).byteLength).toBeLessThan(
      EXPECTED_ATTACHMENT_REQUEST_MAX_BYTES,
    );

    const response = await postAttachments(request(body));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      error: { code: 'ATTACHMENTS_TOO_LARGE' },
    });
  });
});
