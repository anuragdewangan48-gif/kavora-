import { describe, expect, it } from 'vitest';
import { KAVORA_ACCURACY_CONTRACT } from '@/config/accuracy-contract';
import { KAVORA_SYSTEM_PROMPT } from '@/config/persona';
import { detectAnswerDepth } from '@/lib/ai/longform-intent';

describe('Kavora deep-answer accuracy protocol', () => {
  it('enforces global intent/tool verification, explicit uncertainty, and anti-hallucination in KAVORA_SYSTEM_PROMPT', () => {
    expect(KAVORA_SYSTEM_PROMPT).toContain("Check the user's intent and available tools.");
    expect(KAVORA_SYSTEM_PROMPT).toContain('State uncertainty');
    expect(KAVORA_SYSTEM_PROMPT).toContain('Do not invent facts, figures, citations, or tool results.');
  });

  it('requires evidence discipline and calibrated uncertainty', () => {
    expect(KAVORA_ACCURACY_CONTRACT).toContain('evidence hierarchy');
    expect(KAVORA_ACCURACY_CONTRACT).toContain('Never create a citation');
    expect(KAVORA_ACCURACY_CONTRACT).toContain('sources conflict');
    expect(KAVORA_ACCURACY_CONTRACT).toContain('volatile facts');
  });

  it('requires domain-specific verification', () => {
    expect(KAVORA_ACCURACY_CONTRACT).toContain('verify units and signs');
    expect(KAVORA_ACCURACY_CONTRACT).toContain('correlation, mechanism, and direct evidence');
    expect(KAVORA_ACCURACY_CONTRACT).toContain('security boundaries');
    expect(KAVORA_ACCURACY_CONTRACT).toContain('Do not claim tests passed');
  });

  it('routes substantial analytical prompts to deep answers', () => {
    expect(
      detectAnswerDepth(
        'Analyze why this distributed queue loses messages during failover and assess the reliability trade-offs of three possible fixes.',
      ),
    ).toBe('deep');
    expect(
      detectAnswerDepth(
        'How does retrieval-augmented generation reduce hallucinations, and where can the architecture still fail in production?',
      ),
    ).toBe('deep');
  });

  it('keeps simple and ordinary code requests concise', () => {
    expect(detectAnswerDepth('What is the capital of France?')).toBe('everyday');
    expect(detectAnswerDepth('write a function to reverse a string')).toBe('everyday');
  });
});
