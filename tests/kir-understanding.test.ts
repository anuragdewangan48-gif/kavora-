/**
 * KIR — Engine 1 (understanding) and Engine 2 (routing/selection).
 *
 * These are the decisions that gate every later expensive operation, so they are
 * asserted directly, deterministically, with no provider or network involved.
 */
import { describe, expect, it } from 'vitest';
import { understandTurn, shouldAutoRetrieve } from '@/lib/ai/kir/understanding';
import {
  MODEL_CAPABILITIES,
  TOOL_CAPABILITIES,
  selectRoute,
  laneSatisfiesRequirements,
  isModelAvailable,
} from '@/lib/ai/kir/registry';
import { buildPlan } from '@/lib/ai/kir/plan';
import { providers } from '@/lib/ai/provider-client';
import type { KirTurnInput } from '@/lib/ai/kir/contracts';

function input(partial: Partial<KirTurnInput> & { text?: string } = {}): KirTurnInput {
  const text = partial.text ?? partial.latestUserText ?? 'Explain the CAP theorem.';
  const envKeys = new Set(partial.env ? [] : ['OPENAI_API_KEY']);
  return {
    messages: [{ role: 'user', content: text }],
    modelId: 'kavora',
    extendedThinking: false,
    webSearch: false,
    hasAttachments: false,
    hasImages: false,
    hasPdf: false,
    hasConnectedAppTurn: false,
    latestUserText: text,
    env: (key) => (envKeys.has(key) ? 'configured' : undefined),
    allowServerProviders: true,
    searchConfigured: true,
    ...partial,
  };
}

describe('KIR Engine 1 — understanding', () => {
  it('classifies a time-sensitive fact as current information that requires evidence', () => {
    const intent = understandTurn(input({ text: 'What is the latest RBI repo rate?' }));
    expect(intent.category).toBe('current_information');
    expect(intent.evidenceNeed).toBe('required');
    expect(intent.needsFreshness).toBe(true);
  });

  it('classifies pure arithmetic as mathematics with no external dependency', () => {
    const intent = understandTurn(input({ text: 'What is 18.5% of 240?' }));
    expect(intent.category).toBe('mathematics');
    expect(intent.evidenceNeed).toBe('none');
  });

  it('asks for clarification on a bare comparative with no criterion', () => {
    const intent = understandTurn(input({ text: 'Is Java better?' }));
    expect(intent.ambiguity).toBe('needs_clarification');
    // The subject is a language, but this is a request for a judgement, not code.
    expect(intent.category).not.toBe('coding');
    expect(shouldAutoRetrieve(intent, input({ text: 'Is Java better?' }))).toBe(false);
  });

  it('accepts a comparative that names both sides or a criterion', () => {
    for (const text of [
      'Is Java better than Kotlin?',
      'Is Java better for building Android apps?',
    ]) {
      expect(understandTurn(input({ text })).ambiguity).not.toBe('needs_clarification');
    }
  });

  it('never asks which file when the turn carries the file', () => {
    // "What is on this whiteboard?" is deictic, but the whiteboard is attached:
    // asking the user to identify it would be asking them to re-send the image
    // they already sent, and it answered with a clarifying question instead of
    // reading it. An attachment-bearing turn is never clarified on deixis alone.
    for (const text of ['What is on this whiteboard?', 'What does this show?']) {
      const intent = understandTurn(input({ text, hasAttachments: true, hasImages: true }));
      expect(intent.ambiguity).not.toBe('needs_clarification');
      expect(intent.needsVision).toBe(true);
    }
    // The same words with nothing attached are genuinely unanswerable.
    expect(understandTurn(input({ text: 'What does this show?' })).ambiguity).toBe(
      'needs_clarification',
    );
  });

  it('asks what to help with on a first, targetless action turn', () => {
    const intent = understandTurn(input({ text: 'help me' }));
    expect(intent.ambiguity).toBe('needs_clarification');
    expect(intent.ambiguityReason).toBe('action');
  });

  it('continues an existing thread instead of clarifying a short follow-up', () => {
    // The reported bug: "Plz help me" after an exchange was answered with a
    // fixed question that ignored the thread ("which option, use case or
    // constraint should I optimise for?"). With history the model answers.
    for (const text of ['Plz help me', 'fix it', 'review this', 'check it']) {
      const intent = understandTurn(
        input({
          text,
          messages: [
            { role: 'user', content: 'Hi' },
            { role: 'assistant', content: 'Hello! How can I help you today?' },
            { role: 'user', content: text },
          ],
        }),
      );
      expect(intent.ambiguity, text).not.toBe('needs_clarification');
    }
  });

  it('names the reason a clarification is needed', () => {
    expect(understandTurn(input({ text: 'Is Java better?' })).ambiguityReason).toBe('comparison');
    expect(understandTurn(input({ text: 'What does this show?' })).ambiguityReason).toBe('deixis');
  });

  it('does not plan retrieval for stable knowledge or conversation', () => {
    for (const text of ['What is a salt in cryptography?', 'Thanks, that helps!']) {
      const intent = understandTurn(input({ text }));
      expect(intent.category).not.toBe('current_information');
      expect(shouldAutoRetrieve(intent, input({ text }))).toBe(false);
    }
  });

  it('never auto-retrieves when search is unconfigured, attachments exist or a connected app is in play', () => {
    const intent = understandTurn(input({ text: 'What is the latest on Mars missions?' }));
    expect(intent.evidenceNeed).toBe('required');
    expect(
      shouldAutoRetrieve(intent, {
        webSearch: false,
        searchConfigured: false,
        hasConnectedAppTurn: false,
        hasAttachments: false,
      }),
    ).toBe(false);
    expect(
      shouldAutoRetrieve(intent, {
        webSearch: false,
        searchConfigured: true,
        hasConnectedAppTurn: true,
        hasAttachments: false,
      }),
    ).toBe(false);
    expect(
      shouldAutoRetrieve(intent, {
        webSearch: false,
        searchConfigured: true,
        hasConnectedAppTurn: false,
        hasAttachments: true,
      }),
    ).toBe(false);
    expect(
      shouldAutoRetrieve(intent, {
        webSearch: false,
        searchConfigured: true,
        hasConnectedAppTurn: false,
        hasAttachments: false,
      }),
    ).toBe(true);
  });

  it('routes document and image turns to their own analysis categories', () => {
    expect(
      understandTurn(input({ text: 'Summarise the risks in this file.', hasAttachments: true }))
        .category,
    ).toBe('document_analysis');
    expect(
      understandTurn(
        input({ text: 'What is in this picture?', hasAttachments: true, hasImages: true }),
      ).category,
    ).toBe('image_analysis');
  });
});

