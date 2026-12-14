/**
 * KCIE — Kavora Continuous Intelligence Engine typed contracts.
 *
 * Pure serializable contracts and strict Zod validation schemas for background
 * answer evaluation, evidence references, improvement candidates, and consent
 * preferences. Nothing here touches normal synchronous chat streaming.
 */
import { z } from 'zod';
import type { SourceAuthorityTier } from '@/lib/research/evidence-quality';

export const KCIE_EVALUATION_VERSION = 'v1';

/** Initial bounded limits for KCIE evaluation per answer. */
export const KCIE_MAX_CLAIMS = 12;
export const KCIE_MAX_SEARCH_QUERIES = 2;
export const KCIE_MAX_RESULTS_PER_QUERY = 3;
export const KCIE_MAX_EVIDENCE_SOURCES = 8;
export const KCIE_MAX_SOURCE_TEXT_CHARS = 1_600;
export const KCIE_SEARCH_TIMEOUT_MS = 8_000;
export const KCIE_JUDGE_TIMEOUT_MS = 10_000;
export const KCIE_JUDGE_MAX_OUTPUT_TOKENS = 512;

export const KCIE_VERDICTS = [
  'supported',
  'weakly_supported',
  'potentially_unsupported',
  'contradicted',
  'insufficient_evidence',
  'not_applicable',
] as const;

export type KcieVerdict = (typeof KCIE_VERDICTS)[number];

export const KCIE_RISK_CLASSIFICATIONS = ['low', 'elevated', 'high'] as const;
export type KcieRiskClassification = (typeof KCIE_RISK_CLASSIFICATIONS)[number];

export const KCIE_EVALUATION_STATUSES = [
  'queued',
  'running',
  'completed',
  'skipped',
  'failed',
] as const;
export type KcieEvaluationStatus = (typeof KCIE_EVALUATION_STATUSES)[number];

export const KCIE_CANDIDATE_CATEGORIES = [
  'knowledge',
  'prompt',
  'routing',
  'retrieval',
] as const;
export type KcieCandidateCategory = (typeof KCIE_CANDIDATE_CATEGORIES)[number];

export const KCIE_CANDIDATE_STATUSES = [
  'proposed',
  'approved',
  'rejected',
  'expired',
] as const;
export type KcieCandidateStatus = (typeof KCIE_CANDIDATE_STATUSES)[number];

export const KCIE_ISSUE_CODES = [
  'fabricated_url',
  'fabricated_citation_marker',
  'unsupported_claim',
  'contradicted_claim',
  'missing_evidence',
  'overconfident_without_evidence',
  'unread_page_claim',
  'source_name_mismatch',
  'stale_risk_unqualified',
  'internal_contradiction',
  'numeric_mismatch',
  'stale_evidence',
  'search_unavailable',
  'judge_flagged_ambiguity',
] as const;
export type KcieIssueCode = (typeof KCIE_ISSUE_CODES)[number];

export interface KciePublicEvidenceRef {
  url: string;
  domain: string;
  title: string;
  authority: SourceAuthorityTier;
  relevance: number;
  freshness: number;
  publishedAt?: string;
}

export interface KcieClaimAssessment {
  verdict: KcieVerdict;
  reason: string;
  evidenceUrls: readonly string[];
  numericMismatch: boolean;
  staleEvidence: boolean;
}

export interface KcieCandidateDraft {
  fingerprint: string;
  category: KcieCandidateCategory;
  issueCode: KcieIssueCode;
  /** Bounded sanitized summary without raw user PII, credentials, or private conversations. */
  summary: string;
  evidenceRefs: readonly KciePublicEvidenceRef[];
  sourceQuality: number;
  confidence: number;
  /** True when backed by strong independent authoritative evidence (>= 2 independent sources or primary source contradiction). */
  strongIndependentEvidence: boolean;
}

export interface KcieEvaluationInput {
  evaluationId: string;
  question: string;
  answer: string;
  now?: Date;
}

export interface KcieJudgeSignal {
  verdict: KcieVerdict;
  confidence: number;
  issueCodes: readonly KcieIssueCode[];
  provider: string;
  model: string;
}

export interface KcieEvaluationResult {
  evaluationId: string;
  evaluationVersion: string;
  verdict: KcieVerdict;
  riskClassification: KcieRiskClassification;
  groundingScore: number;
  issueCodes: readonly KcieIssueCode[];
  evidenceRefs: readonly KciePublicEvidenceRef[];
  claimsChecked: number;
  searchesPerformed: number;
  candidates: readonly KcieCandidateDraft[];
  judgeSignal?: KcieJudgeSignal;
  evaluatedAt: string;
}

export interface KciePreference {
  enabled: boolean;
  consentVersion: string | null;
  consentedAt: string | null;
  updatedAt: string | null;
}

export const kciePreferencePatchSchema = z
  .object({
    enabled: z.boolean(),
    consentVersion: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(/^[A-Za-z0-9._-]+$/)
      .optional(),
  })
  .strict();

export const kcieEvaluateRequestSchema = z
  .object({
    evaluationId: z.string().uuid(),
    jobId: z.string().uuid(),
    workerId: z.string().trim().min(1).max(128),
  })
  .strict();

export const kcieJudgeOutputSchema = z
  .object({
    verdict: z.enum(KCIE_VERDICTS),
    confidence: z.number().min(0).max(1),
    issueCodes: z.array(z.enum(KCIE_ISSUE_CODES)).max(6).default([]),
  })
  .strict();

export function isKcieEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.KAVORA_KCIE_ENABLED?.trim().toLowerCase() === 'on';
}

export function isKcieJudgeEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.KAVORA_KCIE_JUDGE_ENABLED?.trim().toLowerCase() === 'on';
}
