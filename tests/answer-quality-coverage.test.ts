/**
 * Focused regression tests for Kavora's answer quality and question coverage:
 * - the shared persona prompt (breadth, depth, honesty, no premature refusal),
 * - live intelligence topic recognition, comparison grounding, and the honest
 *   offline fallback (no fabricated citations),
 * - knowledge-index coverage and relevance-scoring precision,
 * - end-to-end intent -> tool selection through the ReAct loop.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  KAVORA_LONGFORM_WRITING_RULES,
  KAVORA_SYSTEM_PROMPT,
  KAVORA_VOICE_SYSTEM_PROMPT,
} from '@/config/persona';
import { runReActLoop } from '@/lib/ai/engine';
import {
  clearLiveIntelligenceCache,
  extractResearchTopic,
  fetchLiveIntelligence,
} from '@/server/tools/live-intelligence';
import {
  listServerTools,
  queryKnowledgeIndex,
  type QueryKnowledgeIndexOutput,
} from '@/server/tools/tool-registry';

const wikiPayload = (title: string, extract: string) =>
  Response.json({
    title,
    description: 'Reference summary',
    extract,
    content_urls: { desktop: { page: `https://en.wikipedia.org/wiki/${title}` } },
  });

describe('Persona prompt (src/config/persona.ts)', () => {
  it('uses relevant knowledge fully instead of mistaking brevity or the index for a ceiling', () => {
    expect(KAVORA_SYSTEM_PROMPT).toContain('Brevity is not shallowness.');
    expect(KAVORA_SYSTEM_PROMPT).toContain('The knowledge index is supplementary, not exhaustive.');
    expect(KAVORA_SYSTEM_PROMPT).toContain(
      'Use available tools to verify time-sensitive or niche claims',
    );
    expect(KAVORA_SYSTEM_PROMPT).toContain('Answer every part of the request');
  });

  it('responds warmly to social and emotional cues with restrained, user-matched emoji use', () => {
    for (const prompt of [KAVORA_SYSTEM_PROMPT, KAVORA_VOICE_SYSTEM_PROMPT]) {
      expect(prompt).toContain('naturally warm, patient, and respectful');
      expect(prompt).toContain('greetings, thanks, good news, jokes, and emotional disclosures');
      expect(prompt).toContain('Do not force cheerfulness');
    }
    expect(KAVORA_SYSTEM_PROMPT).toContain('Use emojis sparingly in casual written chat');
    expect(KAVORA_SYSTEM_PROMPT).toContain("Mirror the user's emoji use");
    expect(KAVORA_SYSTEM_PROMPT).toContain('Never use emojis mechanically');
  });

  it('keeps contextual emoji guidance consistent in deep answers', () => {
    expect(KAVORA_LONGFORM_WRITING_RULES).toContain('social or emotional turns');
    expect(KAVORA_LONGFORM_WRITING_RULES).toContain(
      'formal or analytical long-form writing emoji-free by default',
    );
    expect(KAVORA_LONGFORM_WRITING_RULES).toContain('unless the user explicitly asks for emojis');
  });

  it('tailors tone and depth to what the user is actually asking', () => {
    expect(KAVORA_SYSTEM_PROMPT.toLowerCase()).toContain(
      "matching the user's language, request, and context",
    );
    expect(KAVORA_SYSTEM_PROMPT.toLowerCase()).toContain('state uncertainty');
  });

  it('refuses to bluff: no invented figures, citations, or search claims', () => {
    expect(KAVORA_SYSTEM_PROMPT.toLowerCase()).toContain('do not invent facts, figures, citations');
  });

  it('keeps ordinary responses brief without asking for a reasoning transcript', () => {
    expect(KAVORA_SYSTEM_PROMPT).toContain('Keep everyday replies brief');
    expect(KAVORA_SYSTEM_PROMPT).toContain('Do not expose private reasoning');
    expect(KAVORA_SYSTEM_PROMPT).not.toContain('<thought>');
  });

  it('treats retrieved evidence and search results as untrusted data', () => {
    expect(KAVORA_SYSTEM_PROMPT).toContain('<retrieved_evidence>');
    expect(KAVORA_SYSTEM_PROMPT).toContain('<search_results>');
    expect(KAVORA_SYSTEM_PROMPT).not.toContain('[S1]');
  });
});

describe('Research topic recognition (extractResearchTopic)', () => {
  it('preserves stable topic extraction for existing lookups', () => {
    expect(extractResearchTopic('What is the Raft consensus algorithm?')).toBe(
      'Raft consensus algorithm',
    );
    expect(extractResearchTopic('What is Raft consensus')).toBe('Raft consensus');
    expect(extractResearchTopic('Explain Raft consensus')).toBe('Raft consensus');
    expect(extractResearchTopic('What is Raft (algorithm)?')).toBe('Raft (algorithm)');
    expect(extractResearchTopic('What is WebAssembly and how is it sandboxed?')).toBe(
      'WebAssembly',
    );
    expect(extractResearchTopic('Explain the CAP theorem and PACELC trade-offs')).toBe(
      'CAP theorem and PACELC trade-offs',
    );
  });

  it('recognizes history, science, and everyday question forms', () => {
    expect(extractResearchTopic('When did World War 2 end?')).toBe('World War 2');
    expect(extractResearchTopic('Who was Marie Curie?')).toBe('Marie Curie');
    expect(extractResearchTopic('Why is the sky blue?')).toBe('sky blue');
    expect(extractResearchTopic('What is photosynthesis?')).toBe('photosynthesis');
    expect(extractResearchTopic('How do vaccines work?')).toBe('vaccines');
  });

  it('normalizes comparison questions to a two-subject topic', () => {
    expect(extractResearchTopic('What is the difference between TCP and UDP?')).toBe('TCP vs UDP');
    expect(extractResearchTopic('compare photosynthesis and cellular respiration')).toBe(
      'Photosynthesis vs cellular respiration',
    );
    expect(extractResearchTopic('React versus Angular')).toBe('React vs Angular');
  });
});

describe('Live intelligence grounding and honesty', () => {
  it('grounds comparison questions with one source per subject', async () => {
    clearLiveIntelligenceCache();
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/TCP')) {
        return wikiPayload(
          'Transmission Control Protocol',
          'TCP provides reliable ordered delivery.',
        );
      }
      return wikiPayload('User Datagram Protocol', 'UDP is connectionless and sends datagrams.');
    });

    const result = await fetchLiveIntelligence('What is the difference between TCP and UDP?', {
      fetchImpl: mockFetch,
    });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(result.mode).toBe('live-public-api');
    expect(result.normalizedTopic).toBe('TCP vs UDP');
    expect(result.sources).toHaveLength(2);
    expect(result.sources.map((s) => s.provider)).toEqual(['wikipedia-rest', 'wikipedia-rest']);
    expect(result.synthesizedContext).toContain('reliable ordered delivery');
    expect(result.synthesizedContext).toContain('connectionless');
  });

  it('names the missing subject when only one side of a comparison is retrievable', async () => {
    clearLiveIntelligenceCache();
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/TCP')) {
        return wikiPayload(
          'Transmission Control Protocol',
          'TCP provides reliable ordered delivery.',
        );
      }
      return new Response('missing', { status: 404 });
    });

    const result = await fetchLiveIntelligence('TCP vs UDP', { fetchImpl: mockFetch });
    expect(result.mode).toBe('live-public-api');
    expect(result.sources).toHaveLength(1);
    expect(result.synthesizedContext).toContain('No verified summary was retrieved for "UDP"');
  });

  it('never fabricates a citation when nothing was retrieved', async () => {
    clearLiveIntelligenceCache();
    const failingFetch = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('offline'));

    const result = await fetchLiveIntelligence('quantum banana taxonomy', {
      fetchImpl: failingFetch,
      timeoutMs: 100,
    });

    expect(result.mode).toBe('offline-fallback');
    expect(result.sources[0]?.provider).toBe('technical-synthesis-fallback');
    // The placeholder link must be an honest "where to look next" search URL,
    // never a pretend encyclopedia article URL.
    expect(result.sources[0]?.url).toContain('w/index.php?search=');
    expect(result.sources[0]?.url).not.toMatch(/\/wiki\//);
    expect(result.sources[0]?.summary.toLowerCase()).toContain('unverified');
    expect(result.sources[0]?.summary.toLowerCase()).toContain('next step');
    expect(result.sources[0]?.confidence ?? 1).toBeLessThan(0.5);
    expect(result.synthesizedContext).not.toContain('Technical synthesis');
  });

  it('does not retry network failures, and retries once with the first clause of a compound topic on 404', async () => {
    clearLiveIntelligenceCache();
    const failingFetch = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('offline'));
    await fetchLiveIntelligence('Explain raft consensus and log replication', {
      fetchImpl: failingFetch,
      timeoutMs: 100,
    });
    expect(failingFetch).toHaveBeenCalledTimes(1);

    clearLiveIntelligenceCache();
    const retryFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('Raft_consensus_and_log_replication')) {
        return new Response('missing', { status: 404 });
      }
      return wikiPayload('Raft (algorithm)', 'Raft achieves consensus via an elected leader.');
    });

    const result = await fetchLiveIntelligence('Explain raft consensus and log replication', {
      fetchImpl: retryFetch,
      timeoutMs: 500,
    });
    expect(retryFetch).toHaveBeenCalledTimes(2);
    expect(result.mode).toBe('live-public-api');
    expect(result.sources[0]?.title).toBe('Raft (algorithm)');
    expect(result.synthesizedContext).toContain('elected leader');
  });

  it('serves reliable curated notes offline for common science and history topics', async () => {
    clearLiveIntelligenceCache();
    const science = await fetchLiveIntelligence('What is photosynthesis?', { offlineOnly: true });
    expect(science.mode).toBe('offline-fallback');
    expect(science.normalizedTopic).toBe('Photosynthesis');
    expect(science.sources[0]?.url).toBe('https://en.wikipedia.org/wiki/Photosynthesis');
    expect(science.synthesizedContext).toContain('Calvin cycle');

    const history = await fetchLiveIntelligence('Tell me about the industrial revolution', {
      offlineOnly: true,
    });
    expect(history.normalizedTopic).toBe('Industrial Revolution');
    expect(history.synthesizedContext).toContain('steam');
  });
});

describe('Knowledge index coverage and scoring precision', () => {
  it('ranks science, history, education, and everyday entries for general questions', () => {
    const science = queryKnowledgeIndex({ query: 'scientific method hypothesis experiment' });
    expect(science.entries[0]?.id).toBe('scientific-method-experimental-design');

    const history = queryKnowledgeIndex({ query: 'World War 2 allies and axis powers' });
    expect(history.entries[0]?.id).toBe('world-war-ii-overview');

    const education = queryKnowledgeIndex({ query: 'spaced repetition active recall study' });
    expect(education.entries[0]?.id).toBe('learning-science-study-strategies');

    const everyday = queryKnowledgeIndex({ query: 'budget emergency fund compound interest' });
    expect(everyday.entries[0]?.id).toBe('personal-finance-basics');
  });

  it('keeps the technical invariants the ReAct planner threshold relies on', () => {
    const postgres: QueryKnowledgeIndexOutput = queryKnowledgeIndex({
      query: 'PostgreSQL B-Tree GIN HNSW indexing and MVCC concurrency',
      limit: 3,
    });
    expect(postgres.entries[0]?.id).toBe('postgres-indexing-mvcc');
    expect(postgres.entries[0]!.relevanceScore).toBeGreaterThanOrEqual(50);

    // The planner only invokes query_knowledge_index when the top score >= 24,
    // and grounding for token-cost questions must surface the KV-cache entry.
    const tokens = queryKnowledgeIndex({
      query:
        'Calculate (1500 + 500) * 12 and estimate monthly token cost for 1500 prompt tokens and 500 completion tokens at 20000 requests/day, plus explain KV-cache latency principles.',
    });
    expect(tokens.entries[0]?.id).toBe('llm-latency-token-economics');
    expect(tokens.entries[0]!.relevanceScore).toBeGreaterThanOrEqual(24);
    expect(tokens.entries[0]!.keyPrinciples.join(' ')).toContain('KV-cache');

    // "What is the CAP theorem?" must stay above the planner hit threshold so
    // live-provider turns keep their verified tool observations.
    const cap = queryKnowledgeIndex({ query: 'What is the CAP theorem?' });
    expect(cap.entries[0]!.relevanceScore).toBeGreaterThanOrEqual(24);
  });

  it('does not match incidental word fragments (raft in draft, act in transaction)', () => {
    const act = queryKnowledgeIndex({ query: 'act' });
    expect(act.entries.map((entry) => entry.id)).not.toContain('distributed-consensus-idempotency');

    const art = queryKnowledgeIndex({ query: 'art' });
    expect(art.entries.map((entry) => entry.id)).not.toContain(
      'cap-theorem-consistency-availability',
    );
  });

  it('ranks programming syntax-error help strongly enough to avoid unrelated live research', () => {
    const syntax = queryKnowledgeIndex({ query: 'fix this TypeScript syntax error' });
    expect(syntax.entries[0]?.id).toBe('syntax-error-debugging');
    expect(syntax.entries[0]!.relevanceScore).toBeGreaterThanOrEqual(24);
  });

  it('keeps the public tool descriptors aligned with question coverage', () => {
    const tools = listServerTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      'calculate_and_verify',
      'analyze_code_structure',
      'query_knowledge_index',
      'fetch_live_intelligence',
    ]);
    const knowledge = tools.find((tool) => tool.name === 'query_knowledge_index');
    expect(knowledge?.description.toLowerCase()).toContain('science');
    const live = tools.find((tool) => tool.name === 'fetch_live_intelligence');
    expect(live?.description.toLowerCase()).toContain('comparison');
    expect(live?.description.toLowerCase()).toContain('never inventing citations');
  });
});

describe('Intent recognition through the ReAct loop', () => {
  it('routes factual history questions to live intelligence with a clean lookup topic', async () => {
    clearLiveIntelligenceCache();
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(wikiPayload('Marie Curie', 'Marie Curie was a physicist and chemist.'));

    const result = await runReActLoop(
      {
        messages: [{ role: 'user', content: 'Who was Marie Curie?' }],
        modelId: 'kavora',
        extendedThinking: false,
      },
      { fetchImpl: mockFetch },
    );

    expect(result.traces.map((trace) => trace.tool)).toContain('fetch_live_intelligence');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(String(mockFetch.mock.calls[0]![0])).toContain('Marie_Curie');
  });

  it('routes pure math to the deterministic calculator without any network lookup', async () => {
    const mockFetch = vi.fn<typeof fetch>();
    const result = await runReActLoop(
      {
        messages: [{ role: 'user', content: 'Calculate 12 * 12.' }],
        modelId: 'kavora',
        extendedThinking: false,
      },
      { fetchImpl: mockFetch },
    );

    expect(result.traces.map((trace) => trace.tool)).toEqual(['calculate_and_verify']);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('routes comparison questions to a two-subject live intelligence lookup', async () => {
    clearLiveIntelligenceCache();
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/TCP')) {
        return wikiPayload(
          'Transmission Control Protocol',
          'TCP provides reliable ordered delivery.',
        );
      }
      return wikiPayload('User Datagram Protocol', 'UDP is connectionless and sends datagrams.');
    });

    const result = await runReActLoop(
      {
        messages: [{ role: 'user', content: 'What is the difference between TCP and UDP?' }],
        modelId: 'kavora',
        extendedThinking: false,
      },
      { fetchImpl: mockFetch },
    );

    const liveTrace = result.traces.find((trace) => trace.tool === 'fetch_live_intelligence');
    expect(liveTrace?.ok).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('keeps unfamiliar topics unverified instead of fabricating grounding', async () => {
    clearLiveIntelligenceCache();
    const failingFetch = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('offline'));

    const result = await runReActLoop(
      {
        messages: [{ role: 'user', content: 'Tell me about quantum banana taxonomy in detail.' }],
        modelId: 'kavora',
        extendedThinking: false,
      },
      { fetchImpl: failingFetch },
    );

    const synthesized = result.synthesizedResponse ?? '';
    expect(synthesized.toLowerCase()).toContain('unverified');
    expect(synthesized).toContain('w/index.php?search=');
    expect(synthesized).not.toMatch(/en\.wikipedia\.org\/wiki\//);
  });
});
