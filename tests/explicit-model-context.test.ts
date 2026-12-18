// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  SpeculativeCache,
  startSpeculation,
  type SpeculationContext,
  type SpeculativeEngineDeps,
} from '@/lib/ai/speculative-engine';
import type { Connection } from '@/lib/ai/provider-client';
import {
  createDeepResearchCompleter,
  resolveSynthesisLanes,
  type DeepResearchCompleterOptions,
} from '@/server/research/deep-research-completer';

const DRAFT = 'Explain the practical trade offs of distributed consensus systems in detail.';

function context(modelId: SpeculationContext['modelId']): SpeculationContext {
  return {
    modelId,
    extendedThinking: false,
    webSearch: false,
    responseStyle: 'balanced',
    threadId: 'thread_1',
    history: [],
  };
}

const ENV = {
  KAVORA_SERVER_PROVIDERS: 'on',
  OPENROUTER_API_KEY: 'openrouter-test-key-0001',
  GEMINI_API_KEY: 'gemini-test-key-0001',
  GROQ_API_KEY: 'groq-test-key-0001',
};

describe('speculative generation context isolation', () => {
  it('does not join or reuse a draft generated for another picker model', async () => {
    const cache = new SpeculativeCache();
    const connections: Connection[] = [];
    const streamImpl: SpeculativeEngineDeps['streamImpl'] = async function* (connection) {
      connections.push(connection);
      yield `Answer from ${connection.model}.`;
    };
    const deps: SpeculativeEngineDeps = { env: ENV, streamImpl };

    const glm = startSpeculation(
      { draft: DRAFT, scope: 'owner:1', context: context('glm-5.3') },
      deps,
      cache,
    );
    await glm.done;
    const gemini = startSpeculation(
      { draft: DRAFT, scope: 'owner:1', context: context('gemini-3.8-flash') },
      deps,
      cache,
    );
    await gemini.done;

    expect(gemini.joined).toBe(false);
    expect(connections.map((lane) => [lane.provider, lane.model])).toEqual([
      ['openrouter', 'z-ai/glm-5.3:free'],
      ['gemini', 'gemini-3.8-flash'],
    ]);
    expect(glm.entry.firstChunk).toContain('z-ai/glm-5.3:free');
    expect(gemini.entry.firstChunk).toContain('gemini-3.8-flash');
  });

  it.each([
    ['extended thinking', { extendedThinking: true }],
    ['web search', { webSearch: true }],
    ['response style', { responseStyle: 'concise' as const }],
    ['thread', { threadId: 'thread_2' }],
    ['history', { history: [{ role: 'user' as const, content: 'Earlier context.' }] }],
  ])('does not join a draft when %s changes', async (_label, change) => {
    const cache = new SpeculativeCache();
    const streamImpl: SpeculativeEngineDeps['streamImpl'] = async function* () {
      yield 'A real provider answer.';
    };
    const deps: SpeculativeEngineDeps = {
      env: ENV,
      streamImpl,
      webSearch: async () => null,
    };
    const base = context('glm-5.3');
    const first = startSpeculation(
      { draft: DRAFT, scope: 'owner:1', context: base },
      deps,
      cache,
    );
    await first.done;
    const second = startSpeculation(
      {
        draft: DRAFT,
        scope: 'owner:1',
        context: { ...base, ...change },
      },
      deps,
      cache,
    );
    await second.done;

    expect(second.joined).toBe(false);
  });
});

describe('Deep Research honors the explicit picker selection', () => {
  it('resolves only the selected GLM lane, ignoring configured and built-in alternatives', () => {
    const deps = {
      env: {
        ...ENV,
        KAVORA_DEEP_RESEARCH_PROVIDER: 'groq',
        KAVORA_DEEP_RESEARCH_MODEL: 'llama-3.3-70b-versatile',
      },
      modelId: 'glm-5.3',
      pinSelectedModel: true,
    } as DeepResearchCompleterOptions;

    const lanes = resolveSynthesisLanes(
      new Headers({ 'x-kavora-default-live': 'true' }),
      deps,
    );

    expect(lanes).toHaveLength(1);
    expect(lanes[0]).toMatchObject({
      provider: 'openrouter',
      model: 'z-ai/glm-5.3:free',
      apiKey: 'openrouter-test-key-0001',
    });
  });

  it('surfaces the selected provider error without trying another synthesis lane', async () => {
    const upstream = vi.fn<typeof fetch>(async () => new Response('denied', { status: 403 }));
    const deps = {
      env: ENV,
      fetchImpl: upstream,
      logger: () => undefined,
      modelId: 'glm-5.3',
      pinSelectedModel: true,
    } as DeepResearchCompleterOptions;
    const complete = createDeepResearchCompleter(
      new Headers({ 'x-kavora-default-live': 'true' }),
      deps,
    );

    expect(complete).not.toBeNull();
    await expect(
      complete!([{ role: 'user', content: 'Write the research brief.' }], {
        maxTokens: 100,
      }),
    ).rejects.toMatchObject({ kind: 'authentication', status: 403 });
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(String(upstream.mock.calls[0]?.[0])).toBe(
      'https://openrouter.ai/api/v1/chat/completions',
    );
    expect(JSON.parse(String(upstream.mock.calls[0]?.[1]?.body))).toMatchObject({
      model: 'z-ai/glm-5.3:free',
    });
  });
});
