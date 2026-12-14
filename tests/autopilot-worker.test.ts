import { describe, expect, it, vi } from 'vitest';
import {
  createJobHandler,
  createRpcClient,
  parseClaimResponse,
  readWorkerConfig,
  runWorker,
} from '../scripts/autopilot-worker.mjs';

const enabledEnv = {
  AUTOPILOT_WORKER_ENABLED: 'on',
  SUPABASE_URL: 'https://project.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
};

const kcieEnabledEnv = {
  ...enabledEnv,
  KAVORA_KCIE_ENABLED: 'on',
  KAVORA_APP_BASE_URL: 'https://kavora.example.com',
  KAVORA_KCIE_WORKER_SECRET: 'worker-secret-0123456789abcdef0123456789',
};

const VALID_EVAL_ID = '44444444-4444-4444-8444-444444444444';

describe('autopilot worker configuration', () => {
  it('fails closed unless explicitly enabled', () => {
    expect(() => readWorkerConfig({ ...enabledEnv, AUTOPILOT_WORKER_ENABLED: 'off' })).toThrow(
      'autopilot_worker_disabled',
    );
  });

  it('requires server-only Supabase credentials and HTTPS', () => {
    expect(() => readWorkerConfig({ ...enabledEnv, SUPABASE_SERVICE_ROLE_KEY: '' })).toThrow(
      'missing_worker_database_configuration',
    );
    expect(() =>
      readWorkerConfig({ ...enabledEnv, SUPABASE_URL: 'http://db.example.com' }),
    ).toThrow('supabase_url_must_use_https');
    expect(() =>
      readWorkerConfig({ ...enabledEnv, SUPABASE_URL: 'https://user:pass@db.example.com' }),
    ).toThrow('invalid_supabase_url');
  });

  it('rejects invalid polling and lease values', () => {
    expect(() => readWorkerConfig({ ...enabledEnv, AUTOPILOT_POLL_INTERVAL_MS: '0' })).toThrow(
      'invalid_autopilot_poll_interval_ms',
    );
    expect(() => readWorkerConfig({ ...enabledEnv, AUTOPILOT_LEASE_SECONDS: '10' })).toThrow(
      'invalid_autopilot_lease_seconds',
    );
  });

  it('uses bounded defaults and accepts a local development URL', () => {
    expect(
      readWorkerConfig({
        ...enabledEnv,
        SUPABASE_URL: 'http://127.0.0.1:54321',
        NODE_ENV: 'development',
        AUTOPILOT_WORKER_ID: 'test-worker',
      }),
    ).toMatchObject({
      supabaseUrl: 'http://127.0.0.1:54321',
      workerId: expect.stringMatching(/^test-worker-/),
      pollIntervalMs: 5000,
      leaseSeconds: 300,
      kcieEnabled: false,
    });
  });

  it('requires HTTPS app base URL and strong worker secret when KCIE is enabled', () => {
    expect(() =>
      readWorkerConfig({ ...enabledEnv, KAVORA_KCIE_ENABLED: 'on' }),
    ).toThrow('missing_kcie_worker_configuration');

    expect(() =>
      readWorkerConfig({
        ...kcieEnabledEnv,
        KAVORA_APP_BASE_URL: 'http://kavora.example.com',
      }),
    ).toThrow('kavora_app_base_url_must_use_https');

    expect(readWorkerConfig(kcieEnabledEnv)).toMatchObject({
      kcieEnabled: true,
      appBaseUrl: 'https://kavora.example.com',
      kcieScanBatchLimit: 50,
    });
  });
});