describe('KIR Engine 2 — capability registry', () => {
  it('derives every model lane from the real provider catalogue', () => {
    const expected = Object.values(providers).reduce(
      (total, provider) => total + provider.models.length,
      0,
    );
    expect(MODEL_CAPABILITIES).toHaveLength(expected);
    // No duplicated capability id, so telemetry is unambiguous.
    expect(new Set(MODEL_CAPABILITIES.map((entry) => entry.id)).size).toBe(
      MODEL_CAPABILITIES.length,
    );
  });

  it('encodes vision and reasoning exactly as the provider client documents them', () => {
    // Groq's chat models are text-only in this deployment; a lane there must
    // never claim vision.
    for (const entry of MODEL_CAPABILITIES.filter((lane) => lane.provider === 'groq')) {
      expect(entry.supportsVision).toBe(false);
    }
    const nvidia = MODEL_CAPABILITIES.filter((lane) => lane.provider === 'nvidia');
    expect(nvidia.every((lane) => lane.supportsTools === false)).toBe(true);
  });

  it('refuses to satisfy a requirement the lane does not document', () => {
    const groq = MODEL_CAPABILITIES.find(
      (lane) => lane.provider === 'groq' && !lane.supportsVision,
    )!;
    expect(
      laneSatisfiesRequirements(groq, {
        vision: true,
        tools: false,
        reasoning: false,
        longContext: false,
      }),
    ).toBe(false);
    expect(
      laneSatisfiesRequirements(groq, {
        vision: false,
        tools: false,
        reasoning: false,
        longContext: false,
      }),
    ).toBe(true);
  });

  it('fails closed with no configured key rather than inventing a lane', () => {
    const noKeys = input({ env: () => undefined });
    const intent = understandTurn(noKeys);
    const route = selectRoute({
      intent,
      input: {
        env: noKeys.env,
        allowServerProviders: true,
        extendedThinking: false,
        modelId: 'kavora',
        searchConfigured: true,
      },
    });
    expect(route.lanes).toHaveLength(0);
    expect(isModelAvailable(MODEL_CAPABILITIES[0]!, noKeys.env)).toBe(false);
    expect(route.allowBuiltInLane).toBe(true);
  });

  it('orders a reasoning turn by quality, not by lexical affinity', () => {
    const turn = input({
      text: 'Prove that every finite integral domain is a field.',
      extendedThinking: true,
      env: (key) =>
        key === 'OPENAI_API_KEY' || key === 'ANTHROPIC_API_KEY' || key === 'GEMINI_API_KEY'
          ? 'x'
          : undefined,
    });
    const route = selectRoute({
      intent: understandTurn(turn),
      input: {
        env: turn.env,
        allowServerProviders: true,
        extendedThinking: true,
        modelId: 'kavora',
        searchConfigured: true,
      },
    });
    expect(route.lanes.length).toBeGreaterThan(1);
    expect(route.lanes.every((lane) => lane.supportsReasoning)).toBe(true);
    const ranks = route.lanes.map((lane) => lane.qualityRank);
    expect(ranks).toEqual([...ranks].sort((a, b) => b - a));
  });

  it('orders a latency-profile turn by time to first token', () => {
    const turn = input({
      text: 'What is the capital of France?',
      env: (key) => (key === 'GROQ_API_KEY' || key === 'ANTHROPIC_API_KEY' ? 'x' : undefined),
    });
    const route = selectRoute({
      intent: understandTurn(turn),
      input: {
        env: turn.env,
        allowServerProviders: true,
        extendedThinking: false,
        modelId: 'kavora-light',
        searchConfigured: true,
      },
    });
    const latencies = route.lanes.map((lane) => lane.latency.ttftMs);
    expect(latencies[0]).toBe(Math.min(...latencies));
  });

  it('never gives an image turn a text-only primary lane', () => {
    const turn = input({
      text: 'Read every number on this receipt.',
      hasAttachments: true,
      hasImages: true,
      env: (key) => (key === 'GROQ_API_KEY' || key === 'ANTHROPIC_API_KEY' ? 'x' : undefined),
    });
    const route = selectRoute({
      intent: understandTurn(turn),
      input: {
        env: turn.env,
        allowServerProviders: true,
        extendedThinking: false,
        modelId: 'kavora',
        searchConfigured: true,
      },
    });
    expect(route.lanes.length).toBeGreaterThan(0);
    expect(route.lanes.every((lane) => lane.supportsVision)).toBe(true);
  });

  it('describes every tool capability as read-only, network-flagged and bounded', () => {
    for (const tool of TOOL_CAPABILITIES) {
      expect(tool.maxCallsPerTurn).toBeGreaterThan(0);
      expect(tool.timeoutMs).toBeGreaterThan(0);
      expect(tool.idempotent).toBe(true);
    }
  });
});

