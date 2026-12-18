import { describe, expect, it } from 'vitest';
import { extractVisibleAnswer } from '@/lib/ai/thought-stream';

describe('visible answer detection', () => {
  it.each(['<thought>checking</thought>', '<think>private</think>', '<thought>unfinished', '{"thought":"checking","answer":""}', '   '])('rejects thought-only content %j', text => {
    expect(extractVisibleAnswer(text).trim()).toBe('');
  });
  it.each(['The answer.', '<thought>checking</thought>The answer.', '<think>private</think>The answer.', '{"thought":"checking","answer":"The answer."}'])('keeps actual answer text %j', text => {
    expect(extractVisibleAnswer(text)).toBe('The answer.');
  });
});