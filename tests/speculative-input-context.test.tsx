import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useSpeculativeInput, type SpeculationHit } from '@/hooks/useSpeculativeInput';

const DRAFT = 'Explain the practical trade offs of distributed consensus systems in detail.';

function summary(modelId: string) {
  const model = modelId === 'gpt-oss-120b' ? 'openai/gpt-oss-120b' : 'gemini-3.5-flash-lite';
  const provider = modelId === 'gpt-oss-120b' ? 'groq' : 'gemini';
  return {
    status: 'ready',
    speculationId: `spec_${modelId.replace(/[^a-z0-9]/gi, '_')}`,
    semanticHash: 'hash',
    intent: 'reasoning',
    modality: 'text',
    complexity: 'complex',
    tier: 'balanced',
    route: {
      tier: 'balanced',
      intent: 'reasoning',
      complexity: 'complex',
      primary: { provider, model },
      secondary: null,
      lanes: [{ provider, model }],
      failoverAfterMs: 2500,
      rationale: 'exact test selection',
    },
    prefetch: { ragChunks: 0, knowledgeHits: 0, webSources: 0, prewarmed: [] },
    firstChunk: `Answer from ${model}.`,
    laneSwitches: [],
    createdAt: Date.now(),
    expiresAt: Date.now() + 90_000,
    ageMs: 0,
    similarityThreshold: 0.88,
  };
}

describe('speculative input context', () => {
  it('does not consume or suppress a draft after the picker model changes', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { context: { modelId: string } };
      return Response.json(summary(body.context.modelId));
    });
    const { result, rerender } = renderHook(
      ({ modelId }) =>
        useSpeculativeInput({
          getContext: () => ({ modelId }),
          fetchImpl,
          pauseMs: 0,
          minChars: 1,
          minWords: 1,
        }),
      { initialProps: { modelId: 'gpt-oss-120b' } },
    );

    act(() => result.current.updateDraft(DRAFT));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.result?.firstChunk).toContain('openai/gpt-oss-120b');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    rerender({ modelId: 'gemini-3.5-flash-lite' });
    let hit: SpeculationHit | null = null;
    act(() => {
      hit = result.current.consume(DRAFT);
    });
    expect(hit).toBeNull();

    act(() => result.current.updateDraft(DRAFT));
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.result?.firstChunk).toContain('gemini-3.5-flash-lite'));

    let nextHit: SpeculationHit | null = null;
    act(() => {
      nextHit = result.current.consume(DRAFT);
    });
    expect(nextHit).toMatchObject({
      firstChunk: expect.stringContaining('gemini-3.5-flash-lite'),
    });
  });
});