describe('autopilot worker RPC client', () => {
  it('uses the service role only in server-side request headers', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify([{ job_id: 'job-1' }]), { status: 200 }));
    const callRpc = createRpcClient({
      supabaseUrl: 'https://project.supabase.co',
      serviceRoleKey: 'server-only-key',
      fetchImpl,
    });

    await expect(
      callRpc('kavora_autopilot_claim_job', { p_worker_id: 'worker-1' }),
    ).resolves.toEqual([{ job_id: 'job-1' }]);

    const [url, options] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe('https://project.supabase.co/rest/v1/rpc/kavora_autopilot_claim_job');
    expect(options.headers.apikey).toBe('server-only-key');
    expect(options.headers.authorization).toBe('Bearer server-only-key');
    expect(options.body).toBe(JSON.stringify({ p_worker_id: 'worker-1' }));
  });

  it('does not expose response bodies in database errors', async () => {
    const callRpc = createRpcClient({
      supabaseUrl: 'https://project.supabase.co',
      serviceRoleKey: 'server-only-key',
      fetchImpl: vi.fn().mockResolvedValue(new Response('private response body', { status: 500 })),
    });

    await expect(callRpc('kavora_autopilot_claim_job', {})).rejects.toThrow(
      'supabase_rpc_failed_500',
    );
  });

  it('only calls known worker RPC functions', async () => {
    const fetchImpl = vi.fn();
    const callRpc = createRpcClient({
      supabaseUrl: 'https://project.supabase.co',
      serviceRoleKey: 'server-only-key',
      fetchImpl,
    });

    await expect(callRpc('arbitrary_function', {})).rejects.toThrow('unsupported_autopilot_rpc');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('autopilot job handlers', () => {
  it('records heartbeat jobs and rejects unknown job types', async () => {
    const handler = createJobHandler();
    await expect(
      handler({
        job_id: 'heartbeat-1',
        job_type: 'worker_heartbeat',
        payload: {},
      }),
    ).resolves.toMatchObject({ status: 'ok' });
    await expect(
      handler({
        job_id: 'unknown-1',
        job_type: 'arbitrary_code',
        payload: {},
      }),
    ).rejects.toThrow('unsupported_job_type');
  });

  it('skips kcie_scan and kcie_evaluate cleanly when KAVORA_KCIE_ENABLED is off', async () => {
    const controller = new AbortController();
    let claimStep = 0;
    const completedPayloads: Array<Record<string, unknown>> = [];

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const fnName = url.pathname.split('/').at(-1);
      if (fnName === 'kavora_autopilot_claim_job') {
        claimStep += 1;
        if (claimStep === 1) {
          return Response.json([
            { job_id: 'scan-1', job_type: 'kcie_scan', payload: {} },
          ]);
        }
        if (claimStep === 2) {
          return Response.json([
            {
              job_id: 'eval-1',
              job_type: 'kcie_evaluate',
              payload: { evaluation_id: VALID_EVAL_ID },
            },
          ]);
        }
        controller.abort();
        return Response.json([]);
      }
      if (fnName === 'kavora_autopilot_complete_job') {
        completedPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json(true);
      }
      if (fnName === 'kavora_autopilot_release_worker') {
        return Response.json(true);
      }
      throw new Error(`unexpected call to ${url.href}`);
    });

    const config = readWorkerConfig(enabledEnv);
    await runWorker(config, { fetchImpl, signal: controller.signal });

    expect(completedPayloads).toHaveLength(2);
    expect(completedPayloads[0]?.p_result).toMatchObject({ status: 'skipped_disabled' });
    expect(completedPayloads[1]?.p_result).toMatchObject({ status: 'skipped_disabled' });
  });

  it('executes kcie_scan via bounded RPC and kcie_evaluate via authenticated internal route', async () => {
    const controller = new AbortController();
    let claimStep = 0;
    const completedPayloads: Array<Record<string, unknown>> = [];
    const internalEvaluateBodies: Array<Record<string, unknown>> = [];

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/internal/kcie/evaluate') {
        expect(init?.redirect).toBe('error');
        expect(init?.cache).toBe('no-store');
        internalEvaluateBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({
          ok: true,
          status: 'completed',
          evaluationId: VALID_EVAL_ID,
          verdict: 'supported',
        });
      }

      const fnName = url.pathname.split('/').at(-1);
      if (fnName === 'kavora_autopilot_claim_job') {
        claimStep += 1;
        if (claimStep === 1) {
          return Response.json([
            { job_id: 'scan-1', job_type: 'kcie_scan', payload: {} },
          ]);
        }
        if (claimStep === 2) {
          return Response.json([
            {
              job_id: 'eval-job-1',
              job_type: 'kcie_evaluate',
              payload: { evaluation_id: VALID_EVAL_ID },
            },
          ]);
        }
        controller.abort();
        return Response.json([]);
      }
      if (fnName === 'kavora_kcie_enqueue_pending_evaluations') {
        expect(JSON.parse(String(init?.body))).toEqual({ p_batch_limit: 50 });
        return Response.json({ enqueued: 3, expiredCandidates: 1 });
      }
      if (fnName === 'kavora_autopilot_complete_job') {
        completedPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json(true);
      }
      if (fnName === 'kavora_autopilot_release_worker') {
        return Response.json(true);
      }
      throw new Error(`unexpected call to ${url.href}`);
    });

    const config = readWorkerConfig({
      ...kcieEnabledEnv,
      AUTOPILOT_WORKER_ID: 'worker-node-1',
    });
    await runWorker(config, { fetchImpl, signal: controller.signal });

    expect(completedPayloads).toHaveLength(2);
    expect(completedPayloads[0]?.p_result).toMatchObject({
      status: 'ok',
      enqueued: 3,
      expired_candidates: 1,
    });
    expect(completedPayloads[1]?.p_result).toMatchObject({
      status: 'completed',
      evaluation_id: VALID_EVAL_ID,
      verdict: 'supported',
    });
    expect(internalEvaluateBodies).toEqual([
      {
        evaluationId: VALID_EVAL_ID,
        jobId: 'eval-job-1',
        workerId: config.workerId,
      },
    ]);
  });

  it('treats skipped_deleted and skipped_opted_out as clean completions and retries 429/5xx', async () => {
    const controller = new AbortController();
    let claimStep = 0;
    const completedJobs: string[] = [];
    const failedErrorCodes: string[] = [];

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/internal/kcie/evaluate') {
        const parsed = JSON.parse(String(init?.body)) as { jobId: string };
        if (parsed.jobId === 'eval-job-2') {
          return Response.json({
            ok: true,
            status: 'skipped_opted_out',
            evaluationId: VALID_EVAL_ID,
          });
        }
        if (parsed.jobId === 'eval-job-3') {
          return new Response('rate limited', { status: 429 });
        }
        return new Response('upstream error', { status: 503 });
      }

      const fnName = url.pathname.split('/').at(-1);
      if (fnName === 'kavora_autopilot_claim_job') {
        claimStep += 1;
        if (claimStep <= 3) {
          return Response.json([
            {
              job_id: `eval-job-${claimStep + 1}`,
              job_type: 'kcie_evaluate',
              payload: { evaluation_id: VALID_EVAL_ID },
            },
          ]);
        }
        controller.abort();
        return Response.json([]);
      }
      if (fnName === 'kavora_autopilot_complete_job') {
        const body = JSON.parse(String(init?.body)) as { p_job_id: string };
        completedJobs.push(body.p_job_id);
        return Response.json(true);
      }
      if (fnName === 'kavora_autopilot_fail_job') {
        const body = JSON.parse(String(init?.body)) as { p_error_code: string };
        failedErrorCodes.push(body.p_error_code);
        return Response.json('queued');
      }
      if (fnName === 'kavora_autopilot_release_worker') {
        return Response.json(true);
      }
      throw new Error(`unexpected call to ${url.href}`);
    });

    const config = readWorkerConfig(kcieEnabledEnv);
    await runWorker(config, { fetchImpl, signal: controller.signal });

    expect(completedJobs).toEqual(['eval-job-2']);
    expect(failedErrorCodes).toEqual(['kcie_rate_limited', 'kcie_http_503']);
  });

  it('validates claim responses rather than treating malformed data as an empty queue', () => {
    expect(parseClaimResponse([])).toBeNull();
    expect(
      parseClaimResponse([
        {
          job_id: 'heartbeat-1',
          job_type: 'worker_heartbeat',
          payload: {},
        },
      ]),
    ).toMatchObject({ job_id: 'heartbeat-1' });
    expect(() => parseClaimResponse({ job_id: 'heartbeat-1' })).toThrow('invalid_claim_response');
    expect(() => parseClaimResponse([null])).toThrow('invalid_claim_response');
  });
});

