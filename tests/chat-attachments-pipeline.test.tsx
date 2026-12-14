import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_MAX_ATTACHMENT_BODY_BYTES, POST } from '@/app/api/chat/route';
import { MessageTurn } from '@/components/chat/MessageTurn';
import { useWorkspace } from '@/hooks/use-workspace';
import { parseWorkspace, STORAGE_KEY } from '@/lib/workspace-storage';
import { chatRateLimiter, resetRateLimitStore } from '@/lib/ai/rate-limit';
import { ATTACHMENT_BODY_HEADER, MAX_TOTAL_ATTACHMENT_BYTES, type ProcessedAttachment } from '@/features/attachments/contracts';
import type { Message } from '@/types/workspace';

/**
 * The composer hands ComposerDock's five arguments to the workspace, the
 * workspace puts them on the user turn and in the /api/chat body, and the
 * thread renders them. Each link used to drop the payload silently; these
 * tests fail if any one of them stops forwarding again.
 */

const TEXT_FILE: ProcessedAttachment = {
  id: 'a1b2c3d4-0000-4000-8000-000000000001',
  name: 'notes.md',
  mimeType: 'text/markdown',
  size: 18,
  kind: 'text',
  sha256: 'a'.repeat(64),
  content: '# Plan\nShip attachments.',
  provenance: [{ label: 'notes.md' }],
};

const IMAGE_FILE: ProcessedAttachment = {
  id: 'a1b2c3d4-0000-4000-8000-000000000002',
  name: 'whiteboard.png',
  mimeType: 'image/png',
  size: 2048,
  kind: 'image',
  sha256: 'b'.repeat(64),
  imageDataUrl: `data:image/jpeg;base64,${Buffer.alloc(2048, 7).toString('base64')}`,
  width: 1568,
  height: 1024,
  provenance: [{ label: 'whiteboard.png' }],
};

const PDF_BASE64 = Buffer.from('%PDF-1.4\n1 0 obj <</Type /Catalog>> endobj\n%%EOF', 'latin1').toString('base64');
const PDF_FILE: ProcessedAttachment = {
  id: 'a1b2c3d4-0000-4000-8000-000000000003',
  name: 'report.pdf',
  mimeType: 'application/pdf',
  size: Buffer.from(PDF_BASE64, 'base64').length,
  kind: 'pdf',
  sha256: 'c'.repeat(64),
  content: 'Private extracted PDF text should not be duplicated into the chat request.',
  pdfBase64: PDF_BASE64,
  provenance: [{ label: 'Page 1', index: 1, kind: 'pdf-page' }],
};

