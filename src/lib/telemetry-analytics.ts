import { MODEL_ID_ALIASES, MODEL_PROFILES } from '@/config/persona';
import { MODEL_IDS, type ModelId } from '@/lib/ai/types';
import { estimateMessageTokens, MAX_CONTEXT_TOKENS } from '@/lib/token-estimator';
import type { Message, Thread } from '@/types/workspace';
import { MODELS } from '@/lib/models';

export type TimeRange = '24h' | '7d' | '30d' | 'live';
const HOUR = 60 * 60 * 1000;
const WINDOWS = { '24h': 24 * HOUR, '7d': 168 * HOUR, '30d': 720 * HOUR };

/** Optional reply observations. End-to-end request latency is not a first-token sample. */
interface ReplySignals {
  firstTokenMs?: number;
  generationMs?: number;
  reasoningCorrect?: boolean;
}

type ObservableWorkspace = {
  threads: readonly Thread[];
  conversations: Readonly<Record<string, readonly (Message & { telemetry?: ReplySignals })[]>>;
};

interface ReplySample extends ReplySignals {
  tokens: number;
  steps: number;
}

export interface SessionSample {
  id: string;
  title: string;
  modelId: ModelId | null;
  updatedAt: number | null;
  promptTokens: number;
  replies: readonly ReplySample[];
}

export function modelName(id: ModelId | null) {
  return id ? MODEL_PROFILES[id].name : 'Unassigned';
}

/** Retain numbers and thread identifiers, never message bodies or trace text. */
export function workspaceSamples(workspace: ObservableWorkspace | null): SessionSample[] {
  if (!workspace) return [];
  return workspace.threads.map((thread) => {
    const replies: ReplySample[] = [];
    let promptTokens = 0;
    for (const message of workspace.conversations[thread.id] ?? []) {
      const tokens = estimateMessageTokens(message);
      if (message.role === 'user') promptTokens += tokens;
      else {
        replies.push({
          tokens,
          steps: Array.isArray(message.thoughts)
            ? message.thoughts.filter((step) => step.trim()).length
            : 0,
          firstTokenMs: message.telemetry?.firstTokenMs,
          generationMs: message.telemetry?.generationMs,
          reasoningCorrect: message.telemetry?.reasoningCorrect,
        });
      }
    }
    const time = Date.parse(thread.updatedAt);
    return {
      id: thread.id,
      title: thread.title || 'Untitled thread',
      modelId:
        MODEL_IDS.find((id) => id === thread.modelId || id === MODEL_ID_ALIASES[thread.modelId]) ??
        null,
      updatedAt: Number.isFinite(time) ? time : null,
      promptTokens,
      replies,
    };
  });
}

/** Synthetic calibration targets, not measured provider performance. */
export const MODEL_REFERENCES = {
  kavora: { firstTokenMs: 320, tokensPerSecond: 72, accuracyPct: 89 },
  'kavora-pro': { firstTokenMs: 540, tokensPerSecond: 48, accuracyPct: 96 },
  'kavora-light': { firstTokenMs: 165, tokensPerSecond: 108, accuracyPct: 81 },
  ...Object.fromEntries(MODELS.map((model) => [model.id, { firstTokenMs: 400, tokensPerSecond: 60, accuracyPct: 90 }])),
} as Record<ModelId, { firstTokenMs: number; tokensPerSecond: number; accuracyPct: number }>;

// Hours before the observation, workload, model. A single corpus backs every rolling window.
const WORKLOADS = [
  [0.4, 'Streaming response audit', 'kavora-pro'],
  [2, 'Release notes synthesis', 'kavora-light'],
  [4.5, 'Design system inventory', 'kavora'],
  [7, 'Cache policy review', 'kavora-pro'],
  [11, 'Support queue triage', 'kavora-light'],
  [16, 'Product brief revision', 'kavora'],
  [22, 'Query planner study', 'kavora-pro'],
  [31, 'Interview synthesis', 'kavora'],
  [46, 'Component naming review', 'kavora-light'],
  [58, 'Retrieval quality study', 'kavora-pro'],
  [79, 'Onboarding copy edit', 'kavora-light'],
  [95, 'Service boundary analysis', 'kavora-pro'],
  [106, 'Research note clustering', 'kavora'],
  [132, 'API contract review', 'kavora-pro'],
  [155, 'Weekly research digest', 'kavora'],
  [196, 'Incident debrief', 'kavora'],
  [273, 'Migration rehearsal', 'kavora-pro'],
  [345, 'Taxonomy cleanup', 'kavora-light'],
  [432, 'Roadmap dependencies', 'kavora'],
  [529, 'Evaluation harness design', 'kavora-pro'],
  [614, 'Changelog condensation', 'kavora-light'],
  [697, 'Context budget planning', 'kavora'],
] as const;

function benchmarkSamples(asOf: number): SessionSample[] {
  return WORKLOADS.map(([age, title, modelId], index) => {
    const ref = MODEL_REFERENCES[modelId];
    const turns = 5 + ((index * 7) % 13);
    const replies = Array.from({ length: turns }, (_, turn) => {
      const n = index * 17 + turn;
      const tokens = 160 + ((n * 83) % MODEL_PROFILES[modelId].maxTokens) / 4;
      const speed = ref.tokensPerSecond * (0.9 + (n % 11) / 50);
      return {
        tokens: Math.round(tokens),
        steps: n % 4 === 0 ? 0 : 1 + (n % (modelId === 'kavora-pro' ? 6 : 3)),
        firstTokenMs: Math.round(ref.firstTokenMs * (0.84 + (n % 17) / 50)),
        generationMs: Math.round((Math.round(tokens) / speed) * 1000),
        reasoningCorrect: (n * 31) % 100 < ref.accuracyPct,
      };
    });
    return {
      id: `bench-${index + 1}`,
      title,
      modelId,
      updatedAt: asOf - age * HOUR,
      promptTokens: turns * (128 + ((index * 193) % 1600)),
      replies,
    };
  });
}

