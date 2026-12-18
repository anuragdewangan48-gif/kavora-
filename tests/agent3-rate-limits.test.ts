// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as postChat } from '@/app/api/chat/route';
import { POST as postTools, resetToolsGuards } from '@/app/api/tools/route';
import { POST as postResearch, resetResearchGuards } from '@/app/api/research/route';
import {
  ConcurrencyGuard,
  createRateLimiter,
  getClientKey,
  getUpstashConfig,
  isServerProvidersEnabled,
  resetRateLimitStore,
} from '@/lib/ai/rate-limit';
import { validateWorkflow, MAX_LIVE_WORKFLOW_STEPS } from '@/server/orchestrator/dag-runner';

const CLIENT = '203.0.113.7';

function req(url: string, body: unknown, headers: Record<string, string> = {}, raw = false): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-real-ip': CLIENT, ...headers },
    body: raw ? (body as string) : JSON.stringify(body),
  });
}

beforeEach(() => {
  resetRateLimitStore();
  resetToolsGuards();
  resetResearchGuards();
  vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', '');
  vi.stubEnv('KAVORA_SERVER_PROVIDERS', '');
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GROQ_API_KEY', 'OPENROUTER_API_KEY']) {
    vi.stubEnv(key, '');
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('429 rate limits', () => {
  it('tools: 31st request is 429', async () => {
    for (let i = 0; i < 30; i++) {
      const res = await postTools(req('http://t/api/tools', { tool: 'nope', input: {} }));
      expect(res.status).toBe(400);
    }
    const limited = await postTools(req('http://t/api/tools', { tool: 'nope', input: {} }));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  it('research: 21st request is 429', async () => {
    for (let i = 0; i < 20; i++) {
      const res = await postResearch(req('http://t/api/research', { query: ' ', depth: 'bad' }));
      expect(res.status).toBe(400);
    }
    const limited = await postResearch(req('http://t/api/research', { query: ' ', depth: 'bad' }));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  it('chat keeps its 30/min limit', async () => {
    const body = { messages: [{ role: 'user', content: 'Hello Kavora.' }] };
    for (let i = 0; i < 30; i++) {
      const res = await postChat(req('http://t/api/chat', body));
      expect(res.status).toBe(200);
      await res.arrayBuffer();
    }
    const limited = await postChat(req('http://t/api/chat', body));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
  });
});

describe('413 oversized bodies (before parsing)', () => {
  it.each([
    ['tools', postTools, 'http://t/api/tools', 128_000],
    ['research', postResearch, 'http://t/api/research', 256_000],
    ['chat', postChat, 'http://t/api/chat', 512_000],
  ])('%s: oversized non-JSON body is 413, not 400', async (_name, handler, url, max) => {
    const oversized = 'x'.repeat(max + 1);
    const res = await (handler as (r: Request) => Promise<Response>)(req(url, oversized, {}, true));
    expect(res.status).toBe(413);
  });

  it('tools: declared content-length over the cap is 413 without parsing', async () => {
    const res = await postTools(
      new Request('http://t/api/tools', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-real-ip': CLIENT, 'content-length': '999999999' },
        body: '{}',
      }),
    );
    expect(res.status).toBe(413);
  });
});

describe('platform-verified client key', () => {
  it('prefers x-vercel-forwarded-for / x-real-ip over a spoofed x-forwarded-for', () => {
    const spoofed = new Request('http://t/', {
      headers: { 'x-real-ip': '198.51.100.9', 'x-forwarded-for': 'spoofed-evil' },
    });
    expect(getClientKey(spoofed)).toBe('198.51.100.9');

    const vercel = new Request('http://t/', {
      headers: { 'x-vercel-forwarded-for': '198.51.100.10, 10.0.0.1', 'x-real-ip': '198.51.100.9' },
    });
    expect(getClientKey(vercel)).toBe('198.51.100.10');

    // Without a verified header, the last (proxy-appended) XFF entry wins, not the first.
    const xffOnly = new Request('http://t/', {
      headers: { 'x-forwarded-for': 'spoofed-evil, 198.51.100.11' },
    });
    expect(getClientKey(xffOnly)).toBe('198.51.100.11');
  });

  it('a spoofed x-forwarded-for does not create a new bucket', async () => {
    // Exhaust the tools bucket for the verified IP.
    for (let i = 0; i < 30; i++) {
      const res = await postTools(
        req('http://t/api/tools', {}, { 'x-forwarded-for': `evil-${i}` }),
      );
      expect(res.status).toBe(400);
    }
    // Same verified IP, brand-new spoofed XFF: still limited.
    const stillLimited = await postTools(
      req('http://t/api/tools', {}, { 'x-forwarded-for': 'brand-new-spoof' }),
    );
    expect(stillLimited.status).toBe(429);
    // Different verified IP, same spoofed XFF as before: fresh bucket.
    const fresh = await postTools(
      new Request('http://t/api/tools', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.99', 'x-forwarded-for': 'evil-0' },
        body: JSON.stringify({}),
      }),
    );
    expect(fresh.status).toBe(400);
  });
});

describe('step caps and guards', () => {
  it(`live steps are capped at ${MAX_LIVE_WORKFLOW_STEPS} per request`, async () => {
    const steps = Array.from({ length: MAX_LIVE_WORKFLOW_STEPS + 1 }, (_, i) => ({
      id: `l${i}`,
      dependsOn: i === 0 ? [] : [`l${i - 1}`],
      provider: 'openai',
      apiKey: 'test-secret-key-123',
      prompt: 'hi',
      maxTokens: 10,
    }));
    expect(() => validateWorkflow({ perRequestTokens: 1000, perPipelineTokens: 8000, steps })).toThrow();
  });

  it('concurrency guard caps concurrent callers', () => {
    const guard = new ConcurrencyGuard(2);
    expect(guard.tryAcquire('c1')).toBe(true);
    expect(guard.tryAcquire('c1')).toBe(true);
    expect(guard.tryAcquire('c1')).toBe(false);
    expect(guard.tryAcquire('c2')).toBe(true);
    guard.release('c1');
    expect(guard.tryAcquire('c1')).toBe(true);
  });

  it('daily budget is enforced by the daily limiter', async () => {
    const daily = createRateLimiter({ limit: 3, windowMs: 24 * 60 * 60 * 1000, prefix: 'test-daily' });
    expect((await daily.checkAsync('c')).allowed).toBe(true);
    expect((await daily.checkAsync('c')).allowed).toBe(true);
    expect((await daily.checkAsync('c')).allowed).toBe(true);
    expect((await daily.checkAsync('c')).allowed).toBe(false);
  });
});

describe('kill switch KAVORA_SERVER_PROVIDERS=off', () => {
  it('isServerProvidersEnabled parses the env', () => {
    expect(isServerProvidersEnabled({})).toBe(true);
    expect(isServerProvidersEnabled({ KAVORA_SERVER_PROVIDERS: 'off' })).toBe(false);
    expect(isServerProvidersEnabled({ KAVORA_SERVER_PROVIDERS: 'OFF' })).toBe(false);
    expect(isServerProvidersEnabled({ KAVORA_SERVER_PROVIDERS: 'on' })).toBe(true);
  });

  it('chat: server key is not used when off, BYOK still streams live', async () => {
    vi.stubEnv('KAVORA_SERVER_PROVIDERS', 'off');
    vi.stubEnv('OPENAI_API_KEY', 'server-secret-key-123');
    const upstream = vi.fn<typeof fetch>(async () =>
      new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Live answer' } }] })}\n\ndata: [DONE]\n\n`),
    );
    vi.stubGlobal('fetch', upstream);

    const readMeta = async (res: Response) => {
      const text = await res.text();
      const meta = text.split('\n\n').filter((f) => f.startsWith('data: ')).map((f) => JSON.parse(f.slice(6)) as { type: string; usage?: { mode: string } }).find((e) => e.type === 'meta');
      return meta?.usage?.mode;
    };

    const serverRes = await postChat(req('http://t/api/chat', { messages: [{ role: 'user', content: 'Quick question.' }] }));
    expect(serverRes.status).toBe(200);
    expect(await readMeta(serverRes)).toBe('synthesizer');
    expect(upstream.mock.calls.some(([url]) => String(url).startsWith('https://api.openai.com/'))).toBe(false);

    resetRateLimitStore();
    const byokRes = await postChat(
      req('http://t/api/chat', { messages: [{ role: 'user', content: 'Quick question.' }], providerConfig: { provider: 'openai', apiKey: 'byok-secret-key-123' } }),
    );
    expect(byokRes.status).toBe(200);
    expect(await readMeta(byokRes)).toBe('live');
    expect(upstream.mock.calls.filter(([url]) => String(url).startsWith('https://api.openai.com/'))).toHaveLength(1);
  });
});

describe('Upstash distributed limiter', () => {
  it('getUpstashConfig requires both url and token', () => {
    expect(getUpstashConfig({ url: 'https://x.upstash.io', token: 't' })).toEqual({ url: 'https://x.upstash.io', token: 't' });
    expect(getUpstashConfig({ url: 'https://x.upstash.io', token: '' })).toBeNull();
    expect(getUpstashConfig({ url: '', token: 't' })).toBeNull();
  });

  it('checkAsync uses Upstash REST via fetch when configured', async () => {
    let count = 0;
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      count += 1;
      return Response.json({ result: [count, 60_000] });
    });
    const limiter = createRateLimiter({ limit: 2, windowMs: 60_000, prefix: 'test', fetchImpl, upstashUrl: 'https://x.upstash.io', upstashToken: 'tok' });
    expect((await limiter.checkAsync('client-a')).allowed).toBe(true);
    expect((await limiter.checkAsync('client-a')).allowed).toBe(true);
    const third = await limiter.checkAsync('client-a');
    expect(third.allowed).toBe(false);
    expect(third.remaining).toBe(0);
    expect(third.retryAfterMs).toBeGreaterThan(0);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const [, init] = fetchImpl.mock.calls[0] ?? [];
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer tok');
    expect(String(init?.body)).toContain('EVAL');
  });

  it('falls back to in-memory when Upstash is unset', async () => {
    const limiter = createRateLimiter({ limit: 2, windowMs: 60_000, prefix: 'test-fallback' });
    expect((await limiter.checkAsync('client-b')).allowed).toBe(true);
    expect((await limiter.checkAsync('client-b')).allowed).toBe(true);
    expect((await limiter.checkAsync('client-b')).allowed).toBe(false);
    // Sync check shares the same in-memory store.
    expect(limiter.check('client-b').allowed).toBe(false);
  });

  it('falls back to in-memory when Upstash fetch fails', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => { throw new Error('redis down'); });
    const limiter = createRateLimiter({ limit: 1, windowMs: 60_000, prefix: 'test-fail', fetchImpl, upstashUrl: 'https://x.upstash.io', upstashToken: 'tok' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect((await limiter.checkAsync('client-c')).allowed).toBe(true);
    expect((await limiter.checkAsync('client-c')).allowed).toBe(false);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('bounds a stalled Upstash request and falls back to memory', async () => {
    const fetchImpl = vi.fn<typeof fetch>((_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      }),
    );
    const limiter = createRateLimiter({
      limit: 1,
      windowMs: 60_000,
      prefix: 'test-timeout',
      fetchImpl,
      upstashUrl: 'https://x.upstash.io',
      upstashToken: 'tok',
      upstashTimeoutMs: 5,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect((await limiter.checkAsync('client-timeout')).allowed).toBe(true);
    expect((await limiter.checkAsync('client-timeout')).allowed).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('legacy sync signatures still work', () => {
    const limiter = createRateLimiter({ limit: 1 });
    expect(limiter.check('x').allowed).toBe(true);
    expect(limiter.check('x').allowed).toBe(false);
    limiter.reset('x');
    expect(limiter.check('x').allowed).toBe(true);
  });
});
