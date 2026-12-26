/** Live provider adapter for the answer-quality benchmark. Server-only. */
import {
  providerApiKeys,
  providers,
  streamProvider,
  type Connection,
  type ProviderUsage,
} from '../provider-client';
import type {
  AnswerGenerator,
  AnswerQualityUsage,
} from './types';

export class ProviderNotConfiguredError extends Error {
  constructor() {
    super('Answer-quality provider is not configured.');
    this.name = 'ProviderNotConfiguredError';
  }
}

function usageFromProvider(usage: ProviderUsage): AnswerQualityUsage {
  return {
    ...(usage.promptTokens !== undefined ? { promptTokens: usage.promptTokens } : {}),
    ...(usage.completionTokens !== undefined ? { completionTokens: usage.completionTokens } : {}),
    ...(usage.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}),
  };
}

/**
 * Create one generator per benchmark run. Only the first configured key for the
 * selected provider is used; no automatic failover can make a model's score
 * include another model's answer. Secrets stay inside this server-side closure.
 */
export function createProviderAnswerGenerator(options: {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
} = {}): AnswerGenerator {
  const env = options.env ?? (typeof process === 'undefined' ? {} : process.env);
  return async (request) => {
    const provider = request.model.provider;
    const apiKey = providerApiKeys(providers[provider].env, env)[0];
    if (!apiKey) throw new ProviderNotConfiguredError();
    const connection: Connection = { provider, model: request.model.model, apiKey };
    const started = Date.now();
    let ttftMs: number | undefined;
    let text = '';
    let usage: AnswerQualityUsage = {};
    let finishReason: 'length' | 'stop' | 'other' | undefined;
    const chunks = streamProvider(
      connection,
      request.messages.map((message) => ({ ...message })),
      request.signal,
      {
        maxOutputTokens: request.maxOutputTokens,
        temperature: request.temperature,
        fetchImpl: options.fetchImpl,
        noRetry: true,
        capacityRetryBudgetMs: 0,
        onUsage: (next) => {
          usage = { ...usage, ...usageFromProvider(next) };
        },
        onFinish: (reason) => {
          finishReason = reason;
        },
      },
    );
    for await (const chunk of chunks) {
      if (ttftMs === undefined && chunk.trim()) ttftMs = Date.now() - started;
      text += chunk;
    }
    return {
      text,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      latencyMs: Date.now() - started,
      usage,
      ...(finishReason ? { finishReason } : {}),
    };
  };
}
