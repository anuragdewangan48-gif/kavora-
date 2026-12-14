import type { WebSource } from '@/types/web-search';

export type ReliabilityTier = 'fast' | 'standard' | 'strict';

export type ReliabilityDomain =
  | 'none'
  | 'current_events'
  | 'medical'
  | 'legal'
  | 'financial'
  | 'security'
  | 'scientific'
  | 'statistics';

export interface ReliabilityDecision {
  tier: ReliabilityTier;
  reason: string;
  /** True only when the answer must be verified before being presented as verified. */
  verifyBeforePresent: boolean;
  /** Add evidence-grounding / uncertainty instructions to the prompt. */
  reinforcePrompt: boolean;
  domain: ReliabilityDomain;
  signals: string[];
}

export type EvidenceKind = 'web_search' | 'page_read' | 'live_intelligence' | 'trusted_tool';

export interface EvidenceSourceRef {
  kind: EvidenceKind;
  title: string;
  url?: string;
  domain?: string;
  snippet?: string;
  /** Extracted page text (may be truncated) for page reads. */
  text?: string;
  retrievedAt?: string;
  /** Whether the source was actually live/retrieved this turn (not curated fallback). */
  live: boolean;
}

export interface EvidenceSnapshot {
  /** Web-search result sources shown to the model. */
  webSources: WebSource[];
  /** User-shared or search-result pages whose text was actually read. */
  pageReadSources: EvidenceSourceRef[];
  /** Live intelligence / other retrieved evidence refs. */
  otherSources: EvidenceSourceRef[];
  /** True when at least one live, non-curated source backs the answer. */
  hasLiveEvidence: boolean;
  /** True when any page body text was read (not just snippets). */
  hasPageText: boolean;
  /** Total number of evidence refs (all kinds). */
  sourceCount: number;
  /** Query/topic text used for relevance checks (user prompt). */
  query: string;
}

export type ClaimSupport = 'supported' | 'weakly_supported' | 'unsupported' | 'contradicted';

export interface ClaimCheck {
  claim: string;
  support: ClaimSupport;
  reason: string;
  /** Evidence refs (by index in a flattened list) that appear related. */
  evidenceIndexes: number[];
}

export type VerificationIssueCode =
  | 'fabricated_url'
  | 'fabricated_citation_marker'
  | 'unsupported_claim'
  | 'contradicted_claim'
  | 'missing_evidence'
  | 'overconfident_without_evidence'
  | 'unread_page_claim'
  | 'source_name_mismatch'
  | 'stale_risk_unqualified'
  | 'internal_contradiction';

export interface VerificationIssue {
  code: VerificationIssueCode;
  message: string;
  /** The offending excerpt, when safe to include (no secrets / no user PII). */
  excerpt?: string;
}

export interface VerificationReport {
  tier: ReliabilityTier;
  checkedAt: string;
  claimChecks: ClaimCheck[];
  issues: VerificationIssue[];
  /** 0..1 heuristic confidence in how well the answer is grounded. */
  groundingScore: number;
  /** True when a correction should be attempted. */
  shouldCorrect: boolean;
  /** True when deterministic correction is enough (no LLM pass needed). */
  deterministicOnly: boolean;
}

export interface CorrectionResult {
  text: string;
  applied: string[];
  /** Whether an LLM correction pass was used. */
  usedLlm: boolean;
}

export interface ReliabilityMetricsSnapshot {
  turns: number;
  fastPath: number;
  standardPath: number;
  strictPath: number;
  verifiedTurns: number;
  correctionAttempts: number;
  deterministicCorrections: number;
  llmCorrections: number;
  verificationFailures: number;
  unsupportedClaimDetections: number;
  contradictedClaimDetections: number;
  fabricatedUrlDetections: number;
  citationMarkerDetections: number;
  avgGroundingScore: number;
  totalVerificationLatencyMs: number;
}
