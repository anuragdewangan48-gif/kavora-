import { beforeEach, describe, expect, it, vi } from 'vitest';
import { listAdapters, resetAdapterRegistry } from '@/server/plugins/registry/adapters';
import { validateToolArguments } from '@/server/plugins/registry/schema';
import { PROVIDER_CATALOG } from '@/server/plugins/registry/registry';
import { listPluginProviderDescriptors } from '@/server/plugins/providers/registry';
import { bootstrapPluginAdapters } from '@/server/plugins/adapters/bootstrap';
import {
  firstPartyToolCatalog,
  GitHubAdapter,
  toGitHubRepoSummaries,
} from '@/server/plugins/adapters/first-party';

const GITHUB_CONNECTION = {
  connectionId: 'connection-1',
  providerId: 'github' as const,
  ownerId: 'e30dc254-3b77-4da7-a6c3-c59e2e8d0a0a',
  state: 'connected' as const,
  credentialHandle: 'opaque-handle',
  grantedScopes: ['offline_access'],
  createdAt: '2026-01-01T00:00:00.000Z',
};

const SUMMARY_FIELDS = ['default_branch', 'description', 'full_name', 'name', 'private'];

/** A repository object shaped like the real GitHub REST payload: huge and noisy. */
function githubRepository(index: number): Record<string, unknown> {
  const slug = `repo-${index}`;
  return {
    id: 1_000_000 + index,
    node_id: `MDEwOlJlcG9zaXRvcnk${index}`,
    name: slug,
    full_name: `acme/${slug}`,
    private: index % 2 === 0,
    owner: {
      login: 'acme',
      id: 42,
      node_id: 'MDQ6VXNlcjQy',
      avatar_url: 'https://avatars.githubusercontent.com/u/42?v=4',
      type: 'Organization',
      site_admin: false,
    },
    html_url: `https://github.com/acme/${slug}`,
    description: index % 3 === 0 ? null : `Description for ${slug}`,
    fork: false,
    url: `https://api.github.com/repos/acme/${slug}`,
    archive_url: `https://api.github.com/repos/acme/${slug}/archive`,
    issues_url: `https://api.github.com/repos/acme/${slug}/issues`,
    keys_url: `https://api.github.com/repos/acme/${slug}/keys`,
    collaborators_url: `https://api.github.com/repos/acme/${slug}/collaborators`,
    teams_url: `https://api.github.com/repos/acme/${slug}/teams`,
    hooks_url: `https://api.github.com/repos/acme/${slug}/hooks`,
    issue_events_url: `https://api.github.com/repos/acme/${slug}/issues/events`,
    members_url: `https://api.github.com/repos/acme/${slug}/members`,
    branches_url: `https://api.github.com/repos/acme/${slug}/branches`,
    tags_url: `https://api.github.com/repos/acme/${slug}/tags`,
    blobs_url: `https://api.github.com/repos/acme/${slug}/git/blobs`,
    git_tags_url: `https://api.github.com/repos/acme/${slug}/git/tags`,
    git_refs_url: `https://api.github.com/repos/acme/${slug}/git/refs`,
    trees_url: `https://api.github.com/repos/acme/${slug}/git/trees`,
    statuses_url: `https://api.github.com/repos/acme/${slug}/statuses`,
    languages_url: `https://api.github.com/repos/acme/${slug}/languages`,
    stargazers_url: `https://api.github.com/repos/acme/${slug}/stargazers`,
    contributors_url: `https://api.github.com/repos/acme/${slug}/contributors`,
    subscribers_url: `https://api.github.com/repos/acme/${slug}/subscribers`,
    subscription_url: `https://api.github.com/repos/acme/${slug}/subscription`,
    commits_url: `https://api.github.com/repos/acme/${slug}/commits`,
    releases_url: `https://api.github.com/repos/acme/${slug}/releases`,
    default_branch: 'main',
    master_branch: 'main',
    permissions: { admin: true, push: true, pull: true, maintain: true, triage: true },
    temp_clone_token: 'ghs_secret_clone_token',
    network_count: 12,
    subscribers_count: 3,
    open_issues_count: 7,
    forks_count: 2,
    watchers_count: 9,
    size: 1234,
    topics: ['demo', 'kavora'],
    visibility: 'private',
    pushed_at: '2026-01-01T00:00:00.000Z',
    created_at: '2025-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    license: { key: 'mit', name: 'MIT License', spdx_id: 'MIT' },
    branches: [
      { name: 'main', protected: true },
      { name: 'develop', protected: false },
    ],
  };
}

