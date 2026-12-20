// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { validateChatRequest } from '@/lib/ai/validation';
import {
  validateSpeculationRequest,
  speculationContextKey,
  type SpeculationContext,
} from '@/lib/ai/speculative-engine';
import { selectRoute } from '@/lib/ai/kir/registry';
import { understandTurn } from '@/lib/ai/kir/understanding';
import { sanitizeTelemetry } from '@/lib/ai/kir/observability';
import type { KirTelemetry, KirTurnInput } from '@/lib/ai/kir/contracts';
import {
  supportsDocumentedReasoning,
  supportsDocumentedVision,
} from '@/lib/ai/provider-client';
import { getModel, MODELS } from '@/lib/models';
import { createDefaultSnapshot, parseWorkspace } from '@/lib/workspace-storage';

const messages = [{ role: 'user' as const, content: 'Explain the trade offs.' }];

function kirInput(modelId: string, overrides: Partial<KirTurnInput> = {}): KirTurnInput {
  return {
    messages,
    modelId,
    pinSelectedModel: true,
    extendedThinking: false,
    webSearch: false,
    hasAttachments: false,
    hasImages: false,
    hasPdf: false,
    hasConnectedAppTurn: false,
    latestUserText: messages[0].content,
    env: (key) =>
      key === 'TOKENROUTER_API_KEY' || key === 'GROQ_API_KEY' ? 'test-key' : undefined,
    allowServerProviders: true,
    searchConfigured: false,
    ...overrides,
  };
}

function telemetryWithLanes(lanes: string[]): KirTelemetry {
  return {
    requestId: 'kir_test_1',
    surface: 'chat',
    startedAt: '',
    intent: {
      category: 'conversation',
      complexity: 'simple',
      ambiguity: 'none',
      evidenceNeed: 'none',
      signals: [],
    },
    route: {
      strategy: 'direct',
      model: 'z-ai/glm-5.3',
      provider: 'tokenrouter',
      lanes,
      tools: [],
      fallbacks: 0,
      rationale: 'safe',
    },
    plan: { steps: 1, requiredSteps: 1, toolCalls: 0, maxSteps: 1 },
    execution: { attempted: 0, succeeded: 0, failed: 0, timedOut: 0, retries: 0, totalLatencyMs: 0 },
    evidence: { sources: 0, liveSources: 0, claimsChecked: 0, unsupported: 0, contradicted: 0 },
    completion: { state: 'COMPLETED' },
  };
}

describe('explicit catalog selections and automatic profiles', () => {
  it('treats an omitted model as the automatic Kavora profile', () => {
    const result = validateChatRequest({ messages });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.modelId).toBe('kavora');
      expect(result.data.pinSelectedModel).toBe(false);
    }
  });

  it('pins an explicit selection of the default catalog model', () => {
    const result = validateChatRequest({
      messages,
      modelId: 'gemini-3.8-flash',
      pinSelectedModel: false,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.modelId).toBe('gemini-3.8-flash');
      expect(result.data.pinSelectedModel).toBe(true);
    }
  });

  it('keeps a normalized explicit catalog selection pinned', () => {
    const result = validateChatRequest({
      messages,
      modelId: '  gemini-3.8-flash  ',
      pinSelectedModel: false,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.modelId).toBe('gemini-3.8-flash');
      expect(result.data.pinSelectedModel).toBe(true);
    }
  });

  it('normalizes Pro and Light aliases without pinning them', () => {
    for (const [alias, canonical] of [['pro', 'kavora-pro'], ['light', 'kavora-light']] as const) {
      const result = validateChatRequest({ messages, modelId: alias, pinSelectedModel: true });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.modelId).toBe(canonical);
        expect(result.data.pinSelectedModel).toBe(false);
      }
    }
  });

  it('rejects a retired model instead of substituting the default', () => {
    const result = validateChatRequest({ messages, modelId: 'gemini-3.5-flash' });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'modelId', code: 'invalid_model' }),
    ]));
  });

  it('uses an automatic fresh workspace rather than an implicit catalog pin', () => {
    expect(createDefaultSnapshot().modelId).toBe('kavora');
  });
});

describe('retired workspace selections remain visible history', () => {
  it('restores a retired top-level selection without rewriting it', () => {
    const snapshot = {
      ...createDefaultSnapshot(),
      modelId: 'gemini-3.5-flash',
      threads: [{
        id: 'saved', title: 'Saved', group: 'Today' as const,
        modelId: 'gemini-3.5-flash', updatedAt: '2026-01-01T00:00:00Z',
      }],
      conversations: { saved: [] },
      activeId: 'saved',
    };
    const restored = parseWorkspace(JSON.stringify(snapshot));
    expect(restored?.modelId).toBe('gemini-3.5-flash');
    expect(restored?.threads[0]?.modelId).toBe('gemini-3.5-flash');
  });

  it('canonicalizes only the automatic aliases', () => {
    const snapshot = {
      ...createDefaultSnapshot(),
      modelId: 'pro',
      threads: [{
        id: 'saved', title: 'Saved', group: 'Today' as const,
        modelId: 'light', updatedAt: '2026-01-01T00:00:00Z',
      }],
      conversations: { saved: [] }, activeId: 'saved',
    };
    const restored = parseWorkspace(JSON.stringify(snapshot));
    expect(restored?.modelId).toBe('kavora-pro');
    expect(restored?.threads[0]?.modelId).toBe('kavora-light');
  });
});

