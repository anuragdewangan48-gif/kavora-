/**
 * Fast routing for simple tool commands.
 *
 * A short imperative command that names a connected provider or a repo
 * ("Check my repo GitHub", "List my open GitHub issues", "Search web for …")
 * needs the fastest model, not a heavy reasoning model: the plugin tool does
 * the fetching, the model only formats the result. These tests pin that
 * contract — classification, the fast plan, and the provider chain it maps
 * onto (Groq `llama-3.1-8b-instant` / Gemini Flash class models).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveProviderChain } from '@/lib/ai/engine';
import { classifySpeed, planSpeed, type SpeedPlan } from '@/lib/ai/speed-router';
import type { ChatMessage } from '@/lib/ai/types';

function user(content: string): ChatMessage[] {
  return [{ role: 'user', content }];
}

function plan(
  content: string,
  overrides: Partial<Parameters<typeof planSpeed>[0]> = {},
): SpeedPlan {
  return planSpeed({
    messages: user(content),
    extendedThinking: false,
    modelId: 'kavora',
    ...overrides,
  });
}

describe('tool-command classification', () => {
  it.each([
    'Check my repo GitHub',
    'List my open GitHub issues',
    'Show my Linear issues',
    'Check my Supabase tables',
    'What are my GitHub repos?',
    'Fetch my Vercel deployments',
    'Search web for the latest Node.js version',
    'Look up my Figma files',
  ])('%j is a tool command', (text) => {
    const result = classifySpeed(user(text));
    expect(result.isToolCommand).toBe(true);
    expect(result.signals).toContain('tool-command');
  });

  it.each([
    'What is GitHub?',
    'Explain GitHub Actions workflows in detail',
    'How does GitHub Pages work?',
    'Write a haiku about rain',
    "What's the capital of France?",
  ])('%j is not a tool command', (text) => {
    expect(classifySpeed(user(text)).isToolCommand).toBe(false);
  });

  it('does not treat a long analytical prompt that merely mentions GitHub as a tool command', () => {
    const text =
      'Explain the implications of the CAP theorem for a multi-region payment system and recommend a consistency model for my GitHub-hosted service';
    const result = classifySpeed(user(text));
    expect(result.isToolCommand).toBe(false);
    expect(plan(text).tier).toBe('deep');
  });

  it('does not treat a pasted code block as a tool command', () => {
    const text = 'Check my repo GitHub\n```ts\nexport const a = 1;\n```';
    expect(classifySpeed(user(text)).isToolCommand).toBe(false);
  });
});

describe('tool-command fast routing', () => {
  it('routes "Check my repo GitHub" to the fast lane with a slim prompt and no thinking', () => {
    expect(plan('Check my repo GitHub')).toEqual({
      tier: 'fast',
      firstTokenMs: 9_000,
      firstTokenTargetMs: 1_500,
      totalTargetMs: 12_000,
      maxOutputTokens: 1_536,
      thinkingLevel: 'minimal',
      allowNetworkTools: false,
      fastRoute: true,
    });
  });

  it('routes every short provider command to the fast lane', () => {
    for (const text of [
      'List my open GitHub issues',
      'Show my Linear issues',
      'Check my Supabase tables',
      'What are my GitHub repos?',
    ]) {
      expect(plan(text)).toMatchObject({ tier: 'fast', fastRoute: true });
    }
  });

  it('keeps a "search web" command on the fast lane but still allows a current-facts lookup', () => {
    expect(plan('Search web for the latest Node.js version')).toMatchObject({
      tier: 'fast',
      fastRoute: true,
      allowNetworkTools: true,
    });
  });

  it('fast-routes a short tool command even on the Pro profile', () => {
    // A four-word command must not spin up the heavy model just because the
    // picker says Pro; the tool does the work, the model only formats it.
    expect(plan('Check my repo GitHub', { modelId: 'kavora-pro' })).toMatchObject({
      tier: 'fast',
      fastRoute: true,
    });
  });

  it('honours an explicit extended-thinking request over the fast route', () => {
    expect(plan('Check my repo GitHub', { extendedThinking: true })).toMatchObject({
      tier: 'deep',
      thinkingLevel: 'high',
    });
    expect(plan('Check my repo GitHub', { extendedThinking: true }).fastRoute).toBeUndefined();
  });

  it('leaves web-search turns on their own plan', () => {
    const result = plan('Check my repo GitHub', { webSearch: true });
    expect(result).toMatchObject({ tier: 'fast', allowNetworkTools: false });
    expect(result.fastRoute).toBeUndefined();
  });

  it('does not mark ordinary fast turns as fast-routed', () => {
    expect(plan('Write a haiku about rain').fastRoute).toBeUndefined();
    expect(plan('What is GitHub?').fastRoute).toBeUndefined();
  });
});

describe('fast-route provider chain', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('maps a tool command onto the fastest Groq model (llama-3.1-8b-instant)', () => {
    vi.stubEnv('GROQ_API_KEY', 'gsk-speed-router-test-0001');
    const request = {
      messages: user('Check my repo GitHub'),
      modelId: 'kavora' as const,
      extendedThinking: false,
    };
    const fastLane = resolveProviderChain(request, plan('Check my repo GitHub'), true);
    expect(fastLane.map((lane) => lane.model)).toContain('llama-3.1-8b-instant');

    const deepLane = resolveProviderChain(
      { ...request, extendedThinking: true },
      plan('Check my repo GitHub', { extendedThinking: true }),
      true,
    );
    expect(deepLane.map((lane) => lane.model)).not.toContain('llama-3.1-8b-instant');
  });
});
