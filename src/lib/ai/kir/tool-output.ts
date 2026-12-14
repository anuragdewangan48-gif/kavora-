/**
 * Validated readers for server-tool output.
 *
 * A tool returning is not the same as a tool returning usable data. Every
 * output KIR consumes is narrowed here first, against the exact interface the
 * tool declares in `src/server/tools/tool-registry.ts` /
 * `src/server/tools/live-intelligence.ts`. A malformed payload becomes a failed
 * step — never a silently-empty observation that a model then answers around.
 */
import type {
  AnalyzeCodeStructureOutput,
  CalculateAndVerifyOutput,
  QueryKnowledgeIndexOutput,
} from '@/server/tools/tool-registry';
import type { LiveIntelligenceResult } from '@/server/tools/live-intelligence';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

/**
 * `calculate_and_verify` returns `verified: boolean` plus whichever analyses
 * ran. At least one real analysis must be present, or the "observation" is
 * empty and must not be treated as a verified number.
 */
export function narrowCalculateOutput(value: unknown): CalculateAndVerifyOutput | null {
  if (!isRecord(value)) return null;
  if (typeof value.verified !== 'boolean') return null;
  const analyses = ['expressionResult', 'statistics', 'latencyAnalysis', 'tokenCostAnalysis'];
  const present = analyses.filter((key) => isRecord(value[key]));
  if (present.length === 0) return null;
  if (value.summary !== undefined && typeof value.summary !== 'string') return null;
  const expression = value.expressionResult;
  if (isRecord(expression) && !isFiniteNumber(expression.value)) return null;
  if (isRecord(value.statistics) && !isFiniteNumber(value.statistics.mean)) return null;
  return value as unknown as CalculateAndVerifyOutput;
}

/** `analyze_code_structure`: symbol analysis and metrics must actually be present. */
export function narrowCodeAnalysisOutput(value: unknown): AnalyzeCodeStructureOutput | null {
  if (!isRecord(value)) return null;
  if (!isNonEmptyString(value.summary)) return null;
  if (!isRecord(value.metrics)) return null;
  if (!isFiniteNumber(value.metrics.cyclomaticComplexity)) return null;
  if (!Array.isArray(value.symbols)) return null;
  if (!Array.isArray(value.securityRisks)) return null;
  return value as unknown as AnalyzeCodeStructureOutput;
}

/** `query_knowledge_index`: a ranked entry list (possibly empty) is required. */
export function narrowKnowledgeOutput(value: unknown): QueryKnowledgeIndexOutput | null {
  if (!isRecord(value)) return null;
  if (!Array.isArray(value.entries)) return null;
  for (const entry of value.entries) {
    if (!isRecord(entry)) return null;
    if (!isNonEmptyString(entry.title)) return null;
    if (!isFiniteNumber(entry.relevanceScore)) return null;
    if (!isNonEmptyString(entry.summary)) return null;
  }
  return value as unknown as QueryKnowledgeIndexOutput;
}

/** `fetch_live_intelligence`: live or labelled-offline sources with absolute URLs. */
export function narrowLiveIntelligenceOutput(value: unknown): LiveIntelligenceResult | null {
  if (!isRecord(value)) return null;
  if (value.mode !== 'live-public-api' && value.mode !== 'offline-fallback') return null;
  if (!isNonEmptyString(value.query)) return null;
  if (!Array.isArray(value.sources)) return null;
  for (const source of value.sources) {
    if (!isRecord(source)) return null;
    if (!isNonEmptyString(source.title)) return null;
    if (!isNonEmptyString(source.summary)) return null;
    // Only absolute http(s) URLs are ever citable. Anything else is an adapter
    // bug and must not reach the evidence set.
    if (typeof source.url !== 'string' || !/^https?:\/\//i.test(source.url)) return null;
  }
  return value as unknown as LiveIntelligenceResult;
}

/** Narrow one step's raw output by capability id. Returns null when unusable. */
export function narrowToolOutput(capabilityId: string, output: unknown): unknown | null {
  switch (capabilityId) {
    case 'tool:calculate_and_verify':
      return narrowCalculateOutput(output);
    case 'tool:analyze_code_structure':
      return narrowCodeAnalysisOutput(output);
    case 'tool:query_knowledge_index':
      return narrowKnowledgeOutput(output);
    case 'tool:fetch_live_intelligence':
      return narrowLiveIntelligenceOutput(output);
    // Retrieval steps return their own validated counts.
    case 'tool:web_search':
    case 'tool:page_read':
      return isRecord(output) ? output : null;
    default:
      return null;
  }
}
