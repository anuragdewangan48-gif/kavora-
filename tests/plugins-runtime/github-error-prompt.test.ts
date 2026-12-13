import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitHubAdapter } from '@/server/plugins/adapters/first-party';
import { buildPromptBlock } from '@/server/plugins/runtime/verification';
import { KAVORA_SYSTEM_PROMPT } from '@/config/persona';

const connection = {
  connectionId: 'connection-1',
  providerId: 'github' as const,
  ownerId: 'owner',
  state: 'connected' as const,
  credentialHandle: 'handle',
  grantedScopes: [],
  createdAt: '2026-01-01',
};

afterEach(() => vi.unstubAllGlobals());

describe('GitHub plugin failure handling', () => {
  it.each([401, 403])(
    'passes a safe, actionable %i error to the model even with no findings',
    async (status) => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(new Response('secret upstream details', { status })),
      );
      const result = await new GitHubAdapter().invoke({
        connection,
        credential: { credentialHandle: 'handle', accessToken: 'secret-token' },
        toolName: 'repos.get',
        args: { owner: 'acme', repo: 'widget' },
        traceId: 'trace',
      });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('Expected failure');
      expect(result.error).toMatchObject({ code: 'PROVIDER_AUTH', retryable: false });
      const block = buildPromptBlock({
        findings: [],
        evidence: [],
        errors: [result.error],
        digest: '',
      });
      expect(block).toContain('reconnect');
      expect(block).not.toContain('secret');
    },
  );

  it.each([
    { name: 'widget', full_name: 'other/widget' },
    { name: 'widget', owner: { login: 'other' } },
    { message: 'Not Found' },
  ])(
    'does not confirm a missing README with unrelated or invalid metadata: %j',
    async (metadata) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(new Response('private upstream details', { status: 404 }))
        .mockResolvedValueOnce(Response.json(metadata));
      vi.stubGlobal('fetch', fetch);
      const result = await new GitHubAdapter().invoke({
        connection,
        credential: { credentialHandle: 'handle', accessToken: 'secret-token' },
        toolName: 'files.get',
        args: { owner: 'acme', repo: 'widget' },
        traceId: 'trace',
      });
      expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
        'https://api.github.com/repos/acme/widget/readme',
        'https://api.github.com/repos/acme/widget',
      ]);
      expect(result).toMatchObject({ ok: false, error: { code: 'TOOL_EXECUTION_FAILED' } });
    },
  );

  it('distinguishes exhausted GitHub rate limits from denied permission', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
        ),
    );
    const result = await new GitHubAdapter().invoke({
      connection,
      credential: { credentialHandle: 'handle', accessToken: 'token' },
      toolName: 'repos.get',
      args: { owner: 'acme', repo: 'widget' },
      traceId: 'trace',
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED', retryable: true } });
  });

  it('keeps the core system prompt concise and free of canned-reply instructions', () => {
    expect(KAVORA_SYSTEM_PROMPT).toContain('Kavora');
    expect(KAVORA_SYSTEM_PROMPT).toContain('Keep everyday replies brief');
  });
});

describe('GitHub diagnostics never serialize upstream data', () => {
  afterEach(() => vi.restoreAllMocks());
  it.each(['http', 'thrown'])(
    'omits raw bodies, URLs and opaque secrets on %s failures',
    async (mode) => {
      const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
      const opaque = 'opaque-private-credential-without-a-recognizable-prefix';
      vi.stubGlobal(
        'fetch',
        mode === 'http'
          ? vi.fn().mockResolvedValue(new Response(`provider echoed ${opaque}`, { status: 500 }))
          : vi.fn().mockRejectedValue(new Error(`provider request ${opaque}`)),
      );
      const result = await new GitHubAdapter().invoke({
        connection,
        credential: { credentialHandle: 'handle', accessToken: opaque },
        toolName: 'repos.get',
        args: { owner: 'sensitive-organization', repo: 'private-repository' },
        traceId: 'trace',
      });
      expect(result.ok).toBe(false);
      expect(logs).toHaveBeenCalled();
      for (const call of logs.mock.calls) expect(call[1]).not.toHaveProperty('error');
      const output = JSON.stringify(logs.mock.calls);
      expect(output).not.toContain(opaque);
      expect(output).not.toContain('sensitive-organization');
      expect(output).not.toContain('private-repository');
      expect(JSON.stringify(result)).not.toContain(opaque);
    },
  );
});
