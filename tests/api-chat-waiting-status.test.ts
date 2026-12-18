import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/chat/route';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';
import { planSpeed } from '@/lib/ai/speed-router';
import type { ChatMessage } from '@/lib/ai/types';

/**
 * The route names a silent wait (`status` frames) instead of leaving the client
 * on a bare sweep, and escalates it on the same plan the engine uses for
 * failover: `waiting` at send, `still-waiting` at the first-token target, `slow`
 * at the lane's whole first-token budget. These tests pin that schedule and the
 * one rule that matters for honesty: the escalation stops the moment the turn
 * produces its own output.
 */

const decoder = new TextDecoder();

const MESSAGES: ChatMessage[] = [{ role: 'user', content: 'Explain binary search.' }];
const BYOK = {
  provider: 'groq',
  apiKey: 'groq-test-key-0001',
  upstreamModel: 'openai/gpt-oss-120b',
};

/** The plan the route computes for this exact request, so the test never
 *  hardcodes a budget that the router owns. */
const PLAN = planSpeed({
  messages: MESSAGES,
  extendedThinking: false,
  modelId: 'kavora',
  webSearch: false,
  hasAttachments: false,
});

function chatRequest(): Request {
  return new Request('http://localhost/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': 'status-client' },
    body: JSON.stringify({ messages: MESSAGES, modelId: 'kavora', providerConfig: BYOK }),
  });
}

beforeEach(() => {
  resetRateLimitStore();
  for (const key of [
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'GEMINI_API_KEY',
    'GROQ_API_KEY',
    'OPENROUTER_API_KEY',
  ]) {
    vi.stubEnv(key, '');
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('pre-first-token status frames', () => {
  it('names the wait and escalates it on the plan budget while the lane is silent', async () => {
    vi.useFakeTimers();
    // A lane that never answers: only the route's own timers can produce frames.
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(() => new Promise<Response>(() => undefined)));

    const response = await POST(chatRequest());
    const reader = response.body!.getReader();
    let seen = '';

    // Every SSE frame is its own chunk, so reads are collected in order.
    const read = async () => {
      const { value, done } = await reader.read();
      if (done) return false;
      seen += decoder.decode(value);
      return true;
    };

    await read();
    expect(seen).toContain(': ready');
    for (let attempt = 0; attempt < 4 && !seen.includes('"phase":"waiting"'); attempt += 1) {
      await read();
    }
    expect(seen).toContain('"type":"status"');
    expect(seen).toContain('"phase":"waiting"');
    expect(seen).toContain('Waiting for');

    await vi.advanceTimersByTimeAsync(PLAN.firstTokenTargetMs);
    for (let attempt = 0; attempt < 4 && !seen.includes('"phase":"still-waiting"'); attempt += 1) {
      await read();
    }
    expect(seen).toContain('"phase":"still-waiting"');

    await vi.advanceTimersByTimeAsync(PLAN.firstTokenMs - PLAN.firstTokenTargetMs);
    for (let attempt = 0; attempt < 8 && !seen.includes('"phase":"slow"'); attempt += 1) {
      await read();
    }
    expect(seen).toContain('"phase":"slow"');
    expect(seen).toContain('You can stop and retry');

    // Order is the contract: a client renders the newest phase it has seen.
    expect(seen.indexOf('"phase":"waiting"')).toBeLessThan(
      seen.indexOf('"phase":"still-waiting"'),
    );
    expect(seen.indexOf('"phase":"still-waiting"')).toBeLessThan(seen.indexOf('"phase":"slow"'));

    await reader.cancel();
  });

  it('stops escalating once the answer starts', async () => {
    vi.useFakeTimers();
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'Done.' } }] })}\n\ndata: [DONE]\n\n`,
      ),
    );
    vi.stubGlobal('fetch', upstream);

    const response = await POST(chatRequest());
    const reader = response.body!.getReader();
    let seen = '';

    // Drain the turn; the answer arrives immediately, so the wait is settled
    // before any budget timer could fire.
    for (let read = 0; read < 12; read += 1) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += decoder.decode(value);
    }
    expect(seen).toContain('Done.');

    // Advance well past both escalation deadlines: a settled turn stays quiet.
    await vi.advanceTimersByTimeAsync(PLAN.firstTokenMs + 5_000);
    expect(seen).not.toContain('"phase":"still-waiting"');
    expect(seen).not.toContain('"phase":"slow"');

    await reader.cancel();
  });
});
