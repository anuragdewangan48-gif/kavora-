import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/live-token/route';
import { KAVORA_VOICE_SPOKEN_ONLY, KAVORA_VOICE_SYSTEM_PROMPT } from '@/config/persona';
import {
  DEFAULT_LIVE_MODEL,
  LIVE_SESSION_TEMPERATURE,
  LIVE_TOKEN_ENDPOINT,
} from '@/server/live/gemini-live';
import {
  LIVE_TOKEN_MAX_BODY_BYTES,
  LIVE_TOKEN_RATE_LIMIT,
  resetLiveTokenRateLimiter,
} from '@/server/live/rate-limits';

/** A standing key shaped like a real Gemini key. It must never appear in a response. */
const STANDING_KEY = 'AIzaSyAgent5StandingKeyNeverLeavesServer';
const EPHEMERAL_TOKEN = 'auth_tokens/ephemeral-agent5-single-use';

interface UpstreamCall {
  url: string;
  init?: RequestInit;
}

function stubUpstream(handler?: () => Response): UpstreamCall[] {
  const calls: UpstreamCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (handler) return handler();
      return Response.json({
        name: EPHEMERAL_TOKEN,
        expireTime: '2026-11-28T12:30:00Z',
        newSessionExpireTime: '2026-11-28T12:01:00Z',
      });
    }),
  );
  return calls;
}

function tokenRequest(
  body = '{}',
  options: { clientKey?: string; headers?: Record<string, string> } = {},
): Request {
  return new Request('http://localhost/api/live-token', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': options.clientKey ?? 'agent5-client',
      ...options.headers,
    },
    body,
  });
}

beforeEach(() => {
  resetLiveTokenRateLimiter();
  vi.stubEnv('GEMINI_API_KEY', STANDING_KEY);
  vi.stubEnv('KAVORA_LIVE_MODEL', '');
});

