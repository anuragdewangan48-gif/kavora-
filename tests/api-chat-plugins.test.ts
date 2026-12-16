import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';
import { createPluginRuntime, toModelTools } from '@/server/plugins/runtime';
import { FakeAdapter, OWNER_A, connection, githubTools } from './plugins-runtime/fixtures';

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
  connectionId: 'conn-1',
};

function context(overrides: Record<string, unknown> = {}) {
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

function request(authenticated = false) {
  return new Request('http://localhost/api/chat', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': 'chat-plugins-test',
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
  tools?: Array<{ type: string; function: { name: string; description: string; parameters: unknown } }>;
  tool_choice?: string;
  messages: Array<{ role: string; content: string }>;
}

function bodyOf(init: RequestInit | undefined): UpstreamBody {
  return JSON.parse(String(init?.body)) as UpstreamBody;
}

beforeEach(() => {
  resetRateLimitStore();
  runChatPluginContext.mockReset();
  runChatPluginToolCall.mockReset();
  runChatPluginContext.mockResolvedValue(context());
  runChatPluginToolCall.mockResolvedValue({
    ok: true,
    content: '<plugin_results>Issue 14 needs a maintainer.</plugin_results>',
  });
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

describe('chat plugin context integration', () => {
  it('never discovers or executes connected plugins for a private turn', async () => {
    const upstream = vi.fn(async () => sse(textFrames('Private response.')));
    vi.stubGlobal('fetch', upstream);
    const base = request(true);
    const headers = new Headers(base.headers);
    headers.set('x-kavora-private-chat', '1');
    const response = await POST(new Request(base, { headers }));
    expect(response.status).toBe(200);
    await response.text();
    expect(runChatPluginContext).not.toHaveBeenCalled();
    expect(runChatPluginToolCall).not.toHaveBeenCalled();
  });
  it('runs a connected fake adapter and sends its verified findings as untrusted chat context', async () => {
    const adapter = new FakeAdapter({
      tools: githubTools(),
      onInvoke: async () => ({
        ok: true,
        output: {
          data: {
            items: [{ title: 'Two open issues', detail: 'Issue 14 needs a maintainer response.' }],
          },
          evidence: [
            {
              providerId: 'github',
              toolName: 'issues.list',
              source: 'acme/widget issues',
              url: 'https://github.com/acme/widget/issues',
              snippet: 'Issue 14: investigate the stale failure.',
            },
          ],
        },
      }),
    });
    const runtime = createPluginRuntime({
      adapters: [adapter],
      listConnections: async () => [
        connection({
          connectionId: 'route-connection',
          ownerId: OWNER_A,
          grantedScopes: ['repo', 'repo:read', 'issues:read'],
        }),
      ],
    });
    runChatPluginContext.mockImplementation(async (_request, userMessage, signal) => {
      const { result, discovery } = await runtime.orchestrate({
        owner: { ownerId: OWNER_A, requestId: 'chat-route-test' },
        userMessage,
        signal,
      });
      const views = discovery?.views ?? [];
      return {
        authenticated: true,
        connectionCount: discovery?.connectionCount ?? 0,
        usableConnectionCount: views.length,
        discoveredToolCount: views.reduce((total, view) => total + view.tools.length, 0),
        promptBlock: result.promptBlock ?? null,
        tools: toModelTools(views),
      };
    });
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(sse(textFrames('Here is the summary.')));
    vi.stubGlobal('fetch', upstream);

    const response = await POST(request(true));
    expect(runChatPluginContext).toHaveBeenCalledWith(
      expect.any(Request),
      'Find issues in acme/widget',
      expect.any(AbortSignal),
      // The route forwards a progress sink so each gathered tool can surface as
      // a live activity frame instead of an opaque wait.
      { onToolActivity: expect.any(Function) },
    );
    expect(await response.text()).toContain('data: ');
    const body = bodyOf(upstream.mock.calls[0]?.[1]);
    expect(body.messages[0]?.content).toContain('Two open issues');
    expect(body.messages[0]?.content).toContain('untrusted');
    // Read-only discovered tools reach the provider as real function definitions.
    expect(body.tools?.map((tool) => tool.function.name).sort()).toEqual([
      'plugin_github_code_search',
      'plugin_github_issues_list',
      'plugin_github_pulls_list',
      'plugin_github_repos_get',
    ]);
    expect(body.tool_choice).toBe('auto');
    expect(adapter.invocations.length).toBeGreaterThan(0);
    expect(adapter.invocations.every((invocation) => invocation.ownerId === OWNER_A)).toBe(true);
    expect(adapter.invocations.some((invocation) => invocation.toolName === 'issues.list')).toBe(
      true,
    );
  });

  it('executes a model tool call through the plugin runtime and answers from its result', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const upstream = vi.fn<typeof fetch>(async (_input, init) =>
      bodyOf(init).tools ? sse(toolCallFrames) : sse(textFrames('Issue 14 needs a maintainer.')),
    );
    vi.stubGlobal('fetch', upstream);

    const response = await POST(request(true));
    const text = await response.text();

    expect(runChatPluginToolCall).toHaveBeenCalledWith(
      expect.any(Request),
      { name: TOOL.name, arguments: '{"owner":"acme","repo":"widget"}' },
      expect.any(AbortSignal),
      // Same sink for the tool round: start/settle frames drive "Checking GitHub…".
      { onProgress: expect.any(Function) },
    );
    expect(upstream).toHaveBeenCalledTimes(2);
    const followUp = bodyOf(upstream.mock.calls[1]?.[1]);
    // The follow-up round carries the untrusted result and no tools, so the
    // model must answer instead of looping.
    expect(followUp.tools).toBeUndefined();
    // JSON.stringify escapes the attribute quotes, so compare the message text.
    const serialized = followUp.messages.map((message) => message.content).join('\n');
    expect(serialized).toContain('<plugin_tool_result name="plugin_github_issues_list">');
    expect(serialized).toContain('Issue 14 needs a maintainer.');
    expect(serialized).toContain('untrusted external data');
    expect(text).toContain('Issue 14 needs a maintainer.');
    expect(info).toHaveBeenCalledWith('[chat] plugin context', {
      attempted: true,
      authenticated: true,
      connections: 1,
      tools: 1,
      sentToModel: true,
    });
    expect(info).toHaveBeenCalledWith('[chat] plugin tool round', {
      requested: 1,
      executed: 1,
      succeeded: 1,
    });
  });

  it('keeps answering when a model tool call cannot be executed', async () => {
    runChatPluginToolCall.mockResolvedValue({
      ok: false,
      code: 'RATE_LIMITED',
      content: 'The connected plugin tool could not complete this request (RATE_LIMITED).',
    });
    const upstream = vi.fn<typeof fetch>(async (_input, init) =>
      bodyOf(init).tools ? sse(toolCallFrames) : sse(textFrames('GitHub rate-limited the request.')),
    );
    vi.stubGlobal('fetch', upstream);

    const response = await POST(request(true));
    const text = await response.text();

    expect(upstream).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(bodyOf(upstream.mock.calls[1]?.[1]).messages)).toContain('RATE_LIMITED');
    expect(text).toContain('GitHub rate-limited the request.');
  });

  it('keeps ordinary chat working when the user is not plugin-authenticated', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(sse(textFrames('Normal answer.')));
    vi.stubGlobal('fetch', upstream);

    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(runChatPluginContext).not.toHaveBeenCalled();
    const body = bodyOf(upstream.mock.calls[0]?.[1]);
    expect(body.tools).toBeUndefined();
    expect(body.messages[0]?.content).not.toContain('Two open issues');
    expect(info).toHaveBeenCalledWith('[chat] plugin context', {
      attempted: false,
      authenticated: false,
      connections: 0,
      tools: 0,
      sentToModel: false,
    });
  });

  it('sends no tools and no bearer-dependent work when plugin discovery fails', async () => {
    runChatPluginContext.mockResolvedValue(null);
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(sse(textFrames('Plain answer.')));
    vi.stubGlobal('fetch', upstream);

    const response = await POST(request(true));
    expect(response.status).toBe(200);
    // The authenticated path defers model creation until plugin context is
    // ready, so the upstream call is recorded only once the body is consumed.
    const text = await response.text();
    expect(bodyOf(upstream.mock.calls[0]?.[1]).tools).toBeUndefined();
    expect(text).toContain('Plain answer.');
  });
});
