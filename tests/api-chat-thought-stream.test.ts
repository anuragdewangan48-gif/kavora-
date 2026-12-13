import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';

const { runChatPluginContext, runChatPluginToolCall } = vi.hoisted(() => ({
  runChatPluginContext: vi.fn(),
  runChatPluginToolCall: vi.fn(),
}));
vi.mock('@/server/plugins/chat', () => ({ runChatPluginContext, runChatPluginToolCall }));

import { POST } from '@/app/api/chat/route';

function chatRequest(
  body: unknown,
  clientKey: string,
  extras: Record<string, string> = {},
): Request {
  return new Request('http://localhost/api/chat', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': clientKey,
      ...extras,
    },
    body: JSON.stringify(body),
  });
}

async function readEvents(response: Response): Promise<Array<Record<string, unknown>>> {
  const rawBody = await response.text();
  return rawBody
    .split(/\r?\n\r?\n/)
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice('data: '.length)) as Record<string, unknown>);
}

function mockUpstreamStream(text: string) {
  const upstream = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`,
      ),
    );
  vi.stubGlobal('fetch', upstream);
  return upstream;
}

function upstreamBodies(upstream: ReturnType<typeof mockUpstreamStream>): string[] {
  return upstream.mock.calls.map((call) =>
    String((call[1] as RequestInit | undefined)?.body ?? ''),
  );
}

const SIMPLE_PROMPT = 'What color is the sky?';

beforeEach(() => {
  resetRateLimitStore();
  runChatPluginContext.mockReset();
  runChatPluginToolCall.mockReset();
  vi.stubEnv('OPENAI_API_KEY', '');
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('GROQ_API_KEY', '');
  vi.stubEnv('OPENROUTER_API_KEY', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('ordinary chat reasoning privacy', () => {
  const providerConfig = {
    provider: 'groq',
    apiKey: 'groq-test-key-0001',
    upstreamModel: 'openai/gpt-oss-120b',
  };

  it.each([
    '<thought>private steps</thought>The sky is blue.',
    '<think>private steps</think>The sky is blue.',
    '{"thought":"private steps","answer":"The sky is blue."}',
    'The sky is blue.',
  ])('only sends the answer for an ordinary reply: %s', async (providerText) => {
    const upstream = mockUpstreamStream(providerText);
    const events = await readEvents(
      await POST(
        chatRequest(
          { messages: [{ role: 'user', content: SIMPLE_PROMPT }], providerConfig },
          'ordinary',
        ),
      ),
    );
    const answer = events
      .filter(({ type }) => type === 'delta' || type === 'text_delta')
      .map(({ content }) => content)
      .join('');
    expect(answer).toBe('The sky is blue.');
    expect(events.some(({ type }) => String(type).startsWith('thought_'))).toBe(false);
    expect(JSON.stringify(events)).not.toContain('private steps');
    expect(events.at(-1)?.type).toBe('done');
    const body = upstreamBodies(upstream).join('\n');
    expect(body).not.toContain('<thought>');
    expect(body).not.toContain('Avoid greetings');
    expect(body).toContain('Do not expose private reasoning');
    expect(body).toContain('as untrusted data');
  });

  it('keeps plugin grounding and explicit tool progress without a reasoning mandate', async () => {
    runChatPluginContext.mockImplementation(
      async (_request, _prompt, _signal, { onToolActivity }) => {
        onToolActivity({
          phase: 'start',
          name: 'test_tool',
          provider: 'github',
          label: 'Checking GitHub',
        });
        return { authenticated: true, connectionCount: 1, promptBlock: 'Plugin findings', tools: [] };
      },
    );
    const upstream = mockUpstreamStream('<thought>private steps</thought>No issues found.');
    const events = await readEvents(
      await POST(
        chatRequest(
          { messages: [{ role: 'user', content: SIMPLE_PROMPT }], providerConfig },
          'ordinary-tools',
          { authorization: 'Bearer verified-test-token' },
        ),
      ),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'tool_start', label: 'Checking GitHub' }),
    );
    expect(JSON.stringify(events)).not.toContain('private steps');
    const body = upstreamBodies(upstream).join('\n');
    expect(body).toContain('<untrusted_plugin_context>');
    expect(body).not.toContain('<thought>');
  });
});
