import { describe, expect, it } from 'vitest';
import {
  createExportedSession,
  exportSessionToMarkdown,
  getExportFilename,
  SESSION_EXPORT_VERSION,
  type ExportedSession,
} from '@/lib/session-export';
import {
  estimateCodeTokens,
  estimateCost,
  estimateMarkdownTokens,
  estimateMessageTokens,
  estimateMessagesTokens,
  estimateSessionCost,
  estimateTokens,
  formatCompactTokens,
  formatCost,
  formatTelemetryLabel,
  getContextUsage,
  getModelPricing,
  MAX_CONTEXT_TOKENS,
  MODEL_PRICING,
} from '@/lib/token-estimator';
import type { Message } from '@/types/workspace';

const sampleMessages: Message[] = [
  { id: 'm1', role: 'user', content: 'Help me plan a launch.' },
  {
    id: 'm2',
    role: 'assistant',
    content: 'Here is a focused plan.',
    thoughts: ['Identify the constraint.', 'Sequence the milestones.'],
    status: 'complete',
  },
  { id: 'm3', role: 'user', content: 'What should we measure?' },
  { id: 'm4', role: 'assistant', content: 'Measure the return visit.', status: 'complete' },
];

const sampleThread = {
  id: 'thread-1',
  title: 'Product launch roadmap',
  modelId: 'pro',
  updatedAt: '2026-11-28T06:00:00.000Z',
  group: 'Pinned',
};

const sampleSession: ExportedSession = createExportedSession({
  thread: sampleThread,
  messages: sampleMessages,
  exportedAt: '2026-11-28T07:00:00.000Z',
});