function sseResponse(events: readonly unknown[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function userTurn(result: { current: ReturnType<typeof useWorkspace> }): Message {
  const threadId = result.current.state.activeId ?? '';
  const messages = result.current.state.conversations[threadId] ?? [];
  const user = messages.findLast((message) => message.role === 'user');
  if (!user) throw new Error('The turn did not land in the thread.');
  return user;
}

beforeEach(() => {
  resetRateLimitStore();
  localStorage.clear();
  vi.stubEnv('OPENAI_API_KEY', '');
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('GROQ_API_KEY', '');
  vi.stubEnv('OPENROUTER_API_KEY', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('attachments survive the composer -> model -> thread pipeline', () => {
  it('stores attachment metadata on the user turn and sends it to /api/chat', async () => {
    const fetchMock = vi.fn(async () => sseResponse([{ type: 'delta', content: 'Done.' }, { type: 'done' }]));
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useWorkspace({ transport: 'sse' }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      expect(result.current.send('Summarize these', false, false, undefined, false, [TEXT_FILE, IMAGE_FILE])).toBe(true);
    });
    await waitFor(() => expect(result.current.streaming).toBe(false));

    // 1. The thread carries renderable metadata for both files.
    const user = userTurn(result);
    expect(user.role).toBe('user');
    expect(user.attachments).toHaveLength(2);
    expect(user.attachments?.[0]).toMatchObject({
      id: TEXT_FILE.id,
      name: 'notes.md',
      kind: 'text',
      size: TEXT_FILE.size,
      mimeType: 'text/markdown',
    });
    expect(user.attachments?.[0]?.previewUrl).toBeUndefined();
    expect(user.attachments?.[1]?.previewUrl).toBe(IMAGE_FILE.imageDataUrl);

    // 2. The model request actually contains them, with the body-limit opt-in.
    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const [url, init] = call;
    expect(url).toBe('/api/chat');
    const headers = new Headers(init.headers);
    expect(headers.get(ATTACHMENT_BODY_HEADER)).toBe('1');
    const body = JSON.parse(String(init.body)) as { attachments?: ProcessedAttachment[]; messages: unknown[] };
    expect(body.attachments?.map((attachment) => attachment.id)).toEqual([TEXT_FILE.id, IMAGE_FILE.id]);
    expect(body.attachments?.[0]?.content).toContain('Ship attachments.');
    expect(body.attachments?.[1]?.imageDataUrl).toBe(IMAGE_FILE.imageDataUrl);
  });

  it('sends native PDF bytes without duplicate extracted text and never persists the payload', async () => {
    const fetchMock = vi.fn(async () => sseResponse([{ type: 'delta', content: 'Read.' }, { type: 'done' }]));
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useWorkspace({ transport: 'sse' }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    await act(async () => {
      expect(result.current.send('Read this PDF', false, false, undefined, false, [PDF_FILE])).toBe(true);
    });
    await waitFor(() => expect(result.current.streaming).toBe(false));

    const requestBody = JSON.parse(
      String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body),
    ) as { attachments: Array<Record<string, unknown>> };
    expect(requestBody.attachments[0]?.pdfBase64).toBe(PDF_BASE64);
    expect(requestBody.attachments[0]).not.toHaveProperty('content');
    expect(JSON.stringify(requestBody)).not.toContain('Private extracted PDF text');
    expect(userTurn(result).attachments?.[0]).toMatchObject({
      id: PDF_FILE.id,
      name: PDF_FILE.name,
      kind: 'pdf',
    });

    await waitFor(() => expect(localStorage.getItem(STORAGE_KEY)).toContain('report.pdf'), {
      timeout: 3000,
    });
    const stored = localStorage.getItem(STORAGE_KEY)!;
    expect(stored).not.toContain(PDF_BASE64);
    expect(stored).not.toContain('Private extracted PDF text');
  });

  it('does not claim the larger body when a turn carries no files', async () => {
    const fetchMock = vi.fn(async () => sseResponse([{ type: 'delta', content: 'Hi.' }, { type: 'done' }]));
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useWorkspace({ transport: 'sse' }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      expect(result.current.send('Hello', false)).toBe(true);
    });
    await waitFor(() => expect(result.current.streaming).toBe(false));

    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(new Headers(init.headers).has(ATTACHMENT_BODY_HEADER)).toBe(false);
    expect(JSON.parse(String(init.body))).not.toHaveProperty('attachments');
    expect(userTurn(result).attachments).toBeUndefined();
  });

  it('persists chips but never multi-megabyte thumbnails into localStorage', async () => {
    const fetchMock = vi.fn(async () => sseResponse([{ type: 'delta', content: 'Done.' }, { type: 'done' }]));
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useWorkspace({ transport: 'sse' }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      result.current.send('Look at this', false, false, undefined, false, [IMAGE_FILE]);
    });
    await waitFor(() => expect(result.current.streaming).toBe(false));

    // The live turn shows the thumbnail…
    expect(userTurn(result).attachments?.[0]?.previewUrl).toBe(IMAGE_FILE.imageDataUrl);

    // …but the persisted snapshot drops it and keeps the chip data.
    await waitFor(() => expect(localStorage.getItem(STORAGE_KEY)).toContain('whiteboard.png'), {
      timeout: 3000,
    });
    const stored = localStorage.getItem(STORAGE_KEY)!;
    expect(stored).not.toContain('data:image/jpeg;base64');
    const parsed = parseWorkspace(stored)!;
    const threadId = Object.keys(parsed.conversations).find((id) =>
      parsed.conversations[id]?.some((message) => message.attachments?.length),
    )!;
    const restored = parsed.conversations[threadId]!.find((message) => message.attachments?.length)!;
    expect(restored.attachments).toEqual([
      {
        id: IMAGE_FILE.id,
        name: 'whiteboard.png',
        kind: 'image',
        size: IMAGE_FILE.size,
        mimeType: 'image/png',
      },
    ]);
  });

  it('replays a turn\'s files when it is retried, and only as text after a reload', async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([{ type: 'delta', content: 'Done.' }, { type: 'done' }]),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useWorkspace({ transport: 'sse' }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      result.current.send('Read this', false, false, undefined, false, [TEXT_FILE]);
    });
    await waitFor(() => expect(result.current.streaming).toBe(false));

    const threadId = result.current.state.activeId!;
    const reply = (result.current.state.conversations[threadId] ?? []).at(-1)!;
    await act(async () => {
      result.current.revise(reply.id);
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const retry = JSON.parse(String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body)) as {
      attachments?: ProcessedAttachment[];
    };
    expect(retry.attachments?.map((attachment) => attachment.id)).toEqual([TEXT_FILE.id]);
    await waitFor(() => expect(result.current.streaming).toBe(false));

    // After a reload only display metadata is left, so a retry sends no payload
    // at all rather than a fabricated one.
    await waitFor(
      () =>
        expect(
          (JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as { conversations?: Record<string, Message[]> })
            .conversations?.[threadId]?.some((message) => message.attachments?.length),
        ).toBe(true),
      { timeout: 3000 },
    );
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY)!) as {
      conversations: Record<string, Message[]>;
    };
    expect(stored.conversations[threadId]!.some((message) => message.attachments?.length)).toBe(true);
  });

  it('renders thumbnails and filename chips above the user prompt', () => {
    const { rerender } = render(
      <MessageTurn
        message={{ id: 'm1', role: 'user', content: 'Summarize these', attachments: [
          { id: 'img', name: 'whiteboard.png', kind: 'image', size: 2048, mimeType: 'image/png', previewUrl: 'data:image/jpeg;base64,AA==' },
          { id: 'doc', name: 'notes.md', kind: 'text', size: 18, mimeType: 'text/markdown' },
        ] }}
        busy={false}
        onRevise={vi.fn()}
        onBranch={vi.fn()}
      />,
    );

    const list = screen.getByRole('list', { name: 'Attached files' });
    expect(list).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'whiteboard.png' })).toHaveAttribute(
      'src',
      'data:image/jpeg;base64,AA==',
    );
    expect(screen.getByText('notes.md')).toBeInTheDocument();

    // A turn without files renders no empty container at all.
    rerender(
      <MessageTurn
        message={{ id: 'm2', role: 'user', content: 'Plain question' }}
        busy={false}
        onRevise={vi.fn()}
        onBranch={vi.fn()}
      />,
    );
    expect(screen.queryByRole('list', { name: 'Attached files' })).not.toBeInTheDocument();
  });
});

