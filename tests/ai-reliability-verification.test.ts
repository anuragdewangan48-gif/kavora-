import { describe, expect, it } from 'vitest';
import { deterministicCorrect, snapshotFromWebSearch, verifyAnswer } from '@/lib/ai/reliability';
import type { ReliabilityDecision } from '@/lib/ai/reliability';

const strictWeb: ReliabilityDecision = {
  tier: 'strict',
  reason: 'web_search_high_risk',
  verifyBeforePresent: true,
  reinforcePrompt: true,
  domain: 'current_events',
  signals: ['web_search'],
};


describe('reliability verification', () => {
  it('detects fabricated numeric citation markers', () => {
    const snapshot = snapshotFromWebSearch({
      query: 'latest solar cycle update',
      sources: [
        {
          title: 'NASA update',
          url: 'https://www.nasa.gov/solar-cycle',
          domain: 'nasa.gov',
          snippet: 'Solar Cycle 25 peaked in 2024.',
        },
      ],
    });
    const report = verifyAnswer({
      answer: 'Solar Cycle 25 peaked in 2024 [1].',
      snapshot,
      decision: strictWeb,
    });
    expect(report.issues.some((i) => i.code === 'fabricated_citation_marker')).toBe(true);
  });

  it('detects fabricated markdown links not present in evidence', () => {
    const snapshot = snapshotFromWebSearch({
      query: 'latest solar cycle update',
      sources: [
        {
          title: 'NASA update',
          url: 'https://www.nasa.gov/solar-cycle',
          domain: 'nasa.gov',
          snippet: 'Solar Cycle 25 peaked in 2024.',
        },
      ],
    });
    const report = verifyAnswer({
      answer: 'According to [NASA](https://example.com/fake), Solar Cycle 25 peaked in 2024.',
      snapshot,
      decision: strictWeb,
    });
    expect(report.issues.some((i) => i.code === 'fabricated_url')).toBe(true);
  });

  it('accepts evidence-backed markdown links', () => {
    const snapshot = snapshotFromWebSearch({
      query: 'latest solar cycle update',
      sources: [
        {
          title: 'NASA update',
          url: 'https://www.nasa.gov/solar-cycle',
          domain: 'nasa.gov',
          snippet: 'Solar Cycle 25 peaked in 2024.',
        },
      ],
    });
    const report = verifyAnswer({
      answer: 'According to [NASA](https://www.nasa.gov/solar-cycle), Solar Cycle 25 peaked in 2024.',
      snapshot,
      decision: strictWeb,
    });
    expect(report.issues.some((i) => i.code === 'fabricated_url')).toBe(false);
  });

  it('flags unsupported specific numeric claims when evidence is missing', () => {
    const snapshot = snapshotFromWebSearch({ query: 'inflation rate today', sources: [] });
    const report = verifyAnswer({
      answer: 'The current inflation rate is 3.2% today.',
      snapshot,
      decision: { ...strictWeb, domain: 'current_events' },
    });
    expect(
      report.issues.some((i) => i.code === 'unsupported_claim' || i.code === 'missing_evidence'),
    ).toBe(true);
  });

  it('flags overconfident language when there is no live evidence', () => {
    const snapshot = snapshotFromWebSearch({ query: 'is this drug safe', sources: [] });
    const report = verifyAnswer({
      answer: 'This drug is definitely safe for everyone.',
      snapshot,
      decision: { ...strictWeb, domain: 'medical' },
    });
    expect(report.issues.some((i) => i.code === 'overconfident_without_evidence')).toBe(true);
  });

  it('does not flag a clean grounded answer', () => {
    const snapshot = snapshotFromWebSearch({
      query: 'solar cycle 25 peak',
      sources: [
        {
          title: 'NASA Solar Cycle 25',
          url: 'https://www.nasa.gov/solar-cycle-25',
          domain: 'nasa.gov',
          snippet: 'Solar Cycle 25 reached its maximum in October 2024.',
        },
      ],
    });
    const report = verifyAnswer({
      answer:
        'According to [NASA](https://www.nasa.gov/solar-cycle-25), Solar Cycle 25 reached its maximum in October 2024.',
      snapshot,
      decision: strictWeb,
    });
    expect(report.issues.some((i) => i.code === 'fabricated_url')).toBe(false);
    expect(report.issues.some((i) => i.code === 'fabricated_citation_marker')).toBe(false);
    expect(report.issues.some((i) => i.code === 'unsupported_claim')).toBe(false);
  });

  it('detects unread-page claims when no page text was read', () => {
    const snapshot = snapshotFromWebSearch({
      query: 'what does the page say',
      sources: [
        {
          title: 'Example',
          url: 'https://example.com/page',
          domain: 'example.com',
          snippet: 'A snippet only.',
        },
      ],
    });
    const report = verifyAnswer({
      answer: 'I read the page and it says the price is $10.',
      snapshot,
      decision: strictWeb,
    });
    expect(report.issues.some((i) => i.code === 'unread_page_claim')).toBe(true);
  });
});

describe('deterministic correction', () => {
  it('removes fabricated citation markers and unverified links', () => {
    const snapshot = snapshotFromWebSearch({
      query: 'latest solar cycle update',
      sources: [
        {
          title: 'NASA update',
          url: 'https://www.nasa.gov/solar-cycle',
          domain: 'nasa.gov',
          snippet: 'Solar Cycle 25 peaked in 2024.',
        },
      ],
    });
    const answer =
      'Solar Cycle 25 peaked in 2024 [1]. See [bad](https://example.com/fake) and [NASA](https://www.nasa.gov/solar-cycle).';
    const report = verifyAnswer({ answer, snapshot, decision: strictWeb });
    const corrected = deterministicCorrect({ answer, report, decision: strictWeb, snapshot });

    expect(corrected.text).not.toContain('[1]');
    expect(corrected.text).not.toContain('https://example.com/fake');
    expect(corrected.text).toContain('https://www.nasa.gov/solar-cycle');
    expect(corrected.applied.length).toBeGreaterThan(0);
  });

  it('adds an uncertainty note when evidence is missing for a strict current claim', () => {
    const snapshot = snapshotFromWebSearch({ query: 'latest inflation rate', sources: [] });
    const answer = 'The current inflation rate is 3.2% today.';
    const report = verifyAnswer({ answer, snapshot, decision: strictWeb });
    const corrected = deterministicCorrect({ answer, report, decision: strictWeb, snapshot });
    expect(corrected.text.toLowerCase()).toMatch(/could not verify|may have changed|not able to verify/);
  });
});
