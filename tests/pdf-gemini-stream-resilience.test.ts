// @vitest-environment node
/**
 * PDF turns are Gemini-only and can spend a long time silently reading the
 * document before the first model token. The route must keep the SSE connection
 * alive every five seconds, bypass ordinary first-token budgets for up to four
 * minutes, then stop a silent PDF read with a specific, safe error instead of
 * letting the platform drop the connection.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createChatStreamMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/ai/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ai/engine')>();
  return {
    ...actual,
    createChatStream: (...args: Parameters<typeof actual.createChatStream>) =>
      createChatStreamMock(...args),
  };
});

import { CHAT_PDF_READ_TIMEOUT_MS, maxDuration, POST } from '@/app/api/chat/route';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';
import { buildPdf } from './helpers/fixtures';

const PDF_BYTES = buildPdf(['Quarterly report', 'The reported total is 725.']);
const PDF_ATTACHMENT = {
  id: 'pdf-resilience-attachment',
  name: 'report.pdf',
  mimeType: 'application/pdf',
  size: PDF_BYTES.length,
  kind: 'pdf',
  content: 'Quarterly report\nThe reported total is 725.',
  pdfBase64: PDF_BYTES.toString('base64'),
  provenance: [{ label: 'Page 1', index: 1, kind: 'pdf-page' }],
};

const PDF_TIMEOUT_CODE = 'gemini_pdf_timeout';
const PDF_TIMEOUT_MESSAGE = 'Gemini took too long to read the PDF.';

function chatRequest(clientKey: string): Request {
  return new Request('http://localhost/api/chat', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': clientKey,
      'x-kavora-attachments': '1',
    },
    body: JSON.stringify({
      messages: [{ role: 'user', content: 'Summarize the attached report.' }],
      modelId: 'kavora',
      attachments: [PDF_ATTACHMENT],
    }),
  });
}

function eventFrame(event: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
}

async function readReady(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toBe(': ready\n\n');
}

/** Read every frame already queued without waiting for a future upstream chunk. */
async function drainAvailable(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<{ raw: string; done: boolean }> {
  const decoder = new TextDecoder();
  let raw = '';
  for (;;) {
    const next = await Promise.race([reader.read(), Promise.resolve(null)]);
    if (!next) return { raw, done: false };
    if (next.done) return { raw, done: true };
    raw += decoder.decode(next.value, { stream: true });
  }
}

beforeEach(() => {
  resetRateLimitStore();
  createChatStreamMock.mockReset();
  vi.stubEnv('GEMINI_API_KEY', 'AIza-test-gemini-key-1234567890');
  vi.stubEnv('NVIDIA_API_KEY', 'nvapi-test-nvidia-key-1234567890');
  vi.stubEnv('KAVORA_PRIMARY_PROVIDER', 'nvidia');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('PDF Gemini stream resilience', () => {
  it('keeps the Vercel execution ceiling at 300 seconds', () => {
    expect(maxDuration).toBe(300);
  });

  it('sends a : ping heartbeat after five seconds while Gemini is silent', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    createChatStreamMock.mockImplementation(() => new ReadableStream<Uint8Array>({}));

    const response = await POST(chatRequest('pdf-heartbeat-client'));
    const reader = response.body!.getReader();
    try {
      await readReady(reader);
      const pending = reader.read();
      await vi.advanceTimersByTimeAsync(5_000);
      const next = await Promise.race([pending, Promise.resolve(null)]);
      expect(next && new TextDecoder().decode(next.value)).toBe(': ping\n\n');
    } finally {
      await reader.cancel();
    }
  });

  it('waits the full 240 seconds before aborting a silent PDF read with the specific Gemini error', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    let upstreamSignal: AbortSignal | undefined;
    createChatStreamMock.mockImplementation((_request, options) => {
      upstreamSignal = options.signal;
      return new ReadableStream<Uint8Array>({});
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(CHAT_PDF_READ_TIMEOUT_MS).toBe(240_000);
    const response = await POST(chatRequest('pdf-timeout-client'));
    const reader = response.body!.getReader();
    try {
      await readReady(reader);
      await vi.advanceTimersByTimeAsync(CHAT_PDF_READ_TIMEOUT_MS - 1);
      expect(upstreamSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      const decoder = new TextDecoder();
      let raw = '';
      while (!raw.includes(PDF_TIMEOUT_CODE)) {
        const next = await reader.read();
        if (next.done) break;
        raw += decoder.decode(next.value, { stream: true });
      }
      const events = raw
        .split(/\r?\n\r?\n/)
        .filter((frame) => frame.startsWith('data: '))
        .map((frame) => JSON.parse(frame.slice('data: '.length)) as Record<string, unknown>);

      expect(upstreamSignal?.aborted).toBe(true);
      expect(events).toContainEqual({
        type: 'error',
        code: PDF_TIMEOUT_CODE,
        message: PDF_TIMEOUT_MESSAGE,
      });
      expect(raw).not.toContain('The response was interrupted');
      expect(raw).not.toContain('The server took too long to respond');
    } finally {
      await reader.cancel();
    }
  });

  it('clears the PDF read timeout as soon as the first real model token arrives', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    createChatStreamMock.mockImplementation(
      () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              eventFrame({
                type: 'delta',
                content: '<thought>Reading the first page.</thought>The total is 725.',
              }),
            );
            // Generation may legitimately continue long after PDF ingestion.
            setTimeout(() => controller.close(), 61_000);
          },
        }),
    );

    const response = await POST(chatRequest('pdf-first-token-client'));
    const reader = response.body!.getReader();
    try {
      await readReady(reader);
      const firstModelFrame = await reader.read();
      const firstText = new TextDecoder().decode(firstModelFrame.value);
      expect(firstText).toContain('The total is 725.');
      expect(firstText).not.toContain('Reading the first page.');

      await vi.advanceTimersByTimeAsync(60_000);
      const beforeCompletion = await drainAvailable(reader);
      expect(beforeCompletion.raw).not.toContain(PDF_TIMEOUT_CODE);

      await vi.advanceTimersByTimeAsync(1_000);
      const completion = await drainAvailable(reader);
      expect(completion.done).toBe(true);
      expect(completion.raw).not.toContain(PDF_TIMEOUT_CODE);
    } finally {
      await reader.cancel();
    }
  });
});
