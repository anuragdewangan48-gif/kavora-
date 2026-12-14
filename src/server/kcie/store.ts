/**
 * Server-side KCIE persistence store via service-role-only Supabase RPCs.
 *
 * All database reads and mutations flow through allowlisted `supabaseRpc`
 * functions with bounded timeouts and sanitized error handling.
 */
import { supabaseRpc, type SupabaseRpcResult } from '@/server/supabase/client';
import type {
  KcieEvaluationResult,
  KciePreference,
} from '@/lib/ai/kcie/contracts';

export type KcieEvaluationInputOutcome =
  | {
      outcome: 'ready';
      evaluationId: string;
      threadId: string;
      assistantMessageId: string;
      userMessageId: string;
      question: string;
      answer: string;
    }
  | {
      outcome:
        | 'already_completed'
        | 'opted_out'
        | 'not_found'
        | 'lease_invalid'
        | 'rate_limited';
    };

export type KcieSaveEvaluationOutcome = {
  outcome:
    | 'completed'
    | 'already_completed'
    | 'opted_out'
    | 'not_found'
    | 'lease_invalid';
  candidatesRecorded?: number;
};

export type KcieFailEvaluationOutcome = {
  outcome: 'recorded' | 'lease_invalid';
};

export function resolveMaxEvaluationsPerHour(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = Number.parseInt(env.KAVORA_KCIE_MAX_EVALUATIONS_PER_HOUR ?? '60', 10);
  if (!Number.isFinite(raw)) return 60;
  return Math.max(1, Math.min(1000, raw));
}

export function resolveMaxSearchesPerAnswer(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = Number.parseInt(env.KAVORA_KCIE_MAX_SEARCHES_PER_ANSWER ?? '2', 10);
  if (!Number.isFinite(raw)) return 2;
  return Math.max(0, Math.min(2, raw));
}

export async function getKciePreference(
  ownerId: string,
  options: { signal?: AbortSignal } = {},
): Promise<SupabaseRpcResult<KciePreference>> {
  return supabaseRpc<KciePreference>(
    'kavora_kcie_get_preference',
    { p_owner_id: ownerId },
    options,
  );
}

export async function setKciePreference(
  ownerId: string,
  enabled: boolean,
  consentVersion = 'v1',
  options: { signal?: AbortSignal } = {},
): Promise<SupabaseRpcResult<KciePreference>> {
  return supabaseRpc<KciePreference>(
    'kavora_kcie_set_preference',
    {
      p_owner_id: ownerId,
      p_enabled: enabled,
      p_consent_version: consentVersion,
    },
    options,
  );
}

export async function enqueuePendingKcieEvaluations(
  batchLimit = 50,
  options: { signal?: AbortSignal } = {},
): Promise<SupabaseRpcResult<{ enqueued: number; expiredCandidates: number }>> {
  const safeLimit = Math.max(1, Math.min(50, Math.trunc(batchLimit)));
  return supabaseRpc<{ enqueued: number; expiredCandidates: number }>(
    'kavora_kcie_enqueue_pending_evaluations',
    { p_batch_limit: safeLimit },
    options,
  );
}

export async function getKcieEvaluationInput(
  params: {
    evaluationId: string;
    jobId: string;
    workerId: string;
    maxPerHour?: number;
  },
  options: { signal?: AbortSignal } = {},
): Promise<SupabaseRpcResult<KcieEvaluationInputOutcome>> {
  return supabaseRpc<KcieEvaluationInputOutcome>(
    'kavora_kcie_get_evaluation_input',
    {
      p_evaluation_id: params.evaluationId,
      p_job_id: params.jobId,
      p_worker_id: params.workerId,
      p_max_per_hour: params.maxPerHour ?? resolveMaxEvaluationsPerHour(),
    },
    options,
  );
}

export async function saveKcieEvaluationResult(
  params: {
    jobId: string;
    workerId: string;
    result: KcieEvaluationResult;
  },
  options: { signal?: AbortSignal } = {},
): Promise<SupabaseRpcResult<KcieSaveEvaluationOutcome>> {
  const { result } = params;
  return supabaseRpc<KcieSaveEvaluationOutcome>(
    'kavora_kcie_save_evaluation_result',
    {
      p_evaluation_id: result.evaluationId,
      p_job_id: params.jobId,
      p_worker_id: params.workerId,
      p_evaluation_version: result.evaluationVersion,
      p_verdict: result.verdict,
      p_risk_classification: result.riskClassification,
      p_grounding_score: result.groundingScore,
      p_issue_codes: [...result.issueCodes],
      p_evidence_refs: result.evidenceRefs.map((ref) => ({
        url: ref.url,
        domain: ref.domain,
        title: ref.title,
        authority: ref.authority,
        relevance: ref.relevance,
        freshness: ref.freshness,
        ...(ref.publishedAt ? { publishedAt: ref.publishedAt } : {}),
      })),
      p_candidates: result.candidates.map((cand) => ({
        fingerprint: cand.fingerprint,
        category: cand.category,
        issueCode: cand.issueCode,
        summary: cand.summary,
        evidenceRefs: cand.evidenceRefs,
        sourceQuality: cand.sourceQuality,
        confidence: cand.confidence,
        strongIndependentEvidence: cand.strongIndependentEvidence,
      })),
    },
    options,
  );
}

export async function failKcieEvaluation(
  params: {
    evaluationId: string;
    jobId: string;
    workerId: string;
    errorCode: string;
  },
  options: { signal?: AbortSignal } = {},
): Promise<SupabaseRpcResult<KcieFailEvaluationOutcome>> {
  const safeCode = params.errorCode
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '_')
    .slice(0, 64) || 'evaluation_error';
  return supabaseRpc<KcieFailEvaluationOutcome>(
    'kavora_kcie_fail_evaluation',
    {
      p_evaluation_id: params.evaluationId,
      p_job_id: params.jobId,
      p_worker_id: params.workerId,
      p_error_code: safeCode,
    },
    options,
  );
}