function performanceMetrics(replies: readonly ReplySample[]) {
  const latencies: number[] = [];
  let decodedTokens = 0,
    generationMs = 0,
    gradedReplies = 0,
    correctReplies = 0;
  for (const reply of replies) {
    const { firstTokenMs, generationMs: duration, reasoningCorrect } = reply;
    if (typeof firstTokenMs === 'number' && Number.isFinite(firstTokenMs) && firstTokenMs >= 0)
      latencies.push(firstTokenMs);
    if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
      decodedTokens += reply.tokens;
      generationMs += duration;
    }
    if (typeof reasoningCorrect === 'boolean') {
      gradedReplies++;
      if (reasoningCorrect) correctReplies++;
    }
  }
  latencies.sort((a, b) => a - b);
  const mid = Math.floor(latencies.length / 2);
  return {
    replyCount: replies.length,
    timedFirstTokens: latencies.length,
    medianFirstTokenMs: latencies.length
      ? (latencies[mid] + latencies[Math.floor((latencies.length - 1) / 2)]) / 2
      : null,
    tokensPerSecond: generationMs ? (decodedTokens * 1000) / generationMs : null,
    gradedReplies,
    reasoningAccuracyPct: gradedReplies ? (correctReplies / gradedReplies) * 100 : null,
  };
}

function sessionRow({ replies, ...session }: SessionSample) {
  const completionTokens = replies.reduce((sum, r) => sum + r.tokens, 0);
  return {
    ...session,
    completionTokens,
    totalTokens: session.promptTokens + completionTokens,
  };
}

export type SessionRow = ReturnType<typeof sessionRow>;

function tokenSeries(rows: readonly SessionRow[], range: TimeRange, asOf: number) {
  const times = rows.flatMap((row) => (row.updatedAt === null ? [] : [row.updatedAt]));
  const start =
    range === 'live' ? Math.min(asOf - WINDOWS['24h'], ...times) : asOf - WINDOWS[range];
  const end = range === 'live' ? Math.max(asOf, ...times) : asOf;
  const count = range === '7d' ? 14 : range === '30d' ? 30 : 12;
  const width = (end - start) / count;
  const buckets = Array.from({ length: count }, (_, i) => ({
    start: Math.floor(start + i * width),
    end: Math.floor(start + (i + 1) * width),
    promptTokens: 0,
    completionTokens: 0,
  }));
  for (const row of rows) {
    if (row.updatedAt === null) continue;
    // Include a thread updated exactly at the observation time in the final bucket.
    const bucket = buckets[Math.min(count - 1, Math.floor((row.updatedAt - start) / width))];
    bucket.promptTokens += row.promptTokens;
    bucket.completionTokens += row.completionTokens;
  }
  return buckets;
}

/** A read-only census of saved context, scoped by thread update time (not a billing log). */
export function buildTelemetryReport(
  workspace: readonly SessionSample[],
  range: TimeRange,
  asOf: number,
) {
  const source = workspace.length === 0 && range !== 'live' ? 'benchmark' : 'workspace';
  const samples = source === 'benchmark' ? benchmarkSamples(asOf) : workspace;
  const sessions =
    range === 'live'
      ? samples
      : samples.filter(
          ({ updatedAt }) =>
            updatedAt !== null && updatedAt >= asOf - WINDOWS[range] && updatedAt <= asOf,
        );
  const threads = sessions.map(sessionRow);
  const active = threads.filter((row) => row.totalTokens > 0);
  const replies = sessions.flatMap((session) => session.replies);
  const promptTokens = threads.reduce((sum, row) => sum + row.promptTokens, 0);
  const completionTokens = threads.reduce((sum, row) => sum + row.completionTokens, 0);
  const totalTokens = promptTokens + completionTokens;
  const capacity = active.reduce(
    (sum, row) =>
      sum + (row.modelId ? MODEL_PROFILES[row.modelId].contextWindow : MAX_CONTEXT_TOKENS),
    0,
  );
  const steps = replies.reduce((sum, reply) => sum + reply.steps, 0);
  const tracedReplies = replies.filter((r) => r.steps > 0).length;

  return {
    source,
    range,
    asOf: new Date(asOf).toISOString(),
    windowBasis: 'thread-updated-at' as const,
    totals: {
      promptTokens,
      completionTokens,
      totalTokens,
      activeThreadCount: active.length,
      contextEfficiencyPct: capacity ? (totalTokens / capacity) * 100 : 0,
      reasoningSteps: steps,
      reasoningDepthIndex: replies.length ? steps / replies.length : null,
      reasoningUtilizationPct: replies.length ? (tracedReplies / replies.length) * 100 : null,
      ...performanceMetrics(replies),
    },
    models: MODEL_IDS.map((modelId) => ({
      modelId,
      ...performanceMetrics(
        sessions.filter((s) => s.modelId === modelId).flatMap((s) => s.replies),
      ),
    })),
    threads,
    series: tokenSeries(threads, range, asOf),
  };
}

export type TelemetryReport = ReturnType<typeof buildTelemetryReport>;