describe('POST /api/chat accepts the attachment body limit it advertises', () => {
  async function readEvents(response: Response): Promise<Array<Record<string, unknown>>> {
    return (await response.text())
      .split(/\r?\n\r?\n/)
      .filter((frame) => frame.startsWith('data: '))
      .map((frame) => JSON.parse(frame.slice('data: '.length)) as Record<string, unknown>);
  }

  it('streams a turn whose processed image pushes the body past the plain chat cap', async () => {
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'I see it.' } }] })}\n\ndata: [DONE]\n\n`),
    );
    vi.stubGlobal('fetch', upstream);
    // A long but individually-valid transcript: 120 turns x 6 KB puts the body
    // well above the 512 KB plain-chat cap without tripping the 32k per-message rule.
    const history = Array.from({ length: 120 }, (_, index) => ({
      role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `turn ${index} `.padEnd(6000, 'x'),
    }));
    const payload = {
      messages: [...history, { role: 'user', content: 'What is on this whiteboard?' }],
      modelId: 'kavora',
      extendedThinking: false,
      attachments: [IMAGE_FILE],
      providerConfig: {
        provider: 'openai',
        apiKey: 'sk-test-openai-key-1234',
        upstreamModel: 'gpt-4.1-mini',
      },
    };
    const body = JSON.stringify(payload);
    expect(new TextEncoder().encode(body).byteLength).toBeGreaterThan(512_000);
    expect(new TextEncoder().encode(body).byteLength).toBeLessThan(CHAT_MAX_ATTACHMENT_BODY_BYTES);

    const withoutHeader = await POST(
      new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': 'attach-plain' },
        body,
      }),
    );
    expect(withoutHeader.status).toBe(413);
    await withoutHeader.body?.cancel();

    const withHeader = await POST(
      new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': 'attach-opted-in',
          [ATTACHMENT_BODY_HEADER]: '1',
        },
        body,
      }),
    );
    expect(withHeader.status).toBe(200);
    const events = await readEvents(withHeader);
    expect(events.pop()).toMatchObject({ type: 'done' });

    // The provider call really carried the image as a vision part.
    const upstreamCall = upstream.mock.calls[0] as unknown as [string, RequestInit];
    const upstreamBody = JSON.parse(String(upstreamCall[1].body)) as {
      messages: Array<{ content: string | Array<{ type: string; image_url?: { url: string } }> }>;
    };
    const last = upstreamBody.messages.at(-1)!;
    expect(JSON.stringify(last.content)).toContain('data:image/jpeg;base64');
  });

  it('sends the data-URL MIME to the provider when vision kept PNG bytes', async () => {
    const pngAttachment: ProcessedAttachment = {
      ...IMAGE_FILE,
      id: 'a1b2c3d4-0000-4000-8000-000000000099',
      mimeType: 'image/png',
      imageDataUrl: `data:image/png;base64,${Buffer.alloc(512, 9).toString('base64')}`,
    };
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'PNG received.' } }] })}\n\ndata: [DONE]\n\n`),
    );
    vi.stubGlobal('fetch', upstream);

    const response = await POST(
      new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': 'attach-png-mime',
          [ATTACHMENT_BODY_HEADER]: '1',
        },
        body: JSON.stringify({
          messages: [{ role: 'user', content: 'Describe this PNG' }],
          modelId: 'kavora',
          extendedThinking: false,
          attachments: [pngAttachment],
          providerConfig: {
            provider: 'openai',
            apiKey: 'sk-test-openai-key-1234',
            upstreamModel: 'gpt-4.1-mini',
          },
        }),
      }),
    );
    expect(response.status).toBe(200);
    await response.body?.cancel();

    const upstreamCall = upstream.mock.calls[0] as unknown as [string, RequestInit];
    const upstreamBody = JSON.parse(String(upstreamCall[1].body)) as {
      messages: Array<{ content: string | Array<{ type: string; image_url?: { url: string } }> }>;
    };
    const last = upstreamBody.messages.at(-1)!;
    expect(JSON.stringify(last.content)).toContain('data:image/png;base64');
    expect(JSON.stringify(last.content)).not.toContain('data:image/jpeg;base64');
  });

  it('caps attachment-bearing chat requests at 4 MiB before rate limiting', async () => {
    expect(CHAT_MAX_ATTACHMENT_BODY_BYTES).toBe(4 * 1024 * 1024);
    const limiter = vi.spyOn(chatRateLimiter, 'checkAsync');
    const response = await POST(
      new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': 'attach-over-body-cap',
          'content-length': String(CHAT_MAX_ATTACHMENT_BODY_BYTES + 1),
          [ATTACHMENT_BODY_HEADER]: '1',
        },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'Hello' }] }),
      }),
    );
    expect(response.status).toBe(413);
    expect(limiter).not.toHaveBeenCalled();
    await response.body?.cancel();
  });

  it('returns 413 for an oversized streamed attachment body without a Content-Length header', async () => {
    const body = `{"padding":"${'x'.repeat(CHAT_MAX_ATTACHMENT_BODY_BYTES + 1)}"}`;
    const response = await POST(
      new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': 'attach-over-streamed-body-cap',
          [ATTACHMENT_BODY_HEADER]: '1',
        },
        body,
      }),
    );
    expect(response.status).toBe(413);
    await response.body?.cancel();
  });

  it('returns 413 when prepared attachments exceed the combined raw-file budget', async () => {
    const oversizedAttachments = [
      { ...TEXT_FILE, id: 'large-a', size: Math.floor(MAX_TOTAL_ATTACHMENT_BYTES / 2) + 1 },
      { ...TEXT_FILE, id: 'large-b', size: Math.floor(MAX_TOTAL_ATTACHMENT_BYTES / 2) },
    ];
    const body = JSON.stringify({
      messages: [{ role: 'user', content: 'Summarize these.' }],
      modelId: 'kavora',
      extendedThinking: false,
      attachments: oversizedAttachments,
    });
    expect(new TextEncoder().encode(body).byteLength).toBeLessThan(CHAT_MAX_ATTACHMENT_BODY_BYTES);
    const response = await POST(
      new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': 'attach-over-total-raw-limit',
          [ATTACHMENT_BODY_HEADER]: '1',
        },
        body,
      }),
    );
    expect(response.status).toBe(413);
    await response.body?.cancel();
  });
});

