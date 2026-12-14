import { isSecureSupabaseUrl } from '../src/server/supabase/url-policy.ts';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const REQUEST_TIMEOUT_MS = 10_000;
const KCIE_EVALUATE_TIMEOUT_MS = 30_000;
const UUID_V4_LIKE_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ALLOWED_RPC_FUNCTIONS = new Set([
  'kavora_autopilot_claim_job',
  'kavora_autopilot_complete_job',
  'kavora_autopilot_fail_job',
  'kavora_autopilot_release_worker',
  'kavora_autopilot_renew_job_lease',
  'kavora_kcie_enqueue_pending_evaluations',
]);

function readInteger(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`invalid_${name.toLowerCase()}`);

  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`invalid_${name.toLowerCase()}`);
  }
  return value;
}

function readKcieWorkerConfig(env) {
  const kcieEnabled = env.KAVORA_KCIE_ENABLED?.trim().toLowerCase() === 'on';
  if (!kcieEnabled) {
    return {
      kcieEnabled: false,
      appBaseUrl: null,
      kcieWorkerSecret: null,
      kcieScanBatchLimit: 50,
    };
  }

  const rawBaseUrl = env.KAVORA_APP_BASE_URL?.trim();
  const workerSecret = env.KAVORA_KCIE_WORKER_SECRET?.trim();
  if (!rawBaseUrl || !workerSecret || workerSecret.length < 24) {
    throw new Error('missing_kcie_worker_configuration');
  }

  let parsedBaseUrl;
  try {
    parsedBaseUrl = new URL(rawBaseUrl);
  } catch {
    throw new Error('invalid_kavora_app_base_url');
  }

  if (
    parsedBaseUrl.username ||
    parsedBaseUrl.password ||
    parsedBaseUrl.pathname !== '/' ||
    parsedBaseUrl.search ||
    parsedBaseUrl.hash
  ) {
    throw new Error('invalid_kavora_app_base_url');
  }

  if (!isSecureSupabaseUrl(rawBaseUrl, env)) {
    throw new Error('kavora_app_base_url_must_use_https');
  }

  return {
    kcieEnabled: true,
    appBaseUrl: parsedBaseUrl.origin,
    kcieWorkerSecret: workerSecret,
    kcieScanBatchLimit: readInteger(env, 'KAVORA_KCIE_SCAN_BATCH_LIMIT', 50, 1, 50),
  };
}

export function readWorkerConfig(env = process.env) {
  if (env.AUTOPILOT_WORKER_ENABLED !== 'on') {
    throw new Error('autopilot_worker_disabled');
  }

  const supabaseUrl = env.SUPABASE_URL;
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error('missing_worker_database_configuration');
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(supabaseUrl);
  } catch {
    throw new Error('invalid_supabase_url');
  }

  if (
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.pathname !== '/' ||
    parsedUrl.search ||
    parsedUrl.hash
  ) {
    throw new Error('invalid_supabase_url');
  }

  if (!isSecureSupabaseUrl(supabaseUrl, env)) {
    throw new Error('supabase_url_must_use_https');
  }

  const workerId = `${env.AUTOPILOT_WORKER_ID || hostname()}-${randomUUID()}`;
  if (workerId.length < 1 || workerId.length > 128) {
    throw new Error('invalid_autopilot_worker_id');
  }

  const kcie = readKcieWorkerConfig(env);

  return {
    supabaseUrl: parsedUrl.origin,
    serviceRoleKey,
    workerId,
    pollIntervalMs: readInteger(env, 'AUTOPILOT_POLL_INTERVAL_MS', 5000, 1000, 60_000),
    leaseSeconds: readInteger(env, 'AUTOPILOT_LEASE_SECONDS', 300, 30, 3600),
    ...kcie,
  };
}

