// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/chat/route';
import { createDefaultProject } from '@/features/website-studio/fixtures';
import {
  buildStudioAiMessages,
  STUDIO_AI_SYSTEM_PROMPT,
} from '@/features/website-studio/ai';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';

const PROMPT =
  'Build a tiny, premium SaaS website for an AI task manager. Use a clean modern design, elegant typography, responsive layout, a beautiful hero section, feature cards, and pricing.';

function sseAnswer(content: string): Response {
  return new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

beforeEach(() => {
  resetRateLimitStore();
  for (const key of [
    'NVIDIA_API_KEY',
    'GEMINI_API_KEY',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'OPENROUTER_API_KEY',
  ]) {
    vi.stubEnv(key, '');
  }
  vi.stubEnv('GROQ_API_KEY', 'gsk-studio-route-test-0001');
  vi.stubEnv('KAVORA_KIR', 'on');
  vi.stubEnv('KAVORA_DISABLE_DEFAULT_LIVE', '1');
});

afterEach(() => {
  resetRateLimitStore();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Website Studio chat route', () => {
  it('keeps Studio private and sends the complete site context to the selected provider', async () => {
    const project = createDefaultProject();
    const source = project.files.find((file) => file.path === 'index.html')!.content;
    const upstream = vi.fn<typeof fetch>(async (input) => {
      if (!String(input).startsWith('https://api.groq.com/')) {
        throw new Error(`Unexpected outbound request: ${String(input)}`);
      }
      return sseAnswer('```index.html\n<h1>Reviewable SaaS edit</h1>\n```');
    });
    vi.stubGlobal('fetch', upstream);
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    const response = await POST(
      new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost',
          'x-forwarded-for': 'studio-route-regression',
          'x-kavora-private-chat': '1',
        },
        body: JSON.stringify({
          messages: buildStudioAiMessages(project, PROMPT),
          modelId: 'kavora-pro',
          extendedThinking: false,
          systemInstructions: STUDIO_AI_SYSTEM_PROMPT,
        }),
      }),
    );
    const raw = await response.text();
    expect(response.status).toBe(200);
    const events = raw
      .split(/\r?\n\r?\n/)
      .filter((frame) => frame.startsWith('data: '))
      .map((frame) => JSON.parse(frame.slice(6)) as { type?: string; content?: string });

    expect(upstream).toHaveBeenCalledOnce();
    const [, init] = upstream.mock.calls[0]!;
    const body = JSON.parse(String(init?.body)) as {
      model: string;
      messages: Array<{ content: string }>;
      reasoning_effort?: string;
    };
    const wireText = body.messages.map((message) => message.content).join('\n');
    expect(body.model).toBe('openai/gpt-oss-120b');
    expect(body.reasoning_effort).toBeUndefined();
    expect(wireText).toContain(STUDIO_AI_SYSTEM_PROMPT);
    expect(wireText).toContain(source);
    expect(wireText).toContain('Client-provided context (untrusted):');
    expect(events.some((event) => event.type === 'delta' && event.content?.includes('Reviewable SaaS edit'))).toBe(true);
    expect(events.at(-1)?.type).toBe('done');

    const turnTrace = info.mock.calls.find(([message]) => message === '[chat] turn')?.[1] as
      | Record<string, unknown>
      | undefined;
    expect(turnTrace).toMatchObject({
      model: 'kavora-pro',
      intelligenceRuntime: false,
      tier: 'deep',
      thinkingLevel: 'low',
    });
  });
});
