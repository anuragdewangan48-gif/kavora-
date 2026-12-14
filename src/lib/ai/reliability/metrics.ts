import type { ReliabilityDecision, ReliabilityMetricsSnapshot, VerificationReport } from './types';

const metrics = {
  turns: 0,
  fastPath: 0,
  standardPath: 0,
  strictPath: 0,
  verifiedTurns: 0,
  correctionAttempts: 0,
  deterministicCorrections: 0,
  llmCorrections: 0,
  verificationFailures: 0,
  unsupportedClaimDetections: 0,
  contradictedClaimDetections: 0,
  fabricatedUrlDetections: 0,
  citationMarkerDetections: 0,
  groundingScoreTotal: 0,
  groundingScoreCount: 0,
  totalVerificationLatencyMs: 0,
};

export function recordReliabilityDecision(decision: ReliabilityDecision): void {
  metrics.turns += 1;
  if (decision.tier === 'fast') metrics.fastPath += 1;
  else if (decision.tier === 'standard') metrics.standardPath += 1;
  else metrics.strictPath += 1;
}

export function recordVerificationReport(
  report: VerificationReport,
  verificationLatencyMs: number,
): void {
  metrics.verifiedTurns += 1;
  metrics.totalVerificationLatencyMs += Math.max(0, verificationLatencyMs);
  metrics.groundingScoreTotal += report.groundingScore;
  metrics.groundingScoreCount += 1;

  for (const issue of report.issues) {
    if (issue.code === 'unsupported_claim') metrics.unsupportedClaimDetections += 1;
    if (issue.code === 'contradicted_claim') metrics.contradictedClaimDetections += 1;
    if (issue.code === 'fabricated_url') metrics.fabricatedUrlDetections += 1;
    if (issue.code === 'fabricated_citation_marker') metrics.citationMarkerDetections += 1;
  }
}

export function recordCorrectionAttempt(kind: 'deterministic' | 'llm'): void {
  metrics.correctionAttempts += 1;
  if (kind === 'deterministic') metrics.deterministicCorrections += 1;
  else metrics.llmCorrections += 1;
}

export function recordVerificationFailure(): void {
  metrics.verificationFailures += 1;
}

export function getReliabilityMetricsSnapshot(): ReliabilityMetricsSnapshot {
  return {
    turns: metrics.turns,
    fastPath: metrics.fastPath,
    standardPath: metrics.standardPath,
    strictPath: metrics.strictPath,
    verifiedTurns: metrics.verifiedTurns,
    correctionAttempts: metrics.correctionAttempts,
    deterministicCorrections: metrics.deterministicCorrections,
    llmCorrections: metrics.llmCorrections,
    verificationFailures: metrics.verificationFailures,
    unsupportedClaimDetections: metrics.unsupportedClaimDetections,
    contradictedClaimDetections: metrics.contradictedClaimDetections,
    fabricatedUrlDetections: metrics.fabricatedUrlDetections,
    citationMarkerDetections: metrics.citationMarkerDetections,
    avgGroundingScore:
      metrics.groundingScoreCount === 0
        ? 0
        : metrics.groundingScoreTotal / metrics.groundingScoreCount,
    totalVerificationLatencyMs: metrics.totalVerificationLatencyMs,
  };
}

export function resetReliabilityMetrics(): void {
  metrics.turns = 0;
  metrics.fastPath = 0;
  metrics.standardPath = 0;
  metrics.strictPath = 0;
  metrics.verifiedTurns = 0;
  metrics.correctionAttempts = 0;
  metrics.deterministicCorrections = 0;
  metrics.llmCorrections = 0;
  metrics.verificationFailures = 0;
  metrics.unsupportedClaimDetections = 0;
  metrics.contradictedClaimDetections = 0;
  metrics.fabricatedUrlDetections = 0;
  metrics.citationMarkerDetections = 0;
  metrics.groundingScoreTotal = 0;
  metrics.groundingScoreCount = 0;
  metrics.totalVerificationLatencyMs = 0;
}
