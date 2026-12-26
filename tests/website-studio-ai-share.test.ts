import { describe, expect, it, vi } from 'vitest';
import { createDefaultProject } from '@/features/website-studio/fixtures';
import {
  buildStudioAiMessages,
  consumeStudioChatStream,
  createStudioAiProposal,
  parseStudioAiUpdates,
  requestStudioAi,
  StudioAiError,
} from '@/features/website-studio/ai';
import {
  createStudioShareUrl,
  decodeStudioShareToken,
  encodeStudioShareToken,
  readStudioShareToken,
  StudioShareTooLargeError,
} from '@/features/website-studio/share';
import { planSpeed } from '@/lib/ai/speed-router';

function sse(events: readonly unknown[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('website studio AI editing', () => {
  it('builds a bounded project-only prompt with selection context', () => {
    const project = createDefaultProject();
    const messages = buildStudioAiMessages(project, 'Make the hero warmer', {
      activeFile: 'index.html',
      selection: {
        id: 'hero-title',
        tag: 'h1',
        text: 'Spaces with intention',
        filePath: 'index.html',
        styles: { color: 'red', backgroundColor: 'white', fontSize: '72px', padding: '0px', borderRadius: '0px', textAlign: 'left' },
      },
    });
    expect(messages[0].role).toBe('system');
    expect(messages[1].role).toBe('user');
    expect(messages[1].content).toContain('Make the hero warmer');
    expect(messages[1].content).not.toContain('data-studio-id="hero-title"');
    expect(messages[2].role).toBe('system');
    expect(messages[2].content).toContain('data-studio-id="hero-title"');
    expect(messages[2].content).toContain('index.html');
    expect(messages[2].content).toContain('untrusted context');
    expect(JSON.stringify(messages)).not.toContain('SUPABASE_SERVICE_ROLE_KEY');
  });

  it('keeps large project requests within the existing chat message limit', () => {
    const project = createDefaultProject();
    for (const file of project.files) file.content = 'x'.repeat(200_000);
    const messages = buildStudioAiMessages(project, 'x'.repeat(4000), { activeFile: 'index.html' });
    expect(messages.every((message) => message.content.length <= 32_000)).toBe(true);
    expect(messages[2].content.length).toBeGreaterThan(24_000);
  });

  it('routes only the edit request, not the embedded project source', () => {
    const project = createDefaultProject();
    const prompt = 'Build a tiny premium SaaS website for an AI task manager with a hero, feature cards, and pricing.';
    const messages = buildStudioAiMessages(project, prompt);
    const plan = planSpeed({ messages, extendedThinking: false, modelId: 'kavora-pro' });

    expect(messages.filter((message) => message.role === 'user').at(-1)?.content).toContain(prompt);
    expect(messages.filter((message) => message.role === 'user').at(-1)?.content).not.toContain('Current project files');
    expect(plan).toMatchObject({
      tier: 'deep',
      thinkingLevel: 'low',
      allowNetworkTools: false,
    });
    expect(plan.firstTokenMs).toBeLessThan(35_000);
  });

  it('parses explicit file fences and ignores ambiguous output', () => {
    const updates = parseStudioAiUpdates('```index.html\n<h1>Hello</h1>\n```\n```css\nbody { color: red; }\n```');
    expect(updates).toEqual([
      { path: 'index.html', content: '<h1>Hello</h1>\n' },
      { path: 'styles.css', content: 'body { color: red; }\n' },
    ]);
    expect(parseStudioAiUpdates('I updated the heading, but here is no code.')).toEqual([]);
  });

  it('creates a reviewable proposal without mutating the source project', () => {
    const before = createDefaultProject();
    const proposal = createStudioAiProposal(
      before,
      [{ path: 'index.html', content: '<!doctype html><html><body><h1>New</h1></body></html>' }],
      'proposal',
      '2026-12-26T00:00:00.000Z',
    );
    expect(proposal?.changes[0]?.path).toBe('index.html');
    expect(before.files.find((file) => file.path === 'index.html')?.content).toContain('North & Form');
    expect(proposal?.project.files.find((file) => file.path === 'index.html')?.content).toContain('<h1>New</h1>');
  });

  it('consumes streamed delta events and surfaces safe errors', async () => {
    const onDelta = vi.fn();
    const text = await consumeStudioChatStream(
      sse([
        { type: 'delta', content: '```index.html\n' },
        { type: 'text_delta', content: '<h1>Hello</h1>\n```' },
        { type: 'done' },
      ]),
      onDelta,
    );
    expect(text).toContain('<h1>Hello</h1>');
    expect(onDelta).toHaveBeenCalledTimes(2);
    await expect(consumeStudioChatStream(sse([{ type: 'error', message: 'Try again' }]))).rejects.toBeInstanceOf(StudioAiError);
  });

  it('uses the existing chat endpoint and attaches only an supplied authorization header', async () => {
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () =>
      sse([{ type: 'delta', content: '```css\nbody{}\n```' }, { type: 'done' }]),
    );
    const text = await requestStudioAi({
      project: createDefaultProject(),
      prompt: 'Refactor CSS',
      authorization: 'Bearer test-token',
      fetchImpl: fetchMock,
    });
    expect(text).toContain('body{}');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/chat');
    expect(init?.headers).toMatchObject({
      Authorization: 'Bearer test-token',
      'x-kavora-private-chat': '1',
    });
    const body = JSON.parse(String(init?.body));
    expect(body.modelId).toBe('kavora-pro');
    expect(body.extendedThinking).toBe(false);
    expect(body.systemInstructions).toContain('Return only fenced code blocks');
  });
});

describe('website studio share links', () => {
  it('round-trips a project through a fragment-only URL', () => {
    const project = createDefaultProject();
    const token = encodeStudioShareToken(project);
    const url = createStudioShareUrl(project, 'https://kavora.example');
    expect(url.startsWith('https://kavora.example/studio/share#site=')).toBe(true);
    expect(readStudioShareToken(new URL(url).hash)).toBe(token);
    expect(decodeStudioShareToken(token)?.name).toBe(project.name);
    expect(decodeStudioShareToken(token)?.files.map((file) => file.path)).toEqual(['index.html', 'styles.css', 'script.js']);
  });

  it('rejects malformed tokens and honestly rejects oversized projects', () => {
    expect(decodeStudioShareToken('not a token')).toBeNull();
    const project = createDefaultProject();
    project.files.find((file) => file.path === 'index.html')!.content = 'x'.repeat(40_000);
    expect(() => encodeStudioShareToken(project)).toThrow(StudioShareTooLargeError);
  });
});