describe('pinned KIR lanes obey hard capabilities and credential scope', () => {
  it('does not route a vision request to a text-only pinned model', () => {
    const input = kirInput('glm-5.3', { hasImages: true, hasAttachments: true });
    const intent = { ...understandTurn(input), needsVision: true };
    const route = selectRoute({ intent, input });
    expect(route.lanes).toEqual([]);
    expect(route.allowBuiltInLane).toBe(false);
  });

  it('does not route extended thinking to a pinned model without reasoning support', () => {
    const input = kirInput('llama-3.3-70b', { extendedThinking: true });
    const route = selectRoute({ intent: understandTurn(input), input });
    expect(route.lanes).toEqual([]);
  });

  it('allows a matching caller-owned pinned lane without a server key', () => {
    const input = kirInput('glm-5.3', {
      env: () => undefined,
      allowServerProviders: false,
      providerConfig: { provider: 'tokenrouter', byok: true },
    } as Partial<KirTurnInput>);
    const route = selectRoute({ intent: understandTurn(input), input });
    expect(route.lanes.map((lane) => lane.model)).toEqual(['z-ai/glm-5.3']);
  });

  it('rejects a conflicting caller-owned provider for a pinned model', () => {
    const input = kirInput('glm-5.3', {
      env: () => undefined,
      providerConfig: { provider: 'gemini', byok: true },
    } as Partial<KirTurnInput>);
    const route = selectRoute({ intent: understandTurn(input), input });
    expect(route.lanes).toEqual([]);
  });

  it('rejects conflicting provider hints even when no BYOK key is present', () => {
    for (const providerConfig of [
      { provider: 'gemini', byok: false },
      { provider: 'tokenrouter', byok: false, upstreamModel: 'z-ai/another-model' },
    ] as const) {
      const input = kirInput('glm-5.3', { providerConfig } as Partial<KirTurnInput>);
      const route = selectRoute({ intent: understandTurn(input), input });
      expect(route.lanes).toEqual([]);
      expect(route.allowBuiltInLane).toBe(false);
    }
  });
});

describe('catalog capability metadata', () => {
  it('recognizes documented reasoning and vision on the exact picker lanes', () => {
    expect(supportsDocumentedReasoning('groq', 'openai/gpt-oss-20b')).toBe(true);
    expect(supportsDocumentedReasoning('groq', 'qwen/qwen3.8-27b')).toBe(true);
    expect(supportsDocumentedReasoning('gemini', 'gemini-3.6-flash')).toBe(true);
    expect(supportsDocumentedReasoning('gemini', 'gemini-3.5-flash-lite')).toBe(true);
    expect(supportsDocumentedVision('groq', 'qwen/qwen3.8-27b')).toBe(true);
    expect(supportsDocumentedVision('tokenrouter', 'z-ai/glm-5.4')).toBe(true);
    // GLM 5.3 is text-only on OrcaRouter, so it must not be handed image parts.
    expect(supportsDocumentedVision('tokenrouter', 'z-ai/glm-5.3')).toBe(false);
    expect(supportsDocumentedVision('gemini', 'gemini-3.6-flash')).toBe(true);
  });

  it('uses unique exact pairs and provider-specific documented context windows', () => {
    const pairs = MODELS.map((model) => `${model.provider}:${model.apiModelId}`);
    expect(new Set(pairs).size).toBe(MODELS.length);
    for (const id of ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'] as const) {
      expect(getModel(id).contextWindow).toBe(1_048_576);
    }
    expect(getModel('qwen-3.8-27b').contextWindow).toBe(131_072);
    expect(getModel('qwen-3.8-max').supportsThinking).toBe(false);
  });

  it('keeps unknown upstream models fail-closed', () => {
    expect(supportsDocumentedReasoning('openrouter', 'example/unknown-model')).toBe(false);
    expect(supportsDocumentedVision('openrouter', 'example/unknown-model')).toBe(false);
    expect(supportsDocumentedReasoning('tokenrouter', 'example/unknown-model')).toBe(false);
    expect(supportsDocumentedVision('tokenrouter', 'example/unknown-model')).toBe(false);
  });
});

describe('KIR telemetry registry-aware identifiers', () => {
  it('preserves registered slash-containing lane and model IDs but drops hostile IDs', () => {
    const sanitized = sanitizeTelemetry(telemetryWithLanes([
      'tokenrouter:z-ai/glm-5.3',
      'tokenrouter:../../etc/passwd',
      'not-registered',
    ]));
    expect(sanitized.route).toMatchObject({
      model: 'z-ai/glm-5.3',
      lanes: ['tokenrouter:z-ai/glm-5.3'],
    });
    expect(JSON.stringify(sanitized)).not.toContain('passwd');
    expect(JSON.stringify(sanitized)).not.toContain('not-registered');
  });
});

describe('speculative request identity', () => {
  const context: SpeculationContext = {
    modelId: 'glm-5.3', extendedThinking: false, webSearch: false,
    responseStyle: 'balanced', threadId: 'thread_1', history: [],
  };

  it('includes deep research in the generation key', () => {
    const chat = speculationContextKey(context);
    const research = speculationContextKey({ ...context, deepResearch: true });
    expect(research).not.toBe(chat);
  });

  it('accepts provider context on commit so BYOK prefetch and commit can join', () => {
    const result = validateSpeculationRequest({
      action: 'commit', prompt: 'Explain consensus.', context,
      providerConfig: { provider: 'openrouter', apiKey: 'caller-owned-key-0001' },
    });
    expect(result.ok).toBe(true);
  });

  it('does not silently discard deep research from a prefetch context', () => {
    const result = validateSpeculationRequest({
      action: 'prefetch', draft: 'Explain consensus.', context: { ...context, deepResearch: true },
    });
    expect(result.ok).toBe(true);
    if (result.ok && result.data.action === 'prefetch') {
      expect(result.data.context.deepResearch).toBe(true);
    }
  });
});