describe('token estimator', () => {
  it('estimates zero tokens for empty or whitespace-only text', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('   \n\t  ')).toBe(0);
    expect(estimateCodeTokens('')).toBe(0);
    expect(estimateCodeTokens('   ')).toBe(0);
    expect(estimateMarkdownTokens('')).toBe(0);
    expect(estimateMarkdownTokens('   ')).toBe(0);
  });

  it('estimates at least one token for any non-empty text', () => {
    expect(estimateTokens('a')).toBe(1);
    expect(estimateTokens('hi')).toBe(1);
    expect(estimateCodeTokens('x')).toBe(1);
  });

  it('scales linearly with character count at ~4 chars per token', () => {
    expect(estimateTokens('a'.repeat(4))).toBe(1);
    expect(estimateTokens('a'.repeat(5))).toBe(2);
    expect(estimateTokens('a'.repeat(100))).toBe(25);
    expect(estimateTokens('a'.repeat(1000))).toBe(250);
  });

  it('handles unicode and emoji without throwing', () => {
    expect(estimateTokens('héllo wörld')).toBeGreaterThan(0);
    expect(estimateTokens('\u{1F680} launch')).toBeGreaterThan(0);
    expect(estimateTokens('日本語のテキスト')).toBeGreaterThan(0);
  });

  it('estimates code more densely than prose', () => {
    const code = 'const x = a + b; // compute';
    expect(estimateCodeTokens(code)).toBeGreaterThan(estimateTokens(code));
    expect(estimateCodeTokens('a'.repeat(70))).toBe(20);
  });

  it('parses fenced code blocks in Markdown with the code rate', () => {
    const markdown = ['Hello world', '', '```ts', 'const a = 1;', '```', '', 'Done.'].join('\n');
    const total = estimateMarkdownTokens(markdown);
    expect(total).toBe(
      estimateTokens('Hello world\n\n') +
        estimateCodeTokens('const a = 1;\n') +
        estimateTokens('\n\nDone.'),
    );
  });

  it('treats an unclosed fence as code to the end of the document', () => {
    const markdown = 'Intro\n\n```python\nprint("hi")';
    expect(estimateMarkdownTokens(markdown)).toBe(
      estimateTokens('Intro\n\n') + estimateCodeTokens('print("hi")'),
    );
  });

  it('adds per-message overhead and includes thoughts', () => {
    const plain = estimateMessageTokens({ role: 'user', content: 'hello' });
    expect(plain).toBe(4 + estimateTokens('hello'));
    const withThoughts = estimateMessageTokens({
      role: 'assistant',
      content: 'hello',
      thoughts: ['thinking step'],
    });
    expect(withThoughts).toBe(plain + estimateTokens('thinking step'));
  });

  it('sums multi-turn message arrays and handles empty arrays', () => {
    expect(estimateMessagesTokens([])).toBe(0);
    const messages = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi there' },
    ];
    expect(estimateMessagesTokens(messages)).toBe(
      estimateMessageTokens(messages[0]) + estimateMessageTokens(messages[1]),
    );
  });

  it('computes context utilization against the 128k window', () => {
    expect(MAX_CONTEXT_TOKENS).toBe(128_000);
    const half = getContextUsage(64_000);
    expect(half.usedPercentage).toBeCloseTo(50, 5);
    expect(half.remainingTokens).toBe(64_000);
    expect(half.remainingPercentage).toBeCloseTo(50, 5);
    expect(half.isNearLimit).toBe(false);
    expect(half.isOverLimit).toBe(false);
    const full = getContextUsage(128_000);
    expect(full.usedPercentage).toBeCloseTo(100, 5);
    expect(full.remainingTokens).toBe(0);
    expect(full.isOverLimit).toBe(false);
    const over = getContextUsage(200_000);
    expect(over.usedPercentage).toBeGreaterThan(100);
    expect(over.isOverLimit).toBe(true);
    expect(over.remainingTokens).toBe(0);
  });

  it('flags near-limit usage at 90% and supports custom windows', () => {
    expect(getContextUsage(115_200).isNearLimit).toBe(true);
    expect(getContextUsage(100_000).isNearLimit).toBe(false);
    const custom = getContextUsage(500, 1000);
    expect(custom.usedPercentage).toBeCloseTo(50, 5);
    expect(custom.maxTokens).toBe(1000);
  });

  it('sanitizes invalid token counts', () => {
    expect(getContextUsage(0).usedPercentage).toBe(0);
    expect(getContextUsage(-50).tokens).toBe(0);
    expect(getContextUsage(Number.NaN).tokens).toBe(0);
    expect(getContextUsage(10, 0).maxTokens).toBe(MAX_CONTEXT_TOKENS);
  });

  it('formats compact token counts', () => {
    expect(formatCompactTokens(0)).toBe('0');
    expect(formatCompactTokens(950)).toBe('950');
    expect(formatCompactTokens(999)).toBe('999');
    expect(formatCompactTokens(1000)).toBe('1k');
    expect(formatCompactTokens(1400)).toBe('1.4k');
    expect(formatCompactTokens(1500)).toBe('1.5k');
    expect(formatCompactTokens(128_000)).toBe('128k');
    expect(formatCompactTokens(1_200_000)).toBe('1.2M');
    expect(formatCompactTokens(-10)).toBe('0');
  });

  it('formats telemetry labels like "1.4k / 128k ctx · 1.1%"', () => {
    expect(formatTelemetryLabel(1400)).toBe('1.4k / 128k ctx · 1.1%');
    expect(formatTelemetryLabel(0)).toBe('0 / 128k ctx · 0.0%');
    expect(formatTelemetryLabel(64_000)).toBe('64k / 128k ctx · 50.0%');
    expect(formatTelemetryLabel(128_000)).toBe('128k / 128k ctx · 100.0%');
    expect(formatTelemetryLabel(500, 1000)).toBe('500 / 1k ctx · 50.0%');
  });

  it('estimates cost from per-million pricing', () => {
    const pricing = { inputPerMillionUsd: 5, outputPerMillionUsd: 15 };
    expect(estimateCost(0, 0, pricing)).toBe(0);
    expect(estimateCost(1_000_000, 0, pricing)).toBeCloseTo(5, 10);
    expect(estimateCost(0, 1_000_000, pricing)).toBeCloseTo(15, 10);
    expect(estimateCost(500_000, 500_000, pricing)).toBeCloseTo(10, 10);
    expect(estimateCost(-100, -100, pricing)).toBe(0);
  });

  it('exposes a pricing table and session cost helper', () => {
    expect(MODEL_PRICING.kavora.inputPerMillionUsd).toBeGreaterThan(0);
    expect(getModelPricing('pro')).toEqual(MODEL_PRICING.pro);
    expect(getModelPricing('unknown-model')).toEqual(MODEL_PRICING.kavora);
    const messages = [{ role: 'user', content: 'hello' }];
    const sessionCost = estimateSessionCost(messages, MODEL_PRICING.kavora, 1000);
    expect(sessionCost.inputTokens).toBe(estimateMessagesTokens(messages));
    expect(sessionCost.outputTokens).toBe(1000);
    expect(sessionCost.totalUsd).toBeCloseTo(
      estimateCost(sessionCost.inputTokens, 1000, MODEL_PRICING.kavora),
      10,
    );
  });

  it('formats costs for display', () => {
    expect(formatCost(0)).toBe('$0.00');
    expect(formatCost(0.0035)).toBe('$0.0035');
    expect(formatCost(1.25)).toBe('$1.25');
    expect(formatCost(Number.NaN)).toBe('$0.00');
  });
});

