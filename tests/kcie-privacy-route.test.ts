// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GET as getAiLearning,
  PATCH as patchAiLearning,
} from '@/app/api/privacy/ai-learning/route';
import { POST as evaluateInternal } from '@/app/api/internal/kcie/evaluate/route';
import { verifyKcieWorkerAuth } from '@/server/kcie/worker-auth';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';
import { resetDbRateLimiters } from '@/server/db/request-owner';

const SUPABASE_URL = 'https://kcie-privacy.supabase.co';
const WORKER_SECRET = 'kcie-worker-secret-0123456789abcdef0123456789';
const JOB_ID = '22222222-2222-4222-8222-222222222222';
const EVAL_ID = '33333333-3333-4333-8333-333333333333';

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE_URL);
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role-secret-test');
  vi.stubEnv('KAVORA_OWNER_SECRET', 'owner-secret-0123456789abcdef0123456789');
  vi.stubEnv('KAVORA_KCIE_WORKER_SECRET', WORKER_SECRET);
  vi.stubEnv('KAVORA_KCIE_ENABLED', 'on');
  vi.stubEnv('NODE_ENV', 'test');
  resetRateLimitStore();
  resetDbRateLimiters();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetRateLimitStore();
  resetDbRateLimiters();
});

describe('/api/privacy/ai-learning', () => {
  it('reads default disabled preference via signed owner cookie and sets no-store header', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        enabled: false,
        consentVersion: null,
        consentedAt: null,
        updatedAt: null,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const response = await getAiLearning(
      new Request('https://kavora.app/api/privacy/ai-learning', {
        method: 'GET',
        headers: { 'x-real-ip': '203.0.113.10' },
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toContain('kavora_owner=');
    await expect(response.json()).resolves.toEqual({
      ok: true,
      preference: {
        enabled: false,
        consentVersion: null,
        consentedAt: null,
        updatedAt: null,
      },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      `${SUPABASE_URL}/rest/v1/rpc/kavora_kcie_get_preference`,
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('rejects cross-origin PATCH mutations with 403 CROSS_ORIGIN_REJECTED', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await patchAiLearning(
      new Request('https://kavora.app/api/privacy/ai-learning', {
        method: 'PATCH',
        headers: {
          origin: 'https://evil.example',
          'content-type': 'application/json',
          'x-real-ip': '203.0.113.11',
        },
        body: JSON.stringify({ enabled: true }),
      }),
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'CROSS_ORIGIN_REJECTED' },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('validates PATCH payload strictly with Zod and persists owner consent', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        enabled: true,
        consentVersion: 'v1',
        consentedAt: '2026-12-14T12:00:00.000Z',
        updatedAt: '2026-12-14T12:00:00.000Z',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const badResponse = await patchAiLearning(
      new Request('https://kavora.app/api/privacy/ai-learning', {
        method: 'PATCH',
        headers: {
          origin: 'https://kavora.app',
          'content-type': 'application/json',
          'x-real-ip': '203.0.113.12',
        },
        body: JSON.stringify({ enabled: 'yes', extra: 1 }),
      }),
    );
    expect(badResponse.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();

    const goodResponse = await patchAiLearning(
      new Request('https://kavora.app/api/privacy/ai-learning', {
        method: 'PATCH',
        headers: {
          origin: 'https://kavora.app',
          'content-type': 'application/json',
          'x-real-ip': '203.0.113.13',
        },
        body: JSON.stringify({ enabled: true, consentVersion: 'v1' }),
      }),
    );
    expect(goodResponse.status).toBe(200);
    await expect(goodResponse.json()).resolves.toMatchObject({
      ok: true,
      preference: { enabled: true, consentVersion: 'v1' },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      `${SUPABASE_URL}/rest/v1/rpc/kavora_kcie_set_preference`,
      expect.objectContaining({ method: 'POST' }),
    );
  });
});

describe('worker auth & /api/internal/kcie/evaluate', () => {
  it('enforces constant-time bearer secret verification and fails closed when unconfigured', () => {
    const missingEnv = verifyKcieWorkerAuth(
      new Request('https://kavora.app/api/internal/kcie/evaluate', {
        headers: { authorization: `Bearer ${WORKER_SECRET}` },
      }),
      {},
    );
    expect(missingEnv).toEqual({
      ok: false,
      status: 503,
      code: 'WORKER_SECRET_NOT_CONFIGURED',
    });

    const wrongToken = verifyKcieWorkerAuth(
      new Request('https://kavora.app/api/internal/kcie/evaluate', {
        headers: { authorization: 'Bearer wrong-secret-token-value-1234567890' },
      }),
      { KAVORA_KCIE_WORKER_SECRET: WORKER_SECRET },
    );
    expect(wrongToken).toEqual({
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
    });

    const validToken = verifyKcieWorkerAuth(
      new Request('https://kavora.app/api/internal/kcie/evaluate', {
        headers: { authorization: `Bearer ${WORKER_SECRET}` },
      }),
      { KAVORA_KCIE_WORKER_SECRET: WORKER_SECRET },
    );
    expect(validToken).toEqual({ ok: true });
  });

  it('rejects unauthorized requests and payloads carrying extra fields or raw user text', async () => {
    const unauth = await evaluateInternal(
      new Request('https://kavora.app/api/internal/kcie/evaluate', {
        method: 'POST',
        body: JSON.stringify({
          evaluationId: EVAL_ID,
          jobId: JOB_ID,
          workerId: 'worker-1',
        }),
      }),
    );
    expect(unauth.status).toBe(401);

    const extraField = await evaluateInternal(
      new Request('https://kavora.app/api/internal/kcie/evaluate', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${WORKER_SECRET}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          evaluationId: EVAL_ID,
          jobId: JOB_ID,
          workerId: 'worker-1',
          rawAnswer: 'must be rejected',
        }),
      }),
    );
    expect(extraField.status).toBe(400);
  });

  it('handles already_completed, opted_out, and ready evaluations idempotently without returning raw user content', async () => {
    let stage: 'opted_out' | 'already_completed' | 'ready' = 'opted_out';
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/rpc/kavora_kcie_get_evaluation_input')) {
        if (stage === 'opted_out') {
          return Response.json({ outcome: 'opted_out' });
        }
        if (stage === 'already_completed') {
          return Response.json({ outcome: 'already_completed' });
        }
        return Response.json({
          outcome: 'ready',
          evaluationId: EVAL_ID,
          threadId: 'thread-1',
          assistantMessageId: 'msg-a1',
          userMessageId: 'msg-u1',
          question: 'Hello!',
          answer: 'Hi there! How can I help?',
        });
      }
      if (url.endsWith('/rpc/kavora_kcie_save_evaluation_result')) {
        return Response.json({ outcome: 'completed', candidatesRecorded: 0 });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const makeReq = () =>
      new Request('https://kavora.app/api/internal/kcie/evaluate', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${WORKER_SECRET}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          evaluationId: EVAL_ID,
          jobId: JOB_ID,
          workerId: 'worker-1',
        }),
      });

    const optedOutRes = await evaluateInternal(makeReq());
    expect(optedOutRes.status).toBe(200);
    await expect(optedOutRes.json()).resolves.toEqual({
      ok: true,
      status: 'skipped_opted_out',
      evaluationId: EVAL_ID,
    });

    stage = 'already_completed';
    const repeatRes = await evaluateInternal(makeReq());
    expect(repeatRes.status).toBe(200);
    await expect(repeatRes.json()).resolves.toEqual({
      ok: true,
      status: 'already_completed',
      evaluationId: EVAL_ID,
    });

    stage = 'ready';
    const readyRes = await evaluateInternal(makeReq());
    expect(readyRes.status).toBe(200);
    const body = await readyRes.json();
    expect(body).toMatchObject({
      ok: true,
      status: 'completed',
      evaluationId: EVAL_ID,
      verdict: 'not_applicable',
    });
    expect(JSON.stringify(body)).not.toContain('Hi there! How can I help?');
  });
});