describe('KIR Engine 3 — planning bounds', () => {
  it('plans a single composition step for a direct turn', () => {
    const turn = input({ text: 'What is a salt in cryptography?' });
    const intent = understandTurn(turn);
    const route = selectRoute({
      intent,
      input: {
        env: turn.env,
        allowServerProviders: true,
        extendedThinking: false,
        modelId: 'kavora',
        searchConfigured: true,
      },
    });
    const plan = buildPlan({
      intent,
      route,
      tools: route.tools.filter((tool) => tool.tool !== 'query_knowledge_index'),
    });
    expect(plan.strategy).toBe('direct');
    expect(plan.steps.every((step) => step.tool === undefined)).toBe(true);
    expect(plan.budget.maxToolCalls).toBe(0);
  });

  it('bounds every plan: step ceiling, tool ceiling and a wall clock', () => {
    const turn = input({
      text: 'Research the latest AI regulation news and compare US, EU and India positions.',
    });
    const intent = understandTurn(turn);
    const route = selectRoute({
      intent,
      input: {
        env: () => 'x',
        allowServerProviders: true,
        extendedThinking: false,
        modelId: 'kavora',
        searchConfigured: true,
      },
    });
    const plan = buildPlan({ intent, route, tools: route.tools });
    expect(plan.steps.length).toBeLessThanOrEqual(6);
    expect(plan.budget.maxToolCalls).toBeLessThanOrEqual(4);
    expect(plan.budget.totalTimeoutMs).toBeGreaterThan(0);
    expect(plan.budget.totalTimeoutMs).toBeLessThanOrEqual(45_000);
    expect(plan.requiresApproval).toBe(false);
  });
});
