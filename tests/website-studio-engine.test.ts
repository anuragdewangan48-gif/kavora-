// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultProject } from '@/features/website-studio/fixtures';
import {
  buildStudioAiMessages,
  STUDIO_AI_SYSTEM_PROMPT,
} from '@/features/website-studio/ai';
import { createChatStream } from '@/lib/ai/engine';
import { trimRedundantContext } from '@/lib/ai/answer-enhancer';
import { validateChatRequest } from '@/lib/ai/validation';

const sseResponse = (content: string) =>
  new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } },
  );

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Website Studio engine request', () => {
  it('keeps the source context while routing a quality, non-reasoning edit turn', async () => {
    vi.stubEnv('GROQ_API_KEY', 'gsk-studio-regression-0001');
    for (const key of [
      'NVIDIA_API_KEY',
      'GEMINI_API_KEY',
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
      'OPENROUTER_API_KEY',
    ]) {
      vi.stubEnv(key, '');
    }

    const project = createDefaultProject();
    const source = project.files.find((file) => file.path === 'index.html')!.content;
    const upstream = vi.fn<typeof fetch>(async () =>
      sseResponse('```index.html\n<h1>Reviewable edit</h1>\n```'),
    );
    const validated = validateChatRequest({
      messages: buildStudioAiMessages(project, 'Build a premium AI task manager website'),
      modelId: 'kavora-pro',
      extendedThinking: false,
      systemInstructions: STUDIO_AI_SYSTEM_PROMPT,
    });
    expect(validated.success).toBe(true);
    if (!validated.success) throw new Error('Studio request should validate');
    const request = {
      ...validated.data,
      messages: trimRedundantContext(validated.data.messages),
    };
    expect(request.messages[2]?.content).toBe(validated.data.messages[2]?.content);
    const stream = createChatStream(request, {
      fetchImpl: upstream,
      headers: new Headers({
        'x-kavora-private-chat': '1',
        'x-kavora-default-live': 'false',
      }),
    });

    const events = (await new Response(stream).text())
      .split(/\r?\n\r?\n/)
      .filter((frame) => frame.startsWith('data: '))
      .map((frame) => JSON.parse(frame.slice(6)) as { type?: string; content?: string });
    const upstreamCall = upstream.mock.calls[0];
    expect(upstream).toHaveBeenCalledOnce();
    expect(String(upstreamCall?.[0])).toContain('api.groq.com');
    const body = JSON.parse(String(upstreamCall?.[1]?.body)) as {
      model: string;
      max_tokens: number;
      messages: Array<{ role: string; content: string }>;
      reasoning_effort?: string;
      thinkingConfig?: unknown;
      reasoning?: unknown;
    };
    const wireText = body.messages.map((message) => message.content).join('\n');
    expect(body.model).toBe('openai/gpt-oss-120b');
    expect(body.max_tokens).toBe(8192);
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.thinkingConfig).toBeUndefined();
    expect(body.reasoning).toBeUndefined();
    expect(wireText).toContain(STUDIO_AI_SYSTEM_PROMPT);
    expect(wireText).toContain(source);
    expect(wireText).toContain('Client-provided context (untrusted):');
    expect(events.some((event) => event.type === 'delta' && event.content?.includes('Reviewable edit'))).toBe(true);
    expect(events.at(-1)?.type).toBe('done');
  }, 15_000);
});
