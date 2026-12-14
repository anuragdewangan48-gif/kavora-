/**
 * Kavora Intelligence Runtime (KIR).
 *
 * The single import surface for the runtime. The chat route and the engine use
 * this module; nothing outside `src/lib/ai/kir/` should import its internals.
 */
export type {
  KirAmbiguity,
  KirCapability,
  KirClaim,
  KirComplexity,
  KirDecision,
  KirEvidenceNeed,
  KirEvidenceSet,
  KirEvidenceSource,
  KirExecutionOutcome,
  KirExecutionState,
  KirIntent,
  KirModelCapability,
  KirOutputShape,
  KirPlan,
  KirPlanStep,
  KirRouteDecision,
  KirRunOptions,
  KirStepResult,
  KirTaskCategory,
  KirTelemetry,
  KirToolCapability,
  KirTurnInput,
} from './contracts';

export { KIR_BUDGET, buildPlan, isAutoApproved, planStages, resetPlanCounter } from './plan';
export { KirStateMachine, canTransition, defaultSearchRunner, executePlan } from './executor';
export { MODEL_CAPABILITIES, TOOL_CAPABILITIES, listCapabilities, selectRoute, laneSatisfiesRequirements, isModelAvailable, findModelCapability } from './registry';
export { understandTurn, shouldAutoRetrieve } from './understanding';
export {
  auditDraft,
  buildEvidenceSet,
  contradictedClaims,
  evidenceCaveat,
  extractMaterialClaims,
  judgeClaim,
  unsupportedClaims,
} from './evidence';
export { composeBrief, disclosureSentence, progressStagesFor, progressText } from './brief';
export {
  getKirMetricsSnapshot,
  logKirTurn,
  recordKirTurn,
  resetKirMetrics,
  sanitizeTelemetry,
} from './observability';
export {
  decideTurn,
  defaultEnv,
  defaultRuntimeSearch,
  extractArithmetic,
  extractCodeBlock,
  extractNumberList,
  extractSharedUrl,
  executeKirDecision,
  pruneUnrunnableSteps,
  resetRuntimeCounters,
  prepareKirTurn,
  resolveStepInputs,
  runKirTurn,
  runKirTurnSync,
} from './runtime';
export type { KirPreparedTurn, KirTurnOutcome } from './runtime';
export { narrowToolOutput } from './tool-output';