describe('session export', () => {
  it('creates a versioned session with metadata counts', () => {
    expect(sampleSession.version).toBe(SESSION_EXPORT_VERSION);
    expect(sampleSession.thread.title).toBe('Product launch roadmap');
    expect(sampleSession.metadata).toEqual({
      messageCount: 4,
      userCount: 2,
      assistantCount: 2,
    });
    expect(sampleSession.messages[1].thoughts).toEqual([
      'Identify the constraint.',
      'Sequence the milestones.',
    ]);
  });

  it('exports publication-ready Markdown with header and reasoning details', () => {
    const markdown = exportSessionToMarkdown(sampleSession);
    expect(markdown).toContain('# Product launch roadmap');
    expect(markdown).toContain('Exported from Kavora');
    expect(markdown).toContain('Model: pro');
    expect(markdown).toContain('4 messages');
    expect(markdown).toContain('## User');
    expect(markdown).toContain('## Assistant');
    expect(markdown).toContain('<details>');
    expect(markdown).toContain('<summary>Reasoning trace (2 steps)</summary>');
    expect(markdown).toContain('- Identify the constraint.');
    expect(markdown).toContain('Measure the return visit.');
    expect(markdown.endsWith('\n')).toBe(true);
  });

  it('omits reasoning traces and metadata when requested', () => {
    const markdown = exportSessionToMarkdown(sampleSession, {
      includeMetadata: false,
      includeThoughts: false,
    });
    expect(markdown).not.toContain('Exported from Kavora');
    expect(markdown).not.toContain('<details>');
    expect(markdown).toContain('## Assistant');
    expect(markdown).toContain('Here is a focused plan.');
  });

  it('handles empty conversations in Markdown', () => {
    const markdown = exportSessionToMarkdown({
      thread: { id: 't', title: 'Empty', modelId: 'kavora', updatedAt: '2026-11-28T06:00:00.000Z' },
      messages: [],
    });
    expect(markdown).toContain('# Empty');
    expect(markdown).toContain('_No messages._');
  });

  it('accepts raw Kavora input for Markdown export', () => {
    const markdown = exportSessionToMarkdown({ thread: sampleThread, messages: sampleMessages });
    expect(markdown).toContain('## User');
  });

  it('builds filesystem-safe export filenames', () => {
    expect(getExportFilename('Hello World!', 'md')).toBe('hello-world.md');
    expect(getExportFilename('', 'md')).toBe('kavora-session.md');
  });
});
