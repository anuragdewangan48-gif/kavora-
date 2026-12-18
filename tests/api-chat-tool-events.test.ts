/**
 * Streaming intermediate tool states.
 *
 * A plugin round used to be invisible: the composer showed a generic "Working"
 * sweep while plugin discovery and execution ran, and nothing on screen named
 * what was happening. `/api/chat` now streams additive `tool_start` /
 * `tool_result` frames around every model-requested plugin call, carrying only
 * the model-visible tool name, a provider id, a safe label, state and duration
 * — never arguments, results, tokens, owner or connection ids.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';

const { runChatPluginContext, runChatPluginToolCall } = vi.hoisted(() => ({
  runChatPluginContext: vi.fn(),
  runChatPluginToolCall: vi.fn(),
}));
vi.mock('@/server/plugins/chat', () => ({ runChatPluginContext, runChatPluginToolCall }));

import { POST } from '@/app/api/chat/route';

const TOOL = {
  name: 'plugin_github_issues_list',
  description: 'GitHub: List open issues in a repository',
  parameters: {
    type: 'object' as const,
    properties: {
      owner: { type: 'string', description: 'Repository owner' },
      repo: { type: 'string', description: 'Repository name' },
    },
    required: ['owner', 'repo'],
    additionalProperties: false,
  },
  providerId: 'github' as const,
  toolName: 'issues.list',
  connectionId: 'conn-secret-1',
};

function pluginContext(overrides: Record<string, unknown> = {}) {
  return {
    authenticated: true,
    connectionCount: 1,
    usableConnectionCount: 1,
    discoveredToolCount: 5,
    promptBlock: '<plugin_results>Two open issues</plugin_results>',
    tools: [TOOL],
    ...overrides,
  };
}

function chatRequest(authenticated = false) {
  return new Request('http://localhost/api/chat', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': `tool-events-${authenticated ? 'auth' : 'guest'}`,
      ...(authenticated ? { authorization: 'Bearer verified-test-token' } : {}),
    },
    body: JSON.stringify({
      messages: [{ role: 'user', content: 'Find issues in acme/widget' }],
      providerConfig: { provider: 'openai', apiKey: 'unit-test-provider-key' },
    }),
  });
}

const sse = (frames: unknown[]) =>
  new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n');

type Frame = Record<string, unknown>;

async function readFrames(response: Response): Promise<Frame[]> {
  const raw = await response.text();
  return raw
    .split(/\r?\n\r?\n/)
    .filter((frame) => frame.startsWith('data: '))
    .flatMap((frame) => {
      const payload = frame.slice('data: '.length).trim();
      if (!payload || payload === '[DONE]') return [];
      try {
        return [JSON.parse(payload) as Frame];
      } catch {
        return [];
      }
    });
}

const textFrames = (content: string) => [{ choices: [{ delta: { content } }] }];
const toolCallFrames = [
  {
    choices: [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: 'call_1',
              type: 'function',
              function: { name: TOOL.name, arguments: '' },
            },
          ],
        },
      },
    ],
  },
  {
    choices: [
      { delta: { tool_calls: [{ index: 0, function: { arguments: '{"owner":"acme",' } }] } },
    ],
  },
  {
    choices: [
      { delta: { tool_calls: [{ index: 0, function: { arguments: '"repo":"widget"}' } }] } },
    ],
  },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
];

interface UpstreamBody {
  tools?: unknown[];
  messages: Array<{ role: string; content: string }>;
}

function bodyOf(init: RequestInit | undefined): UpstreamBody {
  return JSON.parse(String(init?.body)) as UpstreamBody;
}

/**
 * The real bridge streams its own start/settle pair. This double does the same,
 * through the fourth argument the route passes it.
 */
const progressDouble =
  (state: 'succeeded' | 'failed', provider = 'github', label = 'GitHub · issues list') =>
  async (
    _request: Request,
    call: { name: string },
    _signal?: AbortSignal,
    options?: { onProgress?: (activity: unknown) => void },
  ) => {
    options?.onProgress?.({ phase: 'start', name: call.name, provider, label });
    options?.onProgress?.({ phase: 'end', name: call.name, provider, label, state });
    return state === 'succeeded'
      ? { ok: true, content: '<plugin_results>Issue 14 needs a maintainer.</plugin_results>' }
      : {
          ok: false,
          code: 'RATE_LIMITED',
          content: 'The connected plugin tool could not complete this request (RATE_LIMITED).',
        };
  };

