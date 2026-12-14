import { NextResponse } from 'next/server';
import { isSupabaseConfigured } from '@/server/supabase/client';
import { verifyKcieWorkerAuth } from '@/server/kcie/worker-auth';
import {
  isKcieEnabled,
  kcieEvaluateRequestSchema,
} from '@/lib/ai/kcie/contracts';
import { evaluateCompletedAnswer } from '@/lib/ai/kcie/evaluator';
import {
  failKcieEvaluation,
  getKcieEvaluationInput,
  resolveMaxEvaluationsPerHour,
  resolveMaxSearchesPerAnswer,
  saveKcieEvaluationResult,
} from '@/server/kcie/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 2_048;
const EVALUATION_DEADLINE_MS = 25_000;

function jsonNoStore(body: Record<string, unknown>, status = 200): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

export async function POST(request: Request) {
  const auth = verifyKcieWorkerAuth(request);
  if (!auth.ok) {
    return jsonNoStore(
      { ok: false, error: { code: auth.code } },
      auth.status,
    );
  }

  if (!isKcieEnabled()) {
    return jsonNoStore({ ok: true, status: 'disabled' }, 200);
  }

  if (!isSupabaseConfigured()) {
    return jsonNoStore(
      { ok: false, error: { code: 'PERSISTENCE_UNAVAILABLE' } },
      503,
    );
  }

  let rawBody = '';
  try {
    rawBody = await request.text();
  } catch {
    return jsonNoStore(
      { ok: false, error: { code: 'INVALID_REQUEST' } },
      400,
    );
  }

  if (!rawBody || Buffer.byteLength(rawBody, 'utf8') > MAX_BODY_BYTES) {
    return jsonNoStore(
      { ok: false, error: { code: 'INVALID_REQUEST' } },
      400,
    );
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawBody);
  } catch {
    return jsonNoStore(
      { ok: false, error: { code: 'INVALID_JSON' } },
      400,
    );
  }

  const validated = kcieEvaluateRequestSchema.safeParse(parsedBody);
  if (!validated.success) {
    return jsonNoStore(
      { ok: false, error: { code: 'VALIDATION_ERROR' } },
      400,
    );
  }

  const { evaluationId, jobId, workerId } = validated.data;
  const deadline = AbortSignal.timeout(EVALUATION_DEADLINE_MS);
  const signal = request.signal
    ? AbortSignal.any([request.signal, deadline])
    : deadline;

  const inputRes = await getKcieEvaluationInput(
    {
      evaluationId,
      jobId,
      workerId,
      maxPerHour: resolveMaxEvaluationsPerHour(),
    },
    { signal },
  );

  if (!inputRes.ok) {
    return jsonNoStore(
      { ok: false, error: { code: 'PERSISTENCE_UNAVAILABLE' } },
      503,
    );
  }

  const inputData = inputRes.data;

  if (inputData.outcome === 'already_completed') {
    return jsonNoStore({
      ok: true,
      status: 'already_completed',
      evaluationId,
    });
  }

  if (inputData.outcome === 'opted_out') {
    return jsonNoStore({
      ok: true,
      status: 'skipped_opted_out',
      evaluationId,
    });
  }

  if (inputData.outcome === 'not_found') {
    return jsonNoStore({
      ok: true,
      status: 'skipped_deleted',
      evaluationId,
    });
  }

  if (inputData.outcome === 'lease_invalid') {
    return jsonNoStore(
      { ok: false, error: { code: 'LEASE_INVALID' } },
      409,
    );
  }

  if (inputData.outcome === 'rate_limited') {
    return jsonNoStore(
      { ok: false, error: { code: 'RATE_LIMITED' } },
      429,
    );
  }

  if (inputData.outcome !== 'ready') {
    return jsonNoStore(
      { ok: false, error: { code: 'EVALUATION_UNAVAILABLE' } },
      409,
    );
  }

  let evalResult;
  try {
    evalResult = await evaluateCompletedAnswer(
      {
        evaluationId,
        question: inputData.question,
        answer: inputData.answer,
      },
      {
        signal,
        maxSearchesPerAnswer: resolveMaxSearchesPerAnswer(),
      },
    );
  } catch {
    await failKcieEvaluation({
      evaluationId,
      jobId,
      workerId,
      errorCode: 'evaluator_runtime_error',
    }).catch(() => undefined);
    return jsonNoStore(
      { ok: false, error: { code: 'EVALUATION_FAILED' } },
      500,
    );
  }

  const saved = await saveKcieEvaluationResult(
    {
      jobId,
      workerId,
      result: evalResult,
    },
    { signal },
  );

  if (!saved.ok) {
    await failKcieEvaluation({
      evaluationId,
      jobId,
      workerId,
      errorCode: 'save_result_failed',
    }).catch(() => undefined);
    return jsonNoStore(
      { ok: false, error: { code: 'PERSISTENCE_UNAVAILABLE' } },
      503,
    );
  }

  if (saved.data.outcome === 'already_completed') {
    return jsonNoStore({
      ok: true,
      status: 'already_completed',
      evaluationId,
    });
  }

  if (saved.data.outcome === 'opted_out') {
    return jsonNoStore({
      ok: true,
      status: 'skipped_opted_out',
      evaluationId,
    });
  }

  if (saved.data.outcome === 'not_found') {
    return jsonNoStore({
      ok: true,
      status: 'skipped_deleted',
      evaluationId,
    });
  }

  if (saved.data.outcome === 'lease_invalid') {
    return jsonNoStore(
      { ok: false, error: { code: 'LEASE_INVALID' } },
      409,
    );
  }

  return jsonNoStore({
    ok: true,
    status: 'completed',
    evaluationId,
    verdict: evalResult.verdict,
    riskClassification: evalResult.riskClassification,
    groundingScore: evalResult.groundingScore,
    issueCodes: evalResult.issueCodes,
    candidatesRecorded: saved.data.candidatesRecorded ?? 0,
  });
}