afterEach(() => {
  resetLiveTokenRateLimiter();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('POST /api/live-token', () => {
  it('returns a single-use ephemeral token and never the standing API key', async () => {
    const calls = stubUpstream();

    const response = await POST(tokenRequest());
    expect(response.status).toBe(200);

    const raw = await response.text();
    const payload = JSON.parse(raw) as Record<string, unknown>;

    expect(payload.token).toBe(EPHEMERAL_TOKEN);
    expect(payload.websocketUrl).toContain(`access_token=${encodeURIComponent(EPHEMERAL_TOKEN)}`);
    expect(payload.model).toBe(DEFAULT_LIVE_MODEL);

    // The raw key must not appear anywhere in the response, in any form.
    expect(raw).not.toContain(STANDING_KEY);
    expect(raw).not.toContain(encodeURIComponent(STANDING_KEY));
    expect(response.headers.get('cache-control')).toBe('no-store');

    // ...but it is used, once, as the upstream header.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(LIVE_TOKEN_ENDPOINT);
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers['x-goog-api-key']).toBe(STANDING_KEY);

    // The token is locked to the Kavora persona, temperature 0.3, audio, and the tool.
    const upstreamBody = JSON.parse(String(calls[0]!.init?.body)) as {
      uses: number;
      liveConnectConstraints: {
        model: string;
        config: {
          temperature: number;
          responseModalities: string[];
          systemInstruction: { parts: { text: string }[] };
          outputAudioTranscription: Record<string, never>;
          tools: { functionDeclarations: { name: string; description: string }[] }[];
        };
      };
    };
    expect(upstreamBody.uses).toBe(1);
    expect(upstreamBody.liveConnectConstraints.model).toBe(`models/${DEFAULT_LIVE_MODEL}`);
    expect(upstreamBody.liveConnectConstraints.config.temperature).toBe(LIVE_SESSION_TEMPERATURE);
    expect(upstreamBody.liveConnectConstraints.config.responseModalities).toEqual(['AUDIO']);
    expect(upstreamBody.liveConnectConstraints.config.systemInstruction.parts[0]!.text).toBe(
      KAVORA_VOICE_SYSTEM_PROMPT,
    );
    expect(upstreamBody.liveConnectConstraints.config.systemInstruction.parts[1]!.text).toBe(
      KAVORA_VOICE_SPOKEN_ONLY,
    );
    expect(upstreamBody.liveConnectConstraints.config.outputAudioTranscription).toEqual({});
    const declaration =
      upstreamBody.liveConnectConstraints.config.tools[0]!.functionDeclarations[0]!;
    expect(declaration.name).toBe('web_search');
    // The declaration must make the model's own live web capability explicit so
    // it never disclaims access to results its tool just fetched.
    expect(declaration.description).toContain('fetches live results from the internet');
    expect(declaration.description).toContain('full web search capabilities');
  });

  it('honours KAVORA_LIVE_MODEL when the deployment overrides the default', async () => {
    vi.stubEnv('KAVORA_LIVE_MODEL', 'gemini-3.1-flash-live-preview');
    const calls = stubUpstream();

    const response = await POST(tokenRequest('{}', { clientKey: 'model-client' }));
    expect(response.status).toBe(200);
    expect(((await response.json()) as { model: string }).model).toBe(
      'gemini-3.1-flash-live-preview',
    );

    const upstreamBody = JSON.parse(String(calls[0]!.init?.body)) as {
      liveConnectConstraints: { model: string };
    };
    expect(upstreamBody.liveConnectConstraints.model).toBe('models/gemini-3.1-flash-live-preview');
  });

  it('answers 429 once the per-client limit is exhausted', async () => {
    stubUpstream();

    for (let attempt = 0; attempt < LIVE_TOKEN_RATE_LIMIT; attempt += 1) {
      const ok = await POST(tokenRequest('{}', { clientKey: 'noisy-client' }));
      expect(ok.status).toBe(200);
    }

    const limited = await POST(tokenRequest('{}', { clientKey: 'noisy-client' }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();
    const payload = (await limited.json()) as { error: { code: string; message: string } };
    expect(payload.error.code).toBe('RATE_LIMITED');
    expect(JSON.stringify(payload)).not.toContain(STANDING_KEY);

    // A different client still has its own budget.
    const other = await POST(tokenRequest('{}', { clientKey: 'quiet-client' }));
    expect(other.status).toBe(200);
  });

  it('answers 413 for an oversized request body', async () => {
    const calls = stubUpstream();
    const oversized = JSON.stringify({ padding: 'x'.repeat(LIVE_TOKEN_MAX_BODY_BYTES + 256) });

    const response = await POST(tokenRequest(oversized, { clientKey: 'fat-client' }));
    expect(response.status).toBe(413);
    const payload = (await response.json()) as { error: { code: string } };
    expect(payload.error.code).toBe('PAYLOAD_TOO_LARGE');

    // Nothing reached the upstream service.
    expect(calls).toHaveLength(0);
  });

  it('answers 413 from the declared content-length before reading the body', async () => {
    const calls = stubUpstream();
    const response = await POST(
      tokenRequest('{}', {
        clientKey: 'declared-fat-client',
        headers: { 'content-length': String(LIVE_TOKEN_MAX_BODY_BYTES + 1) },
      }),
    );
    expect(response.status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  it('scopes the voice session to the server-issued owner cookie', async () => {
    stubUpstream();

    const first = await POST(tokenRequest('{}', { clientKey: 'owner-client' }));
    expect(first.status).toBe(200);
    const setCookie = first.headers.get('set-cookie');
    expect(setCookie).toContain('kavora_owner=');
    expect(setCookie).toContain('HttpOnly');

    // Presenting the issued cookie keeps the same owner and mints no new one.
    const cookieValue = setCookie!.split(';')[0]!;
    const second = await POST(
      tokenRequest('{}', { clientKey: 'owner-client', headers: { cookie: cookieValue } }),
    );
    expect(second.status).toBe(200);
    expect(second.headers.get('set-cookie')).toBeNull();
  });

  it('respects the KAVORA_SERVER_PROVIDERS=off kill switch', async () => {
    vi.stubEnv('KAVORA_SERVER_PROVIDERS', 'off');
    const calls = stubUpstream();

    const response = await POST(tokenRequest('{}', { clientKey: 'killed-client' }));
    expect(response.status).toBe(503);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      'LIVE_DISABLED',
    );
    expect(calls).toHaveLength(0);
  });

  it('answers 503 without touching upstream when no key is configured', async () => {
    vi.stubEnv('GEMINI_API_KEY', '');
    const calls = stubUpstream();

    const response = await POST(tokenRequest('{}', { clientKey: 'unconfigured-client' }));
    expect(response.status).toBe(503);
    const payload = (await response.json()) as { error: { code: string } };
    expect(payload.error.code).toBe('LIVE_NOT_CONFIGURED');
    expect(calls).toHaveLength(0);
  });

  it('answers 502 with a clean message when the upstream service fails', async () => {
    stubUpstream(() => new Response('{"error":{"message":"boom AIzaSy leak"}}', { status: 500 }));

    const response = await POST(tokenRequest('{}', { clientKey: 'upstream-fail-client' }));
    expect(response.status).toBe(502);
    const raw = await response.text();
    expect(raw).not.toContain(STANDING_KEY);
    expect(raw).not.toContain('boom');
    expect((JSON.parse(raw) as { error: { code: string } }).error.code).toBe('LIVE_UPSTREAM_ERROR');
  });

  it('rejects malformed JSON with 400', async () => {
    stubUpstream();
    const response = await POST(tokenRequest('{not json', { clientKey: 'bad-json-client' }));
    expect(response.status).toBe(400);
  });
});
