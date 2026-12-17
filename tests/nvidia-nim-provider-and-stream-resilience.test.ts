/**
 * Spec: NVIDIA NIM as the default server provider, plus streaming resilience.
 *
 * NIM exposes an OpenAI-compatible Chat Completions API at
 * https://integrate.api.nvidia.com/v1, authenticated with a Bearer key from
 * NVIDIA_API_KEY. It is selected by default whenever that key is present.
 *
 * Stream resilience on POST /api/chat:
 *  - an upstream failure mid-stream must reach the client as a typed JSON
 *    error frame (`{"type":"error","code","message"}`) followed by a clean
 *    close, never as a transport error that leaves the UI waiting;
 *  - the error frame must never echo upstream text or credentials;
 *  - an idle stream keeps emitting `: ping` comments so intermediaries do not
 *    drop a long generation for inactivity.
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

import { maxDuration, POST } from '@/app/api/chat/route';
import { resolveProviderChain, resolveProviderConnection } from '@/lib/ai/engine';
import { providers, streamProvider } from '@/lib/ai/provider-client';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';
import { planSpeed } from '@/lib/ai/speed-router';
import type { ChatMessage } from '@/lib/ai/types';
import { evaluateProductionReadiness } from '@/server/config/prod-env-check';

const NVIDIA_KEY = 'nvapi-test-key-0000000001';
const NVIDIA_BASE = 'https://integrate.api.nvidia.com/v1';

function user(content: string): ChatMessage[] {
  return [{ role: 'user', content }];
}

beforeEach(() => {
  resetRateLimitStore();
  vi.stubEnv('OPENAI_API_KEY', '');
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('GROQ_API_KEY', '');
  vi.stubEnv('OPENROUTER_API_KEY', '');
  vi.stubEnv('NVIDIA_API_KEY', '');
  vi.stubEnv('KAVORA_PRIMARY_PROVIDER', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  createChatStreamMock.mockReset();
});

describe('NVIDIA NIM provider registry', () => {
  it('registers NIM as an OpenAI-compatible provider keyed by NVIDIA_API_KEY', () => {
    expect(providers.nvidia.env).toBe('NVIDIA_API_KEY');
    expect(providers.nvidia.base).toBe(NVIDIA_BASE);
    expect(providers.nvidia.models.length).toBeGreaterThanOrEqual(3);
    expect(providers.nvidia.models[0]).toBe('meta/llama-3.1-8b-instruct');
    for (const model of providers.nvidia.models) {
      expect(model).toMatch(/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/i);
    }
  });

  it('becomes the default server provider when its key is present', () => {
    vi.stubEnv('NVIDIA_API_KEY', NVIDIA_KEY);
    vi.stubEnv('GEMINI_API_KEY', 'gemini-server-key-0001');
    expect(resolveProviderConnection()).toMatchObject({
      provider: 'nvidia',
      apiKey: NVIDIA_KEY,
      model: providers.nvidia.models[1],
    });
  });

  it('still honours an explicit KAVORA_PRIMARY_PROVIDER over the NIM default', () => {
    vi.stubEnv('NVIDIA_API_KEY', NVIDIA_KEY);
    vi.stubEnv('GEMINI_API_KEY', 'gemini-server-key-0001');
    vi.stubEnv('KAVORA_PRIMARY_PROVIDER', 'gemini');
    expect(resolveProviderConnection()?.provider).toBe('gemini');
  });

  it('leads the deep lane chain and trails the quick lanes on the fast chain', () => {
    vi.stubEnv('NVIDIA_API_KEY', NVIDIA_KEY);
    vi.stubEnv('GROQ_API_KEY', 'gsk_test_key_0000000001');
    const request = { messages: user('Hello there.'), modelId: 'kavora-light' as const };
    const fast = resolveProviderChain(
      { ...request, extendedThinking: false },
      planSpeed({
        messages: user('Write a haiku about rain'),
        extendedThinking: false,
        modelId: 'kavora-light',
      }),
      true,
    );
    // Groq and Gemini lead the fast tier: a hung NVIDIA lane is the common
    // stall, so it must not sit in front of the quick lanes.
    expect(fast[0]?.provider).toBe('groq');
    expect(fast.map((lane) => lane.provider)).toContain('nvidia');

    const deep = resolveProviderChain(
      { ...request, extendedThinking: false },
      planSpeed({
        messages: user('Design a rate limiter for a multi-tenant API'),
        extendedThinking: false,
        modelId: 'kavora',
      }),
      true,
    );
    expect(deep[0]?.provider).toBe('nvidia');
  });

  it('flags a NEXT_PUBLIC_ copy of the NIM key as an exposed secret', () => {
    const report = evaluateProductionReadiness({
      NODE_ENV: 'production',
      NEXT_PUBLIC_NVIDIA_API_KEY: NVIDIA_KEY,
    } as NodeJS.ProcessEnv);
    expect(report.issues).toContain('SECRET_EXPOSED_NEXT_PUBLIC_NVIDIA_API_KEY');
  });
});

describe('NVIDIA NIM streaming wire format', () => {
  it('streams chat completions from the NIM base with Bearer auth and yields deltas', async () => {
    const sse =
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Hel' } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'lo' } }] })}\n\n` +
      'data: [DONE]\n\n';
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(sse));

    const chunks: string[] = [];
    for await (const chunk of streamProvider(
      { provider: 'nvidia', apiKey: NVIDIA_KEY, model: providers.nvidia.models[0] },
      [{ role: 'user', content: 'Say hello.' }],
      undefined,
      { fetchImpl },
    )) {
      chunks.push(chunk);
    }

    expect(chunks.join('')).toBe('Hello');
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(`${NVIDIA_BASE}/chat/completions`);
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: `Bearer ${NVIDIA_KEY}`,
    });
    const body = JSON.parse(String((init as RequestInit).body));
    expect(body).toMatchObject({ model: providers.nvidia.models[0], stream: true });
  });
});

describe('POST /api/chat stream resilience', () => {
  it('allows enough Vercel execution time for provider fallback', () => {
    expect(maxDuration).toBe(300);
  });

  function chatRequest(): Request {
    return new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': 'resilience-client' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'List five things.' }] }),
    });
  }

  it('turns a mid-stream upstream drop into a JSON error frame and closes cleanly', async () => {
    const leakedSecret = 'nvapi-leaked-upstream-secret-9999';
    let delivered = false;
    createChatStreamMock.mockImplementation(
      () =>
        new ReadableStream<Uint8Array>({
          // First item arrives, then the upstream connection drops.
          pull(controller) {
            if (!delivered) {
              delivered = true;
              controller.enqueue(
                new TextEncoder().encode('data: {"type":"delta","content":"1. First item\\n"}\n\n'),
              );
              return;
            }
            controller.error(new Error(`socket reset with ${leakedSecret}`));
          },
        }),
    );

    const response = await POST(chatRequest());
    // Must resolve (not hang) and must not surface as a transport error.
    const raw = await response.text();
    const events = raw
      .split(/\r?\n\r?\n/)
      .filter((frame) => frame.startsWith('data: '))
      .map((frame) => JSON.parse(frame.slice('data: '.length)) as Record<string, unknown>);

    expect(events[0]).toEqual({ type: 'delta', content: '1. First item\n' });
    const terminal = events.at(-1);
    expect(terminal).toMatchObject({ type: 'error', code: 'stream_error' });
    expect(typeof terminal?.message).toBe('string');
    expect(raw).not.toContain(leakedSecret);
    expect(raw).not.toContain('socket reset');
  });

  it('emits a : ping heartbeat while the upstream is silent', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    createChatStreamMock.mockImplementation(() => new ReadableStream<Uint8Array>({}));

    const response = await POST(chatRequest());
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toBe(': ready\n\n');

    // Ticks run every second; the comment ping is written every fifth tick.
    const pending = reader.read();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(decoder.decode((await pending).value)).toBe(': ping\n\n');

    await reader.cancel();
  });
});