beforeEach(() => {
  resetRateLimitStore();
  runChatPluginContext.mockReset();
  runChatPluginToolCall.mockReset();
  runChatPluginContext.mockResolvedValue(pluginContext());
  runChatPluginToolCall.mockImplementation(progressDouble('succeeded'));
  vi.stubEnv('OPENAI_API_KEY', '');
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('GROQ_API_KEY', '');
  vi.stubEnv('OPENROUTER_API_KEY', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('streamed tool states', () => {
  it('streams tool_start before tool_result and before the follow-up answer text', async () => {
    const upstream = vi.fn<typeof fetch>(async (_input, init) =>
      bodyOf(init).tools ? sse(toolCallFrames) : sse(textFrames('Issue 14 needs a maintainer.')),
    );
    vi.stubGlobal('fetch', upstream);

    const frames = await readFrames(await POST(chatRequest(true)));
    const startIndex = frames.findIndex((frame) => frame.type === 'tool_start');
    const resultIndex = frames.findIndex((frame) => frame.type === 'tool_result');
    const answerIndex = frames.findIndex(
      (frame) => frame.type === 'delta' && frame.content === 'Issue 14 needs a maintainer.',
    );

    expect(startIndex).toBeGreaterThanOrEqual(0);
    expect(resultIndex).toBeGreaterThan(startIndex);
    expect(answerIndex).toBeGreaterThan(resultIndex);

    const start = frames[startIndex]!;
    expect(start).toMatchObject({
      type: 'tool_start',
      name: TOOL.name,
      provider: 'github',
    });
    expect(typeof start.label).toBe('string');
    expect(String(start.label)).toMatch(/GitHub/);

    const result = frames[resultIndex]!;
    expect(result).toMatchObject({
      type: 'tool_result',
      name: TOOL.name,
      provider: 'github',
      state: 'succeeded',
    });
    expect(typeof result.durationMs).toBe('number');
    expect(frames.at(-1)?.type).toBe('done');
  });

  it('never leaks arguments, results, owner ids or connection ids in tool frames', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const upstream = vi.fn<typeof fetch>(async (_input, init) =>
      bodyOf(init).tools ? sse(toolCallFrames) : sse(textFrames('Answered.')),
    );
    vi.stubGlobal('fetch', upstream);

    const frames = await readFrames(await POST(chatRequest(true)));
    const toolFrames = frames.filter(
      (frame) => frame.type === 'tool_start' || frame.type === 'tool_result',
    );
    expect(toolFrames.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(toolFrames);
    expect(serialized).not.toContain('acme');
    expect(serialized).not.toContain('widget');
    expect(serialized).not.toContain('conn-secret-1');
    expect(serialized).not.toContain('Issue 14 needs a maintainer');
    expect(serialized).not.toContain('Bearer');
    // The frame also carries no raw trace/step identifiers from the runtime.
    for (const frame of toolFrames) {
      const keys = Object.keys(frame).sort();
      expect(keys).toEqual(
        frame.type === 'tool_start'
          ? ['label', 'name', 'provider', 'type']
          : ['durationMs', 'name', 'provider', 'state', 'type'],
      );
    }
    expect(info).toHaveBeenCalled();
  });

  it('flushes a tool_start while the tool is still running and the model is silent', async () => {
    // The hang the user reported: the tool has started, the model has produced
    // no byte since, and the follow-up request has not answered yet. A frame
    // that only rode along with text would arrive after the wait it explains,
    // so it must be published on the keep-alive tick instead.
    vi.useFakeTimers({ shouldAdvanceTime: false });
    let releaseTool: (() => void) | undefined;
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    try {
      runChatPluginToolCall.mockImplementationOnce(
        async (
          _request: Request,
          call: { name: string },
          _signal?: AbortSignal,
          options?: { onProgress?: (activity: unknown) => void },
        ) => {
          options?.onProgress?.({
            phase: 'start',
            name: call.name,
            provider: 'github',
            label: 'GitHub · issues list',
          });
          await toolGate;
          options?.onProgress?.({
            phase: 'end',
            name: call.name,
            provider: 'github',
            label: 'GitHub · issues list',
            state: 'succeeded',
          });
          return { ok: true, content: '<plugin_results>Done</plugin_results>' };
        },
      );
      const upstream = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          sse([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_slow',
                        type: 'function',
                        function: { name: TOOL.name, arguments: '{"owner":"acme","repo":"widget"}' },
                      },
                    ],
                  },
                },
              ],
            },
          ]),
        )
        .mockResolvedValue(sse(textFrames('Here is the summary.')));
      vi.stubGlobal('fetch', upstream);

      const response = await POST(chatRequest(true));
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let seen = '';
      const pump = async () => {
        const { done, value } = await reader.read();
        if (!done) seen += decoder.decode(value, { stream: true });
        return done;
      };
      while (!seen.includes(': ready')) {
        if (await pump()) break;
      }
      // Let the first model stream finish and the tool start, then stay silent
      // except for the keep-alive tick.
      await vi.advanceTimersByTimeAsync(1_100);
      while (!seen.includes('"type":"tool_start"')) {
        if (await pump()) break;
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(seen).toContain('"type":"tool_start"');
      expect(seen).toContain('"provider":"github"');
      // It is still running: the settle frame must not have been published.
      expect(seen).not.toContain('"type":"tool_result"');
      releaseTool?.();
      await vi.advanceTimersByTimeAsync(1_000);
      while (!seen.includes('"type":"tool_result"')) {
        if (await pump()) break;
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(seen).toContain('"type":"tool_result"');
      // Cancelling is how Stop reaches the route. It must be safe even though
      // the upstream reader has already closed: no throw, no rejection.
      await reader.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes plugin-context tool_start immediately without waiting for the keep-alive timer', async () => {
    vi.useFakeTimers();
    let releaseContext: (() => void) | undefined;
    const contextGate = new Promise<void>((resolve) => {
      releaseContext = resolve;
    });
    runChatPluginContext.mockImplementationOnce(
      async (
        _request: Request,
        _message: string,
        _signal?: AbortSignal,
        options?: { onToolActivity?: (activity: unknown) => void },
      ) => {
        options?.onToolActivity?.({
          phase: 'start',
          name: 'github.issues.list',
          provider: 'github',
          label: 'GitHub · issues list',
        });
        await contextGate;
        return pluginContext();
      },
    );
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(sse(textFrames('Done.'))));

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await POST(chatRequest(true));
      reader = response.body!.getReader();
      const decoder = new TextDecoder();
      const first = await reader.read();
      expect(decoder.decode(first.value)).toContain(': ready');

      // No fake timer is advanced: the context task is deliberately gated, so
      // only an immediate flush can make this read resolve with the activity.
      // The route may name the wait ("Waiting for …") before the first tool
      // frame, so read frames until the activity arrives instead of assuming it
      // is the very next chunk.
      let activity = '';
      for (let read = 0; read < 3 && !activity.includes('"type":"tool_start"'); read += 1) {
        const { value, done } = await reader.read();
        if (done) break;
        activity += decoder.decode(value);
      }
      expect(activity).toContain('"type":"tool_start"');
      expect(activity).toContain('"name":"github.issues.list"');
    } finally {
      releaseContext?.();
      await reader?.cancel().catch(() => undefined);
      vi.useRealTimers();
    }
  });

  it('streams a failed tool_result and still completes the answer', async () => {
    runChatPluginToolCall.mockImplementation(progressDouble('failed'));
    const upstream = vi.fn<typeof fetch>(async (_input, init) =>
      bodyOf(init).tools ? sse(toolCallFrames) : sse(textFrames('GitHub rate-limited the request.')),
    );
    vi.stubGlobal('fetch', upstream);

    const frames = await readFrames(await POST(chatRequest(true)));
    const result = frames.find((frame) => frame.type === 'tool_result');
    expect(result).toMatchObject({ state: 'failed' });
    expect(JSON.stringify(frames)).toContain('GitHub rate-limited the request.');
    expect(frames.at(-1)?.type).toBe('done');
  });

  it('streams no tool frames for a guest turn (contract unchanged)', async () => {
    runChatPluginContext.mockResolvedValue(null);
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(sse(textFrames('Plain answer.')));
    vi.stubGlobal('fetch', upstream);

    const frames = await readFrames(await POST(chatRequest(false)));
    expect(frames.some((frame) => frame.type === 'tool_start')).toBe(false);
    expect(frames.some((frame) => frame.type === 'tool_result')).toBe(false);
    expect(JSON.stringify(frames)).toContain('Plain answer.');
  });

  it('reports plugin-context gathering as a tool_start/tool_result pair when the runtime emits steps', async () => {
    // The pre-execution pass runs before the model is asked. Its steps reach the
    // stream through the same contract, so the UI can name the provider while
    // discovery and planning run.
    runChatPluginContext.mockImplementation(
      async (
        _request: Request,
        _message: string,
        _signal?: AbortSignal,
        options?: { onToolActivity?: (activity: unknown) => void },
      ) => {
        options?.onToolActivity?.({
          phase: 'start',
          name: 'github.issues.list',
          provider: 'github',
          label: 'GitHub · issues list',
        });
        options?.onToolActivity?.({
          phase: 'end',
          name: 'github.issues.list',
          provider: 'github',
          label: 'GitHub · issues list',
          state: 'succeeded',
        });
        return pluginContext();
      },
    );
    const upstream = vi.fn<typeof fetch>(async (_input, init) =>
      bodyOf(init).tools ? sse(toolCallFrames) : sse(textFrames('Answered.')),
    );
    vi.stubGlobal('fetch', upstream);

    const frames = await readFrames(await POST(chatRequest(true)));
    const contextStart = frames.findIndex(
      (frame) => frame.type === 'tool_start' && frame.name === 'github.issues.list',
    );
    const contextEnd = frames.findIndex(
      (frame) => frame.type === 'tool_result' && frame.name === 'github.issues.list',
    );
    // Context frames arrive before the model-requested call.
    const callStart = frames.findIndex(
      (frame) => frame.type === 'tool_start' && frame.name === TOOL.name,
    );
    expect(contextStart).toBeGreaterThanOrEqual(0);
    expect(contextEnd).toBeGreaterThan(contextStart);
    expect(callStart).toBeGreaterThan(contextEnd);
  });
});