export function createRpcClient({
  supabaseUrl,
  serviceRoleKey,
  fetchImpl = fetch,
  env = process.env,
}) {
  if (
    !isSecureSupabaseUrl(supabaseUrl, env) ||
    !serviceRoleKey?.trim() ||
    new URL(supabaseUrl).pathname !== '/'
  ) {
    throw new Error('invalid_worker_database_configuration');
  }
  return async function callRpc(functionName, body) {
    if (!ALLOWED_RPC_FUNCTIONS.has(functionName)) {
      throw new Error('unsupported_autopilot_rpc');
    }

    const response = await fetchImpl(new URL(`/rest/v1/rpc/${functionName}`, supabaseUrl), {
      method: 'POST',
      headers: {
        apikey: serviceRoleKey,
        authorization: `Bearer ${serviceRoleKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: 'error',
      cache: 'no-store',
    });

    if (!response.ok) {
      const error = new Error(`supabase_rpc_failed_${response.status}`);
      error.code = `supabase_http_${response.status}`;
      throw error;
    }

    if (response.status === 204) return null;
    return response.json();
  };
}

/**
 * @param {{
 *   config?: Record<string, unknown>,
 *   callRpc?: (fn: string, body: Record<string, unknown>) => Promise<unknown>,
 *   fetchImpl?: typeof fetch,
 * }} [options]
 */
export function createJobHandler(options) {
  const {
    config = {},
    callRpc,
    fetchImpl = fetch,
  } = options ?? {};
  return async function handleJob(job) {
    if (job.job_type === 'worker_heartbeat') {
      return { status: 'ok', checked_at: new Date().toISOString() };
    }

    if (job.job_type === 'kcie_scan') {
      if (!config.kcieEnabled) {
        return {
          status: 'skipped_disabled',
          checked_at: new Date().toISOString(),
        };
      }
      if (typeof callRpc !== 'function') {
        const error = new Error('missing_kcie_rpc_client');
        error.code = 'missing_kcie_rpc_client';
        throw error;
      }

      const scanResult = await callRpc('kavora_kcie_enqueue_pending_evaluations', {
        p_batch_limit: config.kcieScanBatchLimit ?? 50,
      });
      const enqueued =
        scanResult && typeof scanResult.enqueued === 'number' ? scanResult.enqueued : 0;
      const expiredCandidates =
        scanResult && typeof scanResult.expiredCandidates === 'number'
          ? scanResult.expiredCandidates
          : 0;

      return {
        status: 'ok',
        enqueued,
        expired_candidates: expiredCandidates,
        scanned_at: new Date().toISOString(),
      };
    }

    if (job.job_type === 'kcie_evaluate') {
      if (!config.kcieEnabled) {
        return {
          status: 'skipped_disabled',
          checked_at: new Date().toISOString(),
        };
      }

      const evaluationId = job.payload?.evaluation_id;
      if (typeof evaluationId !== 'string' || !UUID_V4_LIKE_RE.test(evaluationId)) {
        const error = new Error('invalid_kcie_job_payload');
        error.code = 'invalid_kcie_job_payload';
        throw error;
      }

      if (!config.appBaseUrl || !config.kcieWorkerSecret || !config.workerId) {
        const error = new Error('missing_kcie_worker_configuration');
        error.code = 'missing_kcie_worker_configuration';
        throw error;
      }

      const response = await fetchImpl(
        new URL('/api/internal/kcie/evaluate', config.appBaseUrl),
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${config.kcieWorkerSecret}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            evaluationId,
            jobId: job.job_id,
            workerId: config.workerId,
          }),
          signal: AbortSignal.timeout(KCIE_EVALUATE_TIMEOUT_MS),
          redirect: 'error',
          cache: 'no-store',
        },
      );

      if (response.status === 429) {
        const error = new Error('kcie_evaluate_rate_limited');
        error.code = 'kcie_rate_limited';
        throw error;
      }

      if (response.status >= 500) {
        const error = new Error(`kcie_evaluate_http_${response.status}`);
        error.code = `kcie_http_${response.status}`;
        throw error;
      }

      if (!response.ok) {
        const error = new Error(`kcie_evaluate_rejected_${response.status}`);
        error.code = `kcie_rejected_${response.status}`;
        throw error;
      }

      const body = await response.json();
      const status =
        body && typeof body.status === 'string' ? body.status : 'completed';

      // Deleted messages, opted-out owners, disabled KCIE, and already-completed
      // evaluations are treated as clean non-retryable completions.
      return {
        status,
        evaluation_id: evaluationId,
        verdict: typeof body?.verdict === 'string' ? body.verdict : null,
        completed_at: new Date().toISOString(),
      };
    }

    const error = new Error('unsupported_job_type');
    error.code = 'unsupported_job_type';
    throw error;
  };
}

export function parseClaimResponse(value) {
  if (!Array.isArray(value) || value.length > 1) {
    const error = new Error('invalid_claim_response');
    error.code = 'invalid_claim_response';
    throw error;
  }
  if (value.length === 0) return null;

  const [job] = value;
  if (
    !job ||
    typeof job !== 'object' ||
    typeof job.job_id !== 'string' ||
    typeof job.job_type !== 'string' ||
    !job.payload ||
    typeof job.payload !== 'object' ||
    Array.isArray(job.payload)
  ) {
    const error = new Error('invalid_claim_response');
    error.code = 'invalid_claim_response';
    throw error;
  }

  return job;
}

function log(event, fields = {}) {
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), event, ...fields }));
}

function toErrorCode(error) {
  const code = error?.code;
  return typeof code === 'string' && /^[a-z0-9._-]{1,64}$/.test(code) ? code : 'worker_job_failed';
}

function sleep(milliseconds, signal) {
  return new Promise((resolveSleep, rejectSleep) => {
    if (signal.aborted) {
      rejectSleep(signal.reason);
      return;
    }

    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolveSleep();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      rejectSleep(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function handleClaimedJob(job, config, callRpc, handler, signal) {
  let leaseHeartbeatController;
  let leaseHeartbeatPromise;

  try {
    leaseHeartbeatController = new AbortController();
    leaseHeartbeatPromise = (async () => {
      while (!leaseHeartbeatController.signal.aborted) {
        try {
          await sleep(
            Math.floor((config.leaseSeconds * 1000) / 3),
            leaseHeartbeatController.signal,
          );
        } catch (error) {
          if (leaseHeartbeatController.signal.aborted) return;
          throw error;
        }

        const renewed = await callRpc('kavora_autopilot_renew_job_lease', {
          p_job_id: job.job_id,
          p_worker_id: config.workerId,
          p_lease_seconds: config.leaseSeconds,
        });
        if (renewed !== true) throw new Error('job_lease_lost');
      }
    })();

    const result = await handler(job);
    leaseHeartbeatController.abort();
    await leaseHeartbeatPromise;

    const completed = await callRpc('kavora_autopilot_complete_job', {
      p_job_id: job.job_id,
      p_worker_id: config.workerId,
      p_result: result,
    });
    if (completed !== true) throw new Error('job_completion_rejected');

    log('job_succeeded', { job_id: job.job_id, job_type: job.job_type });
  } catch (error) {
    leaseHeartbeatController?.abort();
    if (leaseHeartbeatPromise) {
      try {
        await leaseHeartbeatPromise;
      } catch {
        log('job_lease_heartbeat_failed', { job_id: job.job_id });
      }
    }

    const status = await callRpc('kavora_autopilot_fail_job', {
      p_job_id: job.job_id,
      p_worker_id: config.workerId,
      p_error_code: toErrorCode(error),
    });
    if (status === null) {
      log('job_ownership_lost', { job_id: job.job_id });
      return;
    }
    if (status !== 'queued' && status !== 'dead') {
      throw new Error('invalid_job_failure_response');
    }
    log('job_failed', { job_id: job.job_id, job_type: job.job_type, status });
  }

  if (signal.aborted) return;
}

export async function runWorker(
  config,
  { fetchImpl = fetch, signal = new AbortController().signal } = {},
) {
  const callRpc = createRpcClient({ ...config, fetchImpl });
  const handler = createJobHandler({ config, callRpc, fetchImpl });

  log('worker_started', {
    worker_id: config.workerId,
    poll_interval_ms: config.pollIntervalMs,
    kcie_enabled: Boolean(config.kcieEnabled),
  });

  try {
    while (!signal.aborted) {
      try {
        const jobs = await callRpc('kavora_autopilot_claim_job', {
          p_worker_id: config.workerId,
          p_lease_seconds: config.leaseSeconds,
        });
        const job = parseClaimResponse(jobs);

        if (job) {
          // Concurrency 1: finish current job before polling again.
          await handleClaimedJob(job, config, callRpc, handler, signal);
        } else {
          await sleep(config.pollIntervalMs, signal);
        }
      } catch (error) {
        if (signal.aborted) break;
        log('worker_poll_failed', { error_code: toErrorCode(error) });
        try {
          await sleep(Math.min(config.pollIntervalMs * 2, 60_000), signal);
        } catch {
          if (!signal.aborted) throw new Error('worker_retry_wait_failed');
        }
      }
    }
  } finally {
    try {
      const released = await callRpc('kavora_autopilot_release_worker', {
        p_worker_id: config.workerId,
      });
      log(released === true ? 'worker_stopped' : 'worker_release_not_recorded', {
        worker_id: config.workerId,
      });
    } catch (error) {
      log('worker_release_failed', { error_code: toErrorCode(error) });
    }
  }
}

async function main() {
  const config = readWorkerConfig();
  const shutdownController = new AbortController();
  const requestShutdown = (signal) => {
    log('worker_shutdown_requested', { signal });
    shutdownController.abort();
  };

  process.once('SIGINT', requestShutdown);
  process.once('SIGTERM', requestShutdown);

  await runWorker(config, { signal: shutdownController.signal });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    log('worker_start_failed', { error_code: toErrorCode(error) });
    process.exitCode = 1;
  });
}