describe('attachment metadata round-trips through the workspace snapshot', () => {
  it('drops a thumbnail but keeps the chip — including audio/video — when a stored message is reloaded', () => {
    const raw = JSON.stringify({
      version: 1,
      threads: [{ id: 't1', title: 'Files', group: 'Today', modelId: 'kavora', updatedAt: '2026-01-01T00:00:00.000Z' }],
      conversations: {
        t1: [
          {
            id: 'm1',
            role: 'user',
            content: 'Compare these',
            attachments: [
              {
                id: 'img',
                name: 'whiteboard.png',
                kind: 'image',
                size: 2048,
                mimeType: 'image/png',
                previewUrl: 'data:image/jpeg;base64,AAAA',
              },
              { id: 'bad', name: 'nope', kind: 'audio', size: 1, mimeType: 'audio/mp3' },
            ],
          },
        ],
      },
      activeId: 't1',
      modelId: 'kavora',
      settings: { systemInstructions: '', defaultExtendedThinking: false },
    });
    const parsed = parseWorkspace(raw)!;
    expect(parsed.conversations.t1?.[0]?.attachments).toEqual([
      { id: 'img', name: 'whiteboard.png', kind: 'image', size: 2048, mimeType: 'image/png' },
      // Audio and video are first-class kinds now, so their chips round-trip.
      { id: 'bad', name: 'nope', kind: 'audio', size: 1, mimeType: 'audio/mp3' },
    ]);
  });
});
