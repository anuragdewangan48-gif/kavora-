// @vitest-environment node
/**
 * A connected-app review turn that asks for several tools must not be thrown
 * away because one of those calls failed. The successful results still reach
 * the model in the follow-up round; only a round in which every call failed
 * ends with the failure message alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createChatStream,
  type PluginToolActivity,
  type PluginToolExecutor,
} from '@/lib/ai/engine';
import type { ProviderToolDefinition } from '@/lib/ai/provider-client';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';

const PROVIDER = 'github';
const LABEL = 'GitHub repository review';
const FAILURE_REASON = 'GitHub access failed: Tool arguments are invalid.';

const PLUGIN_TOOLS: readonly ProviderToolDefinition[] = [
  {
    name: 'plugin_github_issues_list',
    description: 'GitHub: List open issues',
    parameters: {
      type: 'object',
      properties: { owner: { type: 'string' }, repo: { type: 'string' } },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
  },
  {
    name: 'plugin_github_directories_list',
    description: 'GitHub: List repository directory',
    parameters: {
      type: 'object',
      properties: { owner: { type: 'string' }, repo: { type: 'string' }, path: { type: 'string' } },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
  },
];

const ANSWER = 'The repository has one open issue about flaky tests.';

const sseFrames = (frames: unknown[]) =>
  new Response(
    frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );

function toolCallsFrame(names: readonly string[]) {
  return {
    choices: [
      {
        delta: {
          tool_calls: names.map((name, index) => ({
            index,
            id: `call_${index}`,
            type: 'function',
            function: { name, arguments: JSON.stringify({ owner: 'acme', repo: 'repo' }) },
          })),
        },
      },
    ],
  };
}

type Event = { type: string; [key: string]: unknown };

function eventsOf(raw: string): Event[] {
  return raw
    .split(/\r?\n\r?\n/)
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice('data: '.length)) as Event);
}

const deltasOf = (events: Event[]) =>
  events
    .filter((event) => event.type === 'delta' || event.type === 'text_delta')
    .map((event) => String(event.content))
    .join('');

function engineStream(
  upstream: ReturnType<typeof vi.fn<typeof fetch>>,
  executePluginTool: PluginToolExecutor,
) {
  return createChatStream(
    {
      messages: [{ role: 'user', content: 'Review acme/repo and suggest improvements.' }],
      modelId: 'kavora',
      extendedThinking: false,
      providerConfig: {
        provider: 'groq',
        apiKey: 'groq-plugin-tool-key-0001',
        upstreamModel: 'openai/gpt-oss-120b',
      },
    },
    {
      fetchImpl: upstream,
      pluginTools: PLUGIN_TOOLS,
      requiredPlugin: { provider: PROVIDER, label: LABEL, failureMessage: () => FAILURE_REASON },
      executePluginTool,
    },
  );
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

beforeEach(() => {
  resetRateLimitStore();
  for (const key of [
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'GEMINI_API_KEY',
    'GROQ_API_KEY',
    'OPENROUTER_API_KEY',
    'NVIDIA_API_KEY',
    'KAVORA_PRIMARY_PROVIDER',
  ]) {
    vi.stubEnv(key, '');
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('connected-app review tool rounds', () => {
  it('runs the follow-up round when one call fails and another succeeds', async () => {
    let round = 0;
    const upstream = vi.fn<typeof fetch>(async () => {
      round += 1;
      if (round === 1)
        return sseFrames([
          toolCallsFrame(['plugin_github_issues_list', 'plugin_github_directories_list']),
        ]);
      return sseFrames([{ choices: [{ delta: { content: ANSWER }, finish_reason: 'stop' }] }]);
    });
    const executePluginTool = vi.fn(
      async (
        call: { name: string; arguments: string },
        onProgress?: (activity: PluginToolActivity) => void,
      ) => {
        onProgress?.({ phase: 'start', name: call.name, provider: PROVIDER, label: LABEL });
        if (call.name === 'plugin_github_directories_list') {
          onProgress?.({
            phase: 'end',
            name: call.name,
            provider: PROVIDER,
            label: LABEL,
            state: 'failed',
            reason: FAILURE_REASON,
          });
          return {
            ok: false,
            code: 'INVALID_TOOL_ARGUMENTS',
            content:
              'The connected plugin tool could not complete this request (INVALID_TOOL_ARGUMENTS).',
          };
        }
        onProgress?.({
          phase: 'end',
          name: call.name,
          provider: PROVIDER,
          label: LABEL,
          state: 'succeeded',
        });
        return { ok: true, content: 'Issue #7: Flaky test' };
      },
    );

    const raw = await drain(engineStream(upstream, executePluginTool));
    const events = eventsOf(raw);

    expect(executePluginTool).toHaveBeenCalledTimes(2);
    // The failed call must not end the turn: the model gets a second round
    // carrying both results, and its answer is what the user reads.
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(deltasOf(events)).toContain(ANSWER);
    expect(deltasOf(events)).not.toBe(FAILURE_REASON);

    const results = events.filter((event) => event.type === 'tool_result');
    expect(results.map((event) => event.state).sort()).toEqual(['failed', 'succeeded']);
    expect(results.find((event) => event.state === 'failed')?.reason).toBe(FAILURE_REASON);

    // The follow-up transcript names both the failure and the successful read,
    // and carries no tools: the round answers instead of looping.
    const followUpBody = JSON.parse(String(upstream.mock.calls[1]![1]?.body)) as {
      messages: { content: string }[];
      tools?: unknown;
    };
    const transcript = followUpBody.messages.map((message) => message.content).join('\n');
    expect(transcript).toContain('INVALID_TOOL_ARGUMENTS');
    expect(transcript).toContain('Issue #7: Flaky test');
    expect(followUpBody.tools).toBeUndefined();
  });

  it('still ends with the failure message when every call fails', async () => {
    let round = 0;
    const upstream = vi.fn<typeof fetch>(async () => {
      round += 1;
      if (round === 1)
        return sseFrames([
          toolCallsFrame(['plugin_github_issues_list', 'plugin_github_directories_list']),
        ]);
      return sseFrames([{ choices: [{ delta: { content: ANSWER }, finish_reason: 'stop' }] }]);
    });
    const executePluginTool = vi.fn(
      async (
        call: { name: string; arguments: string },
        onProgress?: (activity: PluginToolActivity) => void,
      ) => {
        onProgress?.({ phase: 'start', name: call.name, provider: PROVIDER, label: LABEL });
        onProgress?.({
          phase: 'end',
          name: call.name,
          provider: PROVIDER,
          label: LABEL,
          state: 'failed',
          reason: FAILURE_REASON,
        });
        return { ok: false, code: 'INVALID_TOOL_ARGUMENTS', content: 'Rejected.' };
      },
    );

    const raw = await drain(engineStream(upstream, executePluginTool));
    const events = eventsOf(raw);

    expect(executePluginTool).toHaveBeenCalledTimes(2);
    // Failed reviews stay terminal when nothing succeeded.
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(deltasOf(events)).toBe(FAILURE_REASON);
    expect(events.at(-1)?.type).toBe('done');
  });
});