describe('first-party plugin adapter bootstrap', () => {
  beforeEach(() => resetAdapterRegistry());

  it('registers the five OAuth-backed first-party runtime adapters exactly once', () => {
    bootstrapPluginAdapters();
    bootstrapPluginAdapters();

    const providerIds = listAdapters()
      .map(({ providerId }) => providerId)
      .sort();
    expect(providerIds).toEqual(['figma', 'github', 'linear', 'supabase', 'vercel']);
    expect(PROVIDER_CATALOG.map(({ providerId }) => providerId)).toEqual([
      'github',
      'supabase',
      'linear',
      'vercel',
      'figma',
      'generic-mcp',
    ]);
    expect(
      providerIds.every((providerId) =>
        PROVIDER_CATALOG.some((entry) => entry.providerId === providerId),
      ),
    ).toBe(true);
    const oauthDescriptors = listPluginProviderDescriptors({});
    for (const descriptor of oauthDescriptors) {
      const catalogEntry = PROVIDER_CATALOG.find((entry) => entry.providerId === descriptor.id);
      expect(catalogEntry?.authKind).toBe('oauth');
      expect(catalogEntry?.defaultScopes).toEqual(descriptor.defaultScopes);
    }
  });

  it('discovers only read-only tools until write scopes and approval UX are explicitly supported', async () => {
    bootstrapPluginAdapters();
    const adapters = listAdapters();
    for (const adapter of adapters) {
      const tools = await adapter.discoverTools({
        connection: {
          connectionId: 'connection-1',
          providerId: adapter.providerId,
          ownerId: 'e30dc254-3b77-4da7-a6c3-c59e2e8d0a0a',
          state: 'connected',
          credentialHandle: 'opaque-handle',
          grantedScopes: [],
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      });
      expect(tools.length).toBeGreaterThan(0);
      expect(tools.every((tool) => tool.readOnly && tool.riskClass === 'read')).toBe(true);
    }
  });

  it('does not make provider network requests while discovering tool schemas', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    bootstrapPluginAdapters();
    await Promise.all(
      listAdapters().map((adapter) =>
        adapter.discoverTools({
          connection: {
            connectionId: 'connection-1',
            providerId: adapter.providerId,
            ownerId: 'e30dc254-3b77-4da7-a6c3-c59e2e8d0a0a',
            state: 'connected',
            credentialHandle: 'opaque-handle',
            grantedScopes: [],
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        }),
      ),
    );
    expect(fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('describes own-repository listing without requiring a username and bounds the page size', () => {
    const reposList = firstPartyToolCatalog('github').find(
      (entry) => entry.toolName === 'repos.list',
    );

    expect(reposList).toBeDefined();
    expect(reposList?.description).toContain(
      "If the user asks for their OWN repositories, do not ask for a username. Call this tool with no parameters to fetch the authenticated user's repositories.",
    );
    expect(reposList?.inputSchema.required).toEqual([]);
    expect(reposList?.inputSchema.properties.owner).toBeDefined();
    expect(reposList?.inputSchema.properties.perPage).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 30,
    });
    expect(reposList?.inputSchema.properties.page).toBeUndefined();
  });

  it('lists authenticated GitHub repositories with no arguments and caps the page size', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify([{ full_name: 'acme/widget' }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    const adapter = new GitHubAdapter();
    const result = await adapter.invoke({
      connection: {
        connectionId: 'connection-1',
        providerId: 'github',
        ownerId: 'e30dc254-3b77-4da7-a6c3-c59e2e8d0a0a',
        state: 'connected',
        credentialHandle: 'opaque-handle',
        grantedScopes: ['offline_access'],
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      credential: { credentialHandle: 'opaque-handle', accessToken: 'private-test-token' },
      toolName: 'repos.list',
      args: { perPage: 1000 },
      traceId: 'trace-test',
    });

    expect(result).toMatchObject({ ok: true });
    const [url] = fetch.mock.calls[0]!;
    expect(String(url)).toBe('https://api.github.com/user/repos?per_page=30');
    vi.unstubAllGlobals();
  });

  it('strips GitHub repository metadata and returns only the mapped summary fields', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify([githubRepository(1)]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    const adapter = new GitHubAdapter();
    const result = await adapter.invoke({
      connection: GITHUB_CONNECTION,
      credential: { credentialHandle: 'opaque-handle', accessToken: 'private-test-token' },
      toolName: 'repos.list',
      args: {},
      traceId: 'trace-test',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected a successful listing');
    expect(result.output.data).toEqual([
      {
        name: 'repo-1',
        full_name: 'acme/repo-1',
        private: false,
        default_branch: 'main',
        description: 'Description for repo-1',
      },
    ]);
    const [repository] = result.output.data as Record<string, unknown>[];
    expect(Object.keys(repository).sort()).toEqual(SUMMARY_FIELDS);
    // The raw GitHub payload (URLs, permissions, owner, clone token) must not
    // survive the projection in any form.
    const serialized = JSON.stringify(result.output.data);
    expect(serialized).not.toContain('permissions');
    expect(serialized).not.toContain('owner');
    expect(serialized).not.toContain('api.github.com');
    expect(serialized).not.toContain('ghs_secret_clone_token');
    expect(serialized).not.toContain('node_id');
    vi.unstubAllGlobals();
  });

  it('keeps a full page of repositories within a few kilobytes of tool output', async () => {
    const payload = Array.from({ length: 30 }, (_, index) => githubRepository(index));
    const rawBytes = Buffer.byteLength(JSON.stringify(payload));
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    const adapter = new GitHubAdapter();
    const result = await adapter.invoke({
      connection: GITHUB_CONNECTION,
      credential: { credentialHandle: 'opaque-handle', accessToken: 'private-test-token' },
      toolName: 'repos.list',
      args: { perPage: 30 },
      traceId: 'trace-test',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected a successful listing');
    expect(result.output.data).toHaveLength(30);
    expect(result.output.byteLength).toBeDefined();
    expect(result.output.byteLength!).toBeLessThan(10_000);
    // The mapping must shrink the payload by an order of magnitude.
    expect(rawBytes).toBeGreaterThan(result.output.byteLength! * 10);
    for (const repository of result.output.data as Record<string, unknown>[]) {
      expect(Object.keys(repository).sort()).toEqual(SUMMARY_FIELDS);
    }
    vi.unstubAllGlobals();
  });

  it('summarises a single repository lookup with the same minimal fields', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify(githubRepository(2)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    const adapter = new GitHubAdapter();
    const result = await adapter.invoke({
      connection: GITHUB_CONNECTION,
      credential: { credentialHandle: 'opaque-handle', accessToken: 'private-test-token' },
      toolName: 'repos.get',
      args: { owner: 'acme', repo: 'repo-2' },
      traceId: 'trace-test',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected a successful lookup');
    expect(result.output.data).toEqual({
      name: 'repo-2',
      full_name: 'acme/repo-2',
      private: true,
      default_branch: 'main',
      description: 'Description for repo-2',
    });
    expect(Object.keys(result.output.data as Record<string, unknown>).sort()).toEqual(
      SUMMARY_FIELDS,
    );
    expect(JSON.stringify(result.output.data)).not.toContain('permissions');
    vi.unstubAllGlobals();
  });

  it('reads a heavy repository page that exceeds the raw response bound', async () => {
    const payload = Array.from({ length: 30 }, (_, index) => ({
      ...githubRepository(index),
      // Long metadata is what pushed the raw page past the response bound.
      description: `Description for repo-${index} ${'x'.repeat(8_000)}`,
      topics: Array.from({ length: 40 }, (_, topic) => `topic-${index}-${topic}`),
    }));
    const rawBytes = Buffer.byteLength(JSON.stringify(payload));
    expect(rawBytes).toBeGreaterThan(256_000);
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    const adapter = new GitHubAdapter();
    const result = await adapter.invoke({
      connection: GITHUB_CONNECTION,
      credential: { credentialHandle: 'opaque-handle', accessToken: 'private-test-token' },
      toolName: 'repos.list',
      args: {},
      traceId: 'trace-test',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected a successful listing');
    expect(result.output.data).toHaveLength(30);
    // Even with pathological metadata the projected page stays small.
    expect(result.output.byteLength!).toBeLessThan(30_000);
    expect(rawBytes).toBeGreaterThan(result.output.byteLength! * 10);
    vi.unstubAllGlobals();
  });

  it('returns an empty list when GitHub does not answer with a repository array', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ message: 'Not Found' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    const adapter = new GitHubAdapter();
    const result = await adapter.invoke({
      connection: GITHUB_CONNECTION,
      credential: { credentialHandle: 'opaque-handle', accessToken: 'private-test-token' },
      toolName: 'repos.list',
      args: {},
      traceId: 'trace-test',
    });

    expect(result).toMatchObject({ ok: true, output: { data: [] } });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    vi.unstubAllGlobals();
  });

  it('maps repository payloads to typed summaries and drops malformed entries', () => {
    expect(
      toGitHubRepoSummaries([githubRepository(3), { name: 'partial' }, 'not-a-repository', null]),
    ).toEqual([
      {
        name: 'repo-3',
        full_name: 'acme/repo-3',
        private: false,
        default_branch: 'main',
        description: null,
      },
      {
        name: 'partial',
        full_name: '',
        private: false,
        default_branch: '',
        description: null,
      },
    ]);
    expect(toGitHubRepoSummaries({ message: 'Not Found' })).toEqual([]);
  });

  it('bounds a summary field so a pathological value cannot inflate the output', () => {
    const [summary] = toGitHubRepoSummaries([
      { name: 'repo', full_name: 'acme/repo', description: 'x'.repeat(5_000) },
    ]);

    expect(summary?.description).toHaveLength(500);
    expect(summary?.name).toBe('repo');
  });

  it('fails a hanging GitHub API request after five seconds', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>(
      (_input, init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        }),
    );
    vi.stubGlobal('fetch', fetch);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const adapter = new GitHubAdapter();
    const pending = adapter.invoke({
      connection: {
        connectionId: 'connection-1',
        providerId: 'github',
        ownerId: 'e30dc254-3b77-4da7-a6c3-c59e2e8d0a0a',
        state: 'connected',
        credentialHandle: 'opaque-handle',
        grantedScopes: ['offline_access'],
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      credential: { credentialHandle: 'opaque-handle', accessToken: 'private-test-token' },
      toolName: 'repos.list',
      args: {},
      traceId: 'trace-test',
    });

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: { code: 'TIMEOUT', retryable: true },
    });
    expect(fetch).toHaveBeenCalledOnce();
    errorLog.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('invokes GitHub through its fixed HTTPS API origin and never returns authorization material', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ full_name: 'acme/widget', default_branch: 'main' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    bootstrapPluginAdapters();
    const adapter = listAdapters().find((candidate) => candidate.providerId === 'github')!;
    const connection = {
      connectionId: 'connection-1',
      providerId: 'github' as const,
      ownerId: 'e30dc254-3b77-4da7-a6c3-c59e2e8d0a0a',
      state: 'connected' as const,
      credentialHandle: 'opaque-handle',
      grantedScopes: ['offline_access'],
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const result = await adapter.invoke({
      connection,
      credential: { credentialHandle: 'opaque-handle', accessToken: 'private-test-token' },
      toolName: 'repos.get',
      args: { owner: 'acme', repo: 'widget' },
      traceId: 'trace-test',
    });

    expect(result).toMatchObject({ ok: true, output: { data: { full_name: 'acme/widget' } } });
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe('https://api.github.com/repos/acme/widget');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer private-test-token');
    expect(JSON.stringify(result)).not.toContain('private-test-token');
    expect(init).toMatchObject({ cache: 'no-store', redirect: 'error' });
    vi.unstubAllGlobals();
  });
});

describe('GitHub repository path handling', () => {
  /** A minimal GitHub contents listing, shaped like the real REST payload. */
  const DIRECTORY_PAYLOAD = [
    { name: 'index.ts', path: 'src/index.ts', type: 'file' },
    { name: 'lib', path: 'src/lib', type: 'dir' },
  ];

  function stubContentsFetch() {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify(DIRECTORY_PAYLOAD), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }

  function invokeGithub(toolName: string, args: Record<string, unknown>) {
    return new GitHubAdapter().invoke({
      connection: GITHUB_CONNECTION,
      credential: { credentialHandle: 'opaque-handle', accessToken: 'private-test-token' },
      toolName,
      args,
      traceId: 'trace-test',
    });
  }

  it.each([
    ['', 'https://api.github.com/repos/acme/repo/contents'],
    ['/', 'https://api.github.com/repos/acme/repo/contents'],
    ['src/', 'https://api.github.com/repos/acme/repo/contents/src'],
    ['/src', 'https://api.github.com/repos/acme/repo/contents/src'],
    ['src', 'https://api.github.com/repos/acme/repo/contents/src'],
  ])('lists directory path %j as %s', async (path, expected) => {
    const fetch = stubContentsFetch();
    const result = await invokeGithub('directories.list', { owner: 'acme', repo: 'repo', path });

    expect(result.ok).toBe(true);
    expect(String(fetch.mock.calls[0]![0])).toBe(expected);
    vi.unstubAllGlobals();
  });

  it('treats a missing path as the repository root', async () => {
    const fetch = stubContentsFetch();
    const result = await invokeGithub('directories.list', { owner: 'acme', repo: 'repo' });

    expect(result.ok).toBe(true);
    expect(String(fetch.mock.calls[0]![0])).toBe('https://api.github.com/repos/acme/repo/contents');
    vi.unstubAllGlobals();
  });

  it.each(['./x', '../x', 'a//b', 'a\\b'])(
    'still rejects unsafe directory path %j',
    async (path) => {
      const fetch = stubContentsFetch();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const result = await invokeGithub('directories.list', {
        owner: 'acme',
        repo: 'repo',
        path,
      });

      expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_TOOL_ARGUMENTS' } });
      expect(fetch).not.toHaveBeenCalled();
      // The diagnostic names the tool and the reason, never the argument value.
      expect(warn).toHaveBeenCalledWith('GitHub tool args rejected', {
        tool: 'directories.list',
        reason: 'Invalid repository path.',
      });
      warn.mockRestore();
      vi.unstubAllGlobals();
    },
  );

  it('declares path as optional-and-possibly-empty so validation accepts "" and "/"', () => {
    for (const toolName of ['files.get', 'directories.list']) {
      const tool = firstPartyToolCatalog('github').find((entry) => entry.toolName === toolName);
      expect(tool).toBeDefined();
      const path = tool!.inputSchema.properties.path;
      expect(path).toMatchObject({ type: 'string', maxLength: 200 });
      expect(path?.minLength).toBeUndefined();
      for (const value of ['', '/', 'src/']) {
        const validation = validateToolArguments(tool!.inputSchema, {
          owner: 'acme',
          repo: 'repo',
          path: value,
        });
        expect(validation, `${toolName} path ${JSON.stringify(value)}`).toMatchObject({ ok: true });
      }
    }
  });
});
