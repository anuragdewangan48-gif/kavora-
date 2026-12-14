// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { ProviderSearchResult } from '@/server/search/tavily';
import {
  buildImprovementCandidates,
  evaluateCompletedAnswer,
  redactPiiAndSecrets,
  sanitizeClaimForSearch,
} from '@/lib/ai/kcie/evaluator';

const EVALUATION_ID = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-14T12:00:00.000Z');

describe('KCIE evaluator', () => {
  it('skips external fact-checking for greetings, creative writing, and subjective turns', async () => {
    const searchRunner = vi.fn();

    const greeting = await evaluateCompletedAnswer(
      {
        evaluationId: EVALUATION_ID,
        question: 'Hello there, how are you doing today?',
        answer: 'Hello! I am doing well and ready to help you today.',
        now: NOW,
      },
      {
        env: { TAVILY_SEARCH_API_KEY: 'tvly-test-key' },
        searchRunner,
      },
    );
    expect(greeting.verdict).toBe('not_applicable');
    expect(greeting.searchesPerformed).toBe(0);
    expect(searchRunner).not.toHaveBeenCalled();

    const creative = await evaluateCompletedAnswer(
      {
        evaluationId: EVALUATION_ID,
        question: 'Write a poem about autumn rain over quiet cobblestone streets.',
        answer:
          'Amber leaves drift softly across the wet cobblestones while silver lanterns shimmer through the evening mist.',
        now: NOW,
      },
      {
        env: { TAVILY_SEARCH_API_KEY: 'tvly-test-key' },
        searchRunner,
      },
    );
    expect(creative.verdict).toBe('not_applicable');
    expect(creative.searchesPerformed).toBe(0);
    expect(searchRunner).not.toHaveBeenCalled();
  });

  it('redacts emails, phone numbers, card numbers, IPs, and secrets before external search', async () => {
    const capturedQueries: string[] = [];
    const searchRunner = vi.fn(async (query: string): Promise<ProviderSearchResult> => {
      capturedQueries.push(query);
      return {
        ok: true,
        hits: [
          {
            rank: 1,
            title: 'PostgreSQL 17 Release Notes',
            url: 'https://www.postgresql.org/docs/17/release-17.html',
            snippet:
              'PostgreSQL 17 introduces incremental backup support and JSON_TABLE SQL standard support.',
            pageDate: '2026-09-01T00:00:00.000Z',
          },
        ],
        images: [],
      };
    });

    const sanitized = redactPiiAndSecrets(
      'Contact alice@example.com or +1 (415) 555-2671 from 192.168.1.44 with Bearer sk-secret1234567890abcdef',
    );
    expect(sanitized).not.toContain('alice@example.com');
    expect(sanitized).not.toContain('555-2671');
    expect(sanitized).not.toContain('192.168.1.44');
    expect(sanitized).not.toContain('sk-secret1234567890abcdef');

    const queryText = sanitizeClaimForSearch(
      'PostgreSQL 17 added native incremental backups reported by alice@example.com at 10.0.0.12.',
    );
    expect(queryText).not.toContain('alice@example.com');
    expect(queryText).not.toContain('10.0.0.12');
    expect(queryText).not.toContain('REDACTED');

    await evaluateCompletedAnswer(
      {
        evaluationId: EVALUATION_ID,
        question:
          'My email is founder@private.org and phone is 415-555-0199. What did PostgreSQL 17 add for backups?',
        answer:
          'PostgreSQL 17 introduced native incremental backup support using the walsummarizer process for founder@private.org.',
        now: NOW,
      },
      {
        env: { TAVILY_SEARCH_API_KEY: 'tvly-test-key' },
        searchRunner,
      },
    );

    expect(capturedQueries.length).toBeGreaterThan(0);
    for (const q of capturedQueries) {
      expect(q).not.toContain('founder@private.org');
      expect(q).not.toContain('415-555-0199');
    }
  });

  it('classifies corroborated claims as supported with bounded public evidence refs', async () => {
    const searchRunner = vi.fn(async (): Promise<ProviderSearchResult> => ({
      ok: true,
      hits: [
        {
          rank: 1,
          title: 'HTTP/3 RFC 9114 Specification',
          url: 'https://datatracker.ietf.org/doc/html/rfc9114',
          snippet:
            'RFC 9114 defines HTTP/3 over the QUIC transport protocol published by the IETF.',
          pageDate: '2026-06-01T00:00:00.000Z',
        },
      ],
      images: [],
    }));

    const result = await evaluateCompletedAnswer(
      {
        evaluationId: EVALUATION_ID,
        question: 'Which RFC defines HTTP/3 and what transport protocol does it use?',
        answer: 'RFC 9114 defines HTTP/3 over the QUIC transport protocol.',
        now: NOW,
      },
      {
        env: { TAVILY_SEARCH_API_KEY: 'tvly-test-key' },
        searchRunner,
      },
    );

    expect(result.verdict).toBe('supported');
    expect(result.groundingScore).toBeGreaterThan(0.6);
    expect(result.evidenceRefs).toHaveLength(1);
    expect(result.evidenceRefs[0]?.domain).toBe('datatracker.ietf.org');
    expect(result.candidates).toHaveLength(0);
  });

  it('distinguishes potentially_unsupported from contradicted when evidence does not conflict', async () => {
    const searchRunner = vi.fn(async (): Promise<ProviderSearchResult> => ({
      ok: true,
      hits: [
        {
          rank: 1,
          title: 'General WebAssembly Overview',
          url: 'https://developer.mozilla.org/en-US/docs/WebAssembly',
          snippet:
            'WebAssembly is a binary instruction format for a stack-based virtual machine in modern browsers.',
          pageDate: '2026-10-01T00:00:00.000Z',
        },
      ],
      images: [],
    }));

    const result = await evaluateCompletedAnswer(
      {
        evaluationId: EVALUATION_ID,
        question: 'Explain WebAssembly adoption in aerospace telemetry.',
        answer:
          'Orbital satellite telemetry controllers adopted WebAssembly across seventy commercial constellations.',
        now: NOW,
      },
      {
        env: { TAVILY_SEARCH_API_KEY: 'tvly-test-key' },
        searchRunner,
      },
    );

    // Must NOT mark contradicted without actual conflicting evidence.
    expect(result.verdict).toBe('potentially_unsupported');
    expect(result.verdict).not.toBe('contradicted');
    expect(result.issueCodes).toContain('unsupported_claim');
    expect(result.issueCodes).not.toContain('contradicted_claim');
  });

  it('marks contradicted only when retrieved sources directly conflict with the claim', async () => {
    const searchRunner = vi.fn(async (): Promise<ProviderSearchResult> => ({
      ok: true,
      hits: [
        {
          rank: 1,
          title: 'SQLite Threading and Serverless Architecture',
          url: 'https://www.sqlite.org/serverless.html',
          snippet:
            'SQLite does not require a separate server daemon process and reads database files directly on disk.',
          pageDate: '2026-08-15T00:00:00.000Z',
        },
      ],
      images: [],
    }));

    const result = await evaluateCompletedAnswer(
      {
        evaluationId: EVALUATION_ID,
        question: 'Does SQLite require a separate server daemon process?',
        answer:
          'SQLite requires a separate server daemon process to read database files on disk.',
        now: NOW,
      },
      {
        env: { TAVILY_SEARCH_API_KEY: 'tvly-test-key' },
        searchRunner,
      },
    );

    expect(result.verdict).toBe('contradicted');
    expect(result.issueCodes).toContain('contradicted_claim');
    expect(result.candidates.some((c) => c.category === 'knowledge')).toBe(true);
  });

  it('enforces bounded caps on claims (<=12), searches (<=2), and sources (<=8)', async () => {
    const searchRunner = vi.fn(async (query: string): Promise<ProviderSearchResult> => ({
      ok: true,
      hits: Array.from({ length: 6 }, (_, idx) => ({
        rank: idx + 1,
        title: `Reference ${idx + 1} for ${query.slice(0, 20)}`,
        url: `https://docs-${idx + 1}.example.org/spec/${encodeURIComponent(query.slice(0, 10))}`,
        snippet: `Technical specification ${idx + 1} covering protocol framing and transport guarantees.`,
        pageDate: '2026-11-01T00:00:00.000Z',
      })),
      images: [],
    }));

    const distinctDomains = [
      'http3-quic',
      'tls13-handshake',
      'bgp-route-flap',
      'raft-consensus',
      'sqlite-wal',
      'postgres-mvcc',
    ];
    const manyClaimsAnswer = Array.from(
      { length: 18 },
      (_, i) =>
        `Subsystem ${distinctDomains[i % distinctDomains.length]} enforces deterministic ${distinctDomains[(i + 1) % distinctDomains.length]} verification with ${100 + i} millisecond deadlines.`,
    ).join(' ');

    const result = await evaluateCompletedAnswer(
      {
        evaluationId: EVALUATION_ID,
        question: 'List the packet sequence validation guarantees across the protocol subsystems.',
        answer: manyClaimsAnswer,
        now: NOW,
      },
      {
        env: { TAVILY_SEARCH_API_KEY: 'tvly-test-key' },
        searchRunner,
      },
    );

    expect(result.claimsChecked).toBeLessThanOrEqual(12);
    expect(result.searchesPerformed).toBeLessThanOrEqual(2);
    expect(searchRunner).toHaveBeenCalledTimes(2);
    expect(result.evidenceRefs.length).toBeLessThanOrEqual(8);
  });

  it('returns insufficient_evidence cleanly when external search is unavailable', async () => {
    const searchRunner = vi.fn(async (): Promise<ProviderSearchResult> => ({
      ok: false,
      code: 'provider_error',
    }));

    const result = await evaluateCompletedAnswer(
      {
        evaluationId: EVALUATION_ID,
        question: 'What was the exact peak solar wind speed recorded yesterday?',
        answer: 'Solar wind speed reached 645 kilometers per second yesterday.',
        now: NOW,
      },
      {
        env: { TAVILY_SEARCH_API_KEY: 'tvly-test-key' },
        searchRunner,
      },
    );

    expect(result.verdict).toBe('insufficient_evidence');
    expect(result.issueCodes).toContain('search_unavailable');
    expect(result.candidates).toHaveLength(0);
  });

  it('keeps optional secondary judge disabled by default and never lets judge overrule contradiction', async () => {
    const streamImpl = vi.fn(async function* () {
      yield JSON.stringify({
        verdict: 'supported',
        confidence: 0.99,
        issueCodes: [],
      });
    });

    const searchRunner = vi.fn(async (): Promise<ProviderSearchResult> => ({
      ok: true,
      hits: [
        {
          rank: 1,
          title: 'SQLite Serverless Documentation',
          url: 'https://www.sqlite.org/serverless.html',
          snippet:
            'SQLite does not require a separate server daemon process and reads database files directly on disk.',
          pageDate: null,
        },
      ],
      images: [],
    }));

    const disabledJudgeResult = await evaluateCompletedAnswer(
      {
        evaluationId: EVALUATION_ID,
        question: 'Does SQLite require a separate server daemon process?',
        answer:
          'SQLite requires a separate server daemon process to read database files on disk.',
        now: NOW,
      },
      {
        env: {
          TAVILY_SEARCH_API_KEY: 'tvly-test-key',
          OPENAI_API_KEY: 'sk-server-owned-key',
          KAVORA_KCIE_JUDGE_ENABLED: 'off',
        },
        searchRunner,
        streamImpl,
      },
    );

    expect(streamImpl).not.toHaveBeenCalled();
    expect(disabledJudgeResult.verdict).toBe('contradicted');

    const enabledJudgeResult = await evaluateCompletedAnswer(
      {
        evaluationId: EVALUATION_ID,
        question: 'Does SQLite require a separate server daemon process?',
        answer:
          'SQLite requires a separate server daemon process to read database files on disk.',
        now: NOW,
      },
      {
        env: {
          TAVILY_SEARCH_API_KEY: 'tvly-test-key',
          OPENAI_API_KEY: 'sk-server-owned-key',
          KAVORA_KCIE_JUDGE_ENABLED: 'on',
        },
        searchRunner,
        streamImpl,
      },
    );

    expect(streamImpl).toHaveBeenCalledTimes(1);
    // Secondary judge said "supported", but deterministic contradiction MUST NOT be overruled.
    expect(enabledJudgeResult.verdict).toBe('contradicted');
  });

  it('deduplicates improvement candidates by fingerprint and separates categories', () => {
    const candidates = buildImprovementCandidates({
      intentCategory: 'factual',
      verdict: 'contradicted',
      issueCodes: [
        'contradicted_claim',
        'contradicted_claim',
        'stale_risk_unqualified',
        'missing_evidence',
        'stale_evidence',
      ],
      evidenceRefs: [
        {
          url: 'https://www.ietf.org/rfc/rfc9114.txt',
          domain: 'ietf.org',
          title: 'RFC 9114',
          authority: 'standards-body',
          relevance: 0.92,
          freshness: 0.9,
        },
      ],
      rankedEvidence: [],
    });

    const categories = candidates.map((c) => c.category);
    expect(categories).toContain('knowledge');
    expect(categories).toContain('prompt');
    expect(categories).toContain('routing');
    expect(categories).toContain('retrieval');
    expect(new Set(candidates.map((c) => c.fingerprint)).size).toBe(candidates.length);
  });
});