describe('autopilot worker lifecycle', () => {
  it('claims and completes a job before releasing during shutdown', async () => {
    const controller = new AbortController();
    let claimCount = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const functionName = new URL(String(input)).pathname.split('/').at(-1);
      if (functionName === 'kavora_autopilot_claim_job') {
        claimCount += 1;
        if (claimCount === 1) {
          return new Response(
            JSON.stringify([
              {
                job_id: 'heartbeat-1',
                job_type: 'worker_heartbeat',
                payload: {},
              },
            ]),
            { status: 200 },
          );
        }
        controller.abort();
        return new Response('[]', { status: 200 });
      }

      return new Response('true', { status: 200 });
    });

    await runWorker(
      {
        supabaseUrl: 'https://project.supabase.co',
        serviceRoleKey: 'server-only-key',
        workerId: 'test-worker-id',
        pollIntervalMs: 1000,
        leaseSeconds: 30,
      },
      { fetchImpl, signal: controller.signal },
    );

    const calledFunctions = fetchImpl.mock.calls.map(([input]) =>
      new URL(String(input)).pathname.split('/').at(-1),
    );
    expect(calledFunctions).toContain('kavora_autopilot_complete_job');
    expect(calledFunctions.at(-1)).toBe('kavora_autopilot_release_worker');
  });
});

describe('worker credential transport policy', () => {
  it.each([
    { NODE_ENV: 'production' },
    { NODE_ENV: undefined },
    { NODE_ENV: 'test', VERCEL_ENV: 'preview' },
  ])('denies loopback HTTP outside explicit local development/test (%j)', (env) => {
    expect(() =>
      readWorkerConfig({ ...enabledEnv, ...env, SUPABASE_URL: 'http://127.0.0.1:54321' }),
    ).toThrow('supabase_url_must_use_https');
  });

  it('rechecks raw RPC client configuration instead of trusting its caller', () => {
    expect(() =>
      createRpcClient({
        supabaseUrl: 'http://project.supabase.co',
        serviceRoleKey: 'synthetic-private-service-key',
      }),
    ).toThrow('invalid_worker_database_configuration');
  });

  it('disables HTTP redirects and cache for credentialed RPCs', async () => {
    const network = vi.fn(async (_input: unknown, init?: RequestInit) => {
      expect(init?.redirect).toBe('error');
      expect(init?.cache).toBe('no-store');
      return Response.json(true);
    });
    const rpc = createRpcClient({
      supabaseUrl: 'https://project.supabase.co',
      serviceRoleKey: 'synthetic-private-service-key',
      fetchImpl: network,
    });
    await expect(rpc('kavora_autopilot_claim_job', {})).resolves.toBe(true);
  });
});
