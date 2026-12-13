// @vitest-environment node
/**
 * Spec — PDF attachment request flow:
 * - A validated PDF keeps its original bytes for native Gemini document input.
 * - A PDF turn starts Gemini-only (never NVIDIA or the built-in fallback), and
 *   Gemini receives camelCase inlineData with the exact application/pdf MIME
 *   and raw Base64 bytes.
 * - Gemini's first-token watchdog does not use the normal reasoning budget for
 *   a PDF, so OCR can continue until the route's four-minute limit.
 * - A PDF never hard-fails: if the native-PDF turn fails or times out (or
 *   Gemini is not configured), the text is extracted server-side and the turn
 *   is retried once without the native PDF on the standard provider chain.
 * - Malformed PDF payloads, cross-origin requests, and exhausted rate limits
 *   are rejected before provider work; Gemini 400/403/429 bodies are logged
 *   server-side without exposing credentials or echoing the body to the client.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as postChat } from '@/app/api/chat/route';
import { chatRateLimiter, resetRateLimitStore } from '@/lib/ai/rate-limit';
import { createChatStream, resolveProviderChain } from '@/lib/ai/engine';
import { planSpeed } from '@/lib/ai/speed-router';
import { ProviderHttpError, streamProvider } from '@/lib/ai/provider-client';
import { processAttachments } from '@/server/attachments/process';
import type { PreparedAttachment } from '@/features/attachments/contracts';
import type { ValidatedChatRequest } from '@/lib/ai/validation';
import { attachmentPayload, buildPdf } from './helpers/fixtures';

const GEMINI_KEY = 'AIza-test-gemini-key-1234567890';
const NVIDIA_KEY = 'nvapi-test-nvidia-key-1234567890';
const PDF_BYTES = buildPdf(['Tiny PDF report', 'The reported total is 725.']);
const PDF_BASE64 = PDF_BYTES.toString('base64');

const PDF_ATTACHMENT = {
  id: 'pdf-test-attachment',
  name: 'report.pdf',
  mimeType: 'application/pdf',
  size: PDF_BYTES.length,
  kind: 'pdf',
  content: '## Page 1\nTiny PDF report\nThe reported total is 725.',
  pdfBase64: PDF_BASE64,
  provenance: [{ label: 'Page 1', index: 1, kind: 'pdf-page' }],
} as unknown as PreparedAttachment;

function pdfRequest(
  attachment: PreparedAttachment = PDF_ATTACHMENT,
  overrides: Partial<ValidatedChatRequest> = {},
): ValidatedChatRequest {
  return {
    messages: [{ role: 'user', content: 'Summarize the attached report.' }],
    modelId: 'kavora',
    extendedThinking: false,
    attachments: [attachment],
    ...overrides,
  } as ValidatedChatRequest;
}

function sseResponse(frame: unknown): Response {
  return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function readEvents(
  stream: ReadableStream<Uint8Array>,
): Promise<Array<Record<string, unknown>>> {
  return (await new Response(stream).text())
    .split(/\r?\n\r?\n/)
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice('data: '.length)) as Record<string, unknown>);
}

function chatHttpRequest(
  attachment: unknown = PDF_ATTACHMENT,
  headers: Record<string, string> = {},
): Request {
  return new Request('http://localhost/api/chat', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': 'pdf-gemini-routing-client',
      'x-kavora-attachments': '1',
      ...headers,
    },
    body: JSON.stringify({
      messages: [{ role: 'user', content: 'Summarize the attached report.' }],
      modelId: 'kavora',
      attachments: [attachment],
    }),
  });
}

beforeEach(() => {
  resetRateLimitStore();
  vi.stubEnv('GEMINI_API_KEY', GEMINI_KEY);
  vi.stubEnv('NVIDIA_API_KEY', NVIDIA_KEY);
  vi.stubEnv('OPENAI_API_KEY', '');
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('GROQ_API_KEY', '');
  vi.stubEnv('OPENROUTER_API_KEY', '');
  vi.stubEnv('KAVORA_PRIMARY_PROVIDER', 'nvidia');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('native PDF attachment routing', () => {
  it('retains validated PDF bytes through the attachment-processing response', async () => {
    const [processed] = await processAttachments([
      attachmentPayload('report.pdf', 'application/pdf', PDF_BYTES, 'pdf'),
    ]);

    expect(processed?.content).toContain('The reported total is 725.');
    expect((processed as unknown as { pdfBase64?: string } | undefined)?.pdfBase64).toBe(
      PDF_BASE64,
    );
  });

  it('routes PDFs exclusively to Gemini even when NVIDIA is the configured primary', () => {
    const request = pdfRequest();
    const plan = planSpeed({
      messages: request.messages,
      modelId: request.modelId,
      extendedThinking: request.extendedThinking,
    });

    const chain = resolveProviderChain(request, plan, true);

    expect(chain).toHaveLength(1);
    expect(chain[0]).toMatchObject({
      provider: 'gemini',
      apiKey: GEMINI_KEY,
      model: expect.any(String),
    });
  });

  it('sends the original PDF as Gemini inlineData, not as an image, and never contacts NVIDIA', async () => {
    const upstream = vi.fn<typeof fetch>(async (input) => {
      expect(String(input)).toContain('generativelanguage.googleapis.com');
      return sseResponse({
        candidates: [{ content: { parts: [{ text: 'The report total is 725.' }] } }],
      });
    });

    vi.stubGlobal('fetch', upstream);
    const response = await postChat(chatHttpRequest());
    expect(response.status).toBe(200);
    const events = await readEvents(response.body!);

    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, init] = upstream.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('generativelanguage.googleapis.com');
    const body = JSON.parse(String(init.body)) as {
      contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    };
    const userTurn = body.contents.findLast((content) => content.role === 'user');
    expect(userTurn?.parts).toContainEqual({
      inlineData: { mimeType: 'application/pdf', data: PDF_BASE64 },
    });
    expect(JSON.stringify(userTurn?.parts)).not.toContain('inline_data');
    expect(JSON.stringify(userTurn?.parts)).not.toContain('image_url');
    expect(events.some((event) => event.type === 'delta')).toBe(true);
  });

  it('lets Gemini spend longer than the normal 35-second first-token budget reading a PDF', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let upstreamSignal: AbortSignal | undefined;
    let signalProviderStarted!: () => void;
    const providerStarted = new Promise<void>((resolve) => {
      signalProviderStarted = resolve;
    });
    const upstream = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toContain('generativelanguage.googleapis.com');
      upstreamSignal = init?.signal ?? undefined;
      signalProviderStarted();
      return new Response(new ReadableStream<Uint8Array>({}), {
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    const reader = createChatStream(
      pdfRequest(PDF_ATTACHMENT, { modelId: 'kavora-pro', extendedThinking: true }),
      { fetchImpl: upstream },
    ).getReader();

    try {
      await providerStarted;
      await vi.advanceTimersByTimeAsync(36_000);
      expect(upstreamSignal?.aborted).toBe(false);
      expect(upstream).toHaveBeenCalledTimes(1);
    } finally {
      await reader.cancel();
    }
  });

  it('keeps Gemini thought text private while streaming the PDF answer', async () => {
    const encoder = new TextEncoder();
    const geminiFrame = (text: string) =>
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })}\n\n`;
    let upstreamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        upstreamController = controller;
        controller.enqueue(encoder.encode(geminiFrame('<thought>Reading page one.')));
      },
    });
    const upstream = vi.fn<typeof fetch>(
      async () => new Response(upstreamBody, { headers: { 'content-type': 'text/event-stream' } }),
    );
    vi.stubGlobal('fetch', upstream);

    const response = await postChat(chatHttpRequest());
    upstreamController!.enqueue(
      encoder.encode(
        geminiFrame(' Then page two.</thought>The reported total is 725.') + 'data: [DONE]\n\n',
      ),
    );
    upstreamController!.close();

    const events = await readEvents(response.body!);
    expect(JSON.stringify(events)).not.toContain('Reading page one');
    expect(events.some(({ type }) => String(type).startsWith('thought_'))).toBe(false);
    const answer = events
      .filter((event) => event.type === 'delta' || event.type === 'text_delta')
      .map((event) => event.content)
      .join('');
    expect(answer).toBe('The reported total is 725.');
    expect(events.at(-1)?.type).toBe('done');
  });

  it('answers from server-extracted text on the standard chain when Gemini is not configured', async () => {
    vi.stubEnv('GEMINI_API_KEY', '');
    const upstream = vi.fn<typeof fetch>(async (input) => {
      expect(String(input)).toContain('integrate.api.nvidia.com');
      return sseResponse({ choices: [{ delta: { content: 'The reported total is 725.' } }] });
    });

    const events = await readEvents(
      createChatStream(pdfRequest(), {
        fetchImpl: upstream,
      }),
    );

    // The PDF never hard-fails: one retry runs without the native PDF, sending
    // the server-extracted text as ordinary attachment context.
    expect(upstream).toHaveBeenCalledTimes(1);
    const [, init] = upstream.mock.calls[0] as unknown as [string, RequestInit];
    const body = String(init.body);
    expect(body).not.toContain('inlineData');
    expect(body).toContain('The reported total is 725.');
    expect(events.some((event) => event.type === 'delta')).toBe(true);
    expect(events.find((event) => event.type === 'error')).toBeUndefined();
    expect(events.at(-1)?.type).toBe('done');
  });
});

describe('PDF chat boundary and provider errors', () => {
  it('rejects malformed PDF Base64 before starting provider work', async () => {
    const upstream = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', upstream);
    const response = await postChat(
      chatHttpRequest({ ...PDF_ATTACHMENT, pdfBase64: 'not valid base64' }),
    );

    expect(response.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('rejects cross-origin PDF requests before rate limiting or provider work', async () => {
    const limiter = vi.spyOn(chatRateLimiter, 'checkAsync');
    const upstream = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', upstream);
    const response = await postChat(
      chatHttpRequest(PDF_ATTACHMENT, { origin: 'https://attacker.example' }),
    );

    expect(response.status).toBe(403);
    expect(limiter).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('honors rate limits for PDF requests before provider work', async () => {
    vi.spyOn(chatRateLimiter, 'checkAsync').mockResolvedValue({
      allowed: false,
      limit: 30,
      remaining: 0,
      resetAt: Date.now() + 60_000,
      retryAfterMs: 60_000,
    });
    const upstream = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', upstream);
    const response = await postChat(chatHttpRequest());

    expect(response.status).toBe(429);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('redacts a Gemini API key if the upstream body echoes it', async () => {
    const upstreamBody = JSON.stringify({ error: { message: `Invalid key ${GEMINI_KEY}` } });
    const upstream = vi.fn<typeof fetch>(async () => new Response(upstreamBody, { status: 403 }));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    let caught: unknown;
    try {
      for await (const chunk of streamProvider(
        { provider: 'gemini', apiKey: GEMINI_KEY, model: 'gemini-3.8-flash' },
        [{ role: 'user', content: 'Summarize the PDF.' }],
        undefined,
        { fetchImpl: upstream, noRetry: true },
      )) {
        void chunk;
        // The provider rejects before streaming any output.
      }
    } catch (error) {
      caught = error;
    }

    const loggedBody = (log.mock.calls[0]?.[1] as { body: string }).body;
    expect(loggedBody).toContain('Invalid key [REDACTED]');
    expect(loggedBody).not.toContain(GEMINI_KEY);
    expect(String(caught)).not.toContain(GEMINI_KEY);
  });

  it.each([400, 403, 429])(
    'logs Gemini HTTP %s response bodies without sending them to the client',
    async (status) => {
      const body = JSON.stringify({
        error: { code: status, message: 'Invalid PDF inlineData payload.' },
      });
      const upstream = vi.fn<typeof fetch>(async () => new Response(body, { status }));
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});

      let caught: unknown;
      try {
        for await (const chunk of streamProvider(
          { provider: 'gemini', apiKey: GEMINI_KEY, model: 'gemini-3.8-flash' },
          [{ role: 'user', content: 'Summarize the PDF.' }],
          undefined,
          { fetchImpl: upstream, noRetry: true },
        )) {
        void chunk;
          // The provider rejects before streaming any output.
        }
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ProviderHttpError);
      expect((caught as ProviderHttpError).status).toBe(status);
      expect(log).toHaveBeenCalled();
      const loggedBodies = log.mock.calls.map(([, details]) => (details as { body: string }).body);
      expect(loggedBodies).toContain(body);
      expect(JSON.stringify(log.mock.calls)).not.toContain(GEMINI_KEY);
      expect(String(caught)).not.toContain(body);
    },
  );
});
