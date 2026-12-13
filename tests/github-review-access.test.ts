// @vitest-environment node
/**
 * Repository review access behavior:
 *
 *  - the review verifies repository access with the metadata read first and
 *    stops cleanly when access fails, instead of fanning out four identical
 *    operations on one shared credential;
 *  - GitHub's response statuses map to distinct, actionable messages
 *    (401/403/404/422/429/5xx), and connection errors never masquerade as
 *    "repository not found";
 *  - `owner/repo` input — including the trailing hyphen in
 *    `areebausaf742-design/kavora-` and github.com URLs — is preserved exactly.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/chat/route';
import {
  githubImprovementPrompt,
  githubStarterRepository,
  normalizeGitHubRepositoryInput,
} from '@/features/plugins/github-starter';
import {
  BUILT_IN_LIVE_ENDPOINT,
  BUILT_IN_LIVE_MODELS_ENDPOINT,
  providers,
  resetBuiltInLiveModelCache,
} from '@/lib/ai/provider-client';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';
import { GitHubAdapter } from '@/server/plugins/adapters/first-party';
import { buildTokenAad, encryptSecret } from '@/server/plugins/connections/crypto';
import {
  createPluginConnectionService,
  setPluginConnectionServiceForTests,
} from '@/server/plugins/connections/service';
import { githubAccessFailure } from '@/server/plugins/github-review';
import {
  fullProviderTestEnv,
  InMemoryPluginConnectionStore,
  makeTestEncryptionKeyHex,
  USER_A_ID,
} from './plugins-connections/helpers';

const OWNER = 'areebausaf742-design';
const REPO = 'kavora-';
const FULL_NAME = `${OWNER}/${REPO}`;
const METADATA_PATH = `/repos/${FULL_NAME}`;
const README_PATH = `${METADATA_PATH}/readme`;
const CONTENTS_PATH = `${METADATA_PATH}/contents`;
const ISSUES_PATH = `${METADATA_PATH}/issues`;

afterEach(() => {
  setPluginConnectionServiceForTests(null);
  resetBuiltInLiveModelCache();
  resetRateLimitStore();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('repository input normalization', () => {
  it('preserves the trailing hyphen of the exact Kavora repository', () => {
    expect(normalizeGitHubRepositoryInput(FULL_NAME)).toBe(FULL_NAME);
    expect(normalizeGitHubRepositoryInput(`  ${FULL_NAME}  `)).toBe(FULL_NAME);
    expect(normalizeGitHubRepositoryInput(`${FULL_NAME}/`)).toBe(FULL_NAME);
  });

  it('accepts github.com URLs and clone remotes', () => {
    const expected = [FULL_NAME, FULL_NAME, FULL_NAME, FULL_NAME];
    const inputs = [
      `https://github.com/${FULL_NAME}`,
      `https://www.github.com/${FULL_NAME}/tree/main`,
      `github.com/${FULL_NAME}.git`,
      `git@github.com:${FULL_NAME}.git`,
    ];
    expect(inputs.map((input) => normalizeGitHubRepositoryInput(input))).toEqual(expected);
  });

  it('rejects malformed input instead of guessing', () => {
    for (const input of [
      '',
      '   ',
      'areebausaf742-design',
      'owner/',
      'https://gitlab.com/areebausaf742-design/kavora-',
      'not a repository',
      'https://github.com/areebausaf742-design',
    ]) {
      expect(normalizeGitHubRepositoryInput(input)).toBeUndefined();
    }
  });

  it('accepts a GitHub URL payload for a starter message that carries the slug', () => {
    const message = githubImprovementPrompt(FULL_NAME);
    expect(githubStarterRepository(message, `https://github.com/${FULL_NAME}`)).toEqual({
      owner: OWNER,
      repo: REPO,
    });
    expect(githubStarterRepository(message, FULL_NAME)).toEqual({ owner: OWNER, repo: REPO });
    expect(githubStarterRepository(message, 'kavora')).toBeUndefined();
    expect(githubStarterRepository(message, 'someone/else')).toBeUndefined();
  });
});

describe('GitHub failure messages stay distinct', () => {
  it('maps each failure class to its own actionable reason', () => {
    expect(githubAccessFailure('TOOL_EXECUTION_FAILED', { status: 404 })).toBe(
      'GitHub access failed: Repository or path not found. Check the name and the GitHub app’s access.',
    );
    expect(githubAccessFailure('PROVIDER_AUTH', { status: 401 })).toContain(
      'rejected the stored credential',
    );
    expect(githubAccessFailure('PROVIDER_AUTH', { status: 403 })).toContain('permissions');
    expect(githubAccessFailure('INVALID_TOOL_ARGUMENTS', { status: 422 })).toContain(
      'could not process',
    );
    expect(githubAccessFailure('RATE_LIMITED')).toContain('rate limit');
    expect(githubAccessFailure('PROVIDER_UNAVAILABLE')).toContain('not responding');
    expect(githubAccessFailure('TIMEOUT')).toContain('did not finish');
  });

  it('never reports a connection failure as "repository not found"', () => {
    // A connection-store lookup can carry status 404; it must speak about the
    // connection, not about the repository name.
    expect(githubAccessFailure('CONNECTION_NOT_FOUND', { status: 404 })).toContain(
      'No active GitHub connection',
    );
    expect(githubAccessFailure('CONNECTION_NOT_USABLE', { status: 404 })).toContain(
      'No active GitHub connection',
    );
    expect(githubAccessFailure('CONNECTION_NOT_FOUND', { status: 404 })).not.toContain('not found');
  });
});

describe('adapter status mapping', () => {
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

  it.each([
    { status: 404, code: 'TOOL_EXECUTION_FAILED', retryable: false },
    { status: 401, code: 'PROVIDER_AUTH', retryable: false },
    { status: 403, code: 'PROVIDER_AUTH', retryable: false },
    { status: 422, code: 'INVALID_TOOL_ARGUMENTS', retryable: false },
    { status: 400, code: 'INVALID_TOOL_ARGUMENTS', retryable: false },
    { status: 429, code: 'RATE_LIMITED', retryable: true },
    { status: 503, code: 'PROVIDER_UNAVAILABLE', retryable: true },
  ])('maps GitHub $status to $code', async ({ status, code, retryable }) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('upstream details that must not leak', { status }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = await new GitHubAdapter().invoke({
      connection,
      credential: { credentialHandle: 'handle', accessToken: 'synthetic-token' },
      toolName: 'repos.get',
      args: { owner: OWNER, repo: REPO },
      traceId: 'trace',
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected failure');
    expect(result.error.code).toBe(code);
    expect(result.error.retryable).toBe(retryable);
    expect(result.error.details).toEqual({ status });
    expect(result.error.message).not.toContain('upstream details');
    // One request per attempt: permanent failures are never retried by the
    // adapter itself, and transient ones are the executor's concern.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

interface ReviewRun {
  reads: string[];
  completions: { tools?: { function: { name: string; parameters: unknown } }[] }[];
  results: { name?: string; state?: string; reason?: string }[];
  answer: string;
}

async function runReview({
  failedReads = {},
  corruptCredential = false,
}: {
  failedReads?: Record<string, number>;
  corruptCredential?: boolean;
}): Promise<ReviewRun> {
  const env = fullProviderTestEnv(makeTestEncryptionKeyHex());
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  for (const provider of Object.values(providers)) vi.stubEnv(provider.env, '');
  vi.stubEnv('POLLINATIONS_API_KEY', '');

  const store = new InMemoryPluginConnectionStore();
  const token = 'synthetic-github-bearer';
  const encrypted = encryptSecret(token, buildTokenAad('access_token', USER_A_ID, 'github'), env);
  await store.upsertConnection({
    ownerId: USER_A_ID,
    provider: 'github',
    providerAccountId: '42',
    providerAccountLabel: 'octo',
    providerAccountEmail: null,
    accountMetadata: {},
    accessTokenEncrypted: corruptCredential
      ? 'v1:deadbeef:broken-envelope'
      : encrypted.envelope,
    refreshTokenEncrypted: null,
    encryptionKeyId: encrypted.keyId,
    grantedScopes: ['offline_access'],
    tokenExpiresAt: null,
    refreshTokenExpiresAt: null,
  });
  setPluginConnectionServiceForTests(createPluginConnectionService({ store, env }));

  const reads: string[] = [];
  const completions: ReviewRun['completions'] = [];
  vi.stubGlobal('fetch', async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === '/auth/v1/user') return Response.json({ id: USER_A_ID });
    if (url.pathname === '/rest/v1/kavora_plugin_connection_events') return new Response(null);
    if (url.origin === 'https://api.github.com') {
      reads.push(url.pathname);
      const status = failedReads[url.pathname];
      if (status) return new Response('Private upstream details', { status });
      if (url.pathname === METADATA_PATH)
        return Response.json({
          name: REPO,
          full_name: FULL_NAME,
          private: false,
          default_branch: 'main',
          description: 'Kavora',
        });
      if (url.pathname === README_PATH)
        return Response.json({
          type: 'file',
          path: 'README.md',
          encoding: 'base64',
          content: Buffer.from('# Kavora').toString('base64'),
        });
      if (url.pathname === CONTENTS_PATH) return Response.json([{ type: 'dir', path: 'src' }]);
      if (url.pathname === ISSUES_PATH)
        return Response.json([{ number: 7, title: 'Flaky test' }]);
      throw new Error(`Unexpected GitHub request: ${url.pathname}`);
    }
    if (url.href === BUILT_IN_LIVE_MODELS_ENDPOINT)
      return Response.json({
        data: [
          { id: 'catalog/plain', category: 'text' },
          { id: 'catalog/with-tools', category: 'text', supported_parameters: ['tools'] },
        ],
      });
    if (url.href === BUILT_IN_LIVE_ENDPOINT) {
      completions.push(JSON.parse(String(init?.body)));
      return new Response(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: 'Review complete.' }, finish_reason: 'stop' }],
        })}\n\ndata: [DONE]\n\n`,
      );
    }
    throw new Error(`Unexpected network request: ${url.href}`);
  });

  const content = githubImprovementPrompt(FULL_NAME);
  const response = await POST(
    new Request('https://kavora.example/api/chat', {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic-session', 'x-kavora-default-live': 'true' },
      body: JSON.stringify({ githubReview: FULL_NAME, messages: [{ role: 'user', content }] }),
    }),
  );
  const stream = await response.text();
  const events: {
    type?: string;
    content?: string;
    name?: string;
    state?: string;
    reason?: string;
  }[] = stream
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)));
  expect(events.at(-1)?.type).toBe('done');
  expect(stream).not.toContain('Private upstream details');
  expect(stream).not.toContain('synthetic-github-bearer');
  const results = events.filter((event) => event.type === 'tool_result');
  const answer = events
    .filter((event) => event.type === 'delta' || event.type === 'text_delta')
    .map((event) => event.content)
    .join('');
  return { reads, completions, results, answer };
}

describe('repository review workflow', () => {
  it('reads areebausaf742-design/kavora- end to end with the trailing hyphen intact', async () => {
    const { reads, completions, results, answer } = await runReview({});
    expect(reads.sort()).toEqual([METADATA_PATH, CONTENTS_PATH, ISSUES_PATH, README_PATH]);
    expect(results.every((event) => event.state === 'succeeded')).toBe(true);
    expect(completions).toHaveLength(1);
    for (const tool of completions[0]?.tools ?? []) {
      expect(tool.function.parameters).toMatchObject({
        properties: { owner: { enum: [OWNER] }, repo: { enum: [REPO] } },
      });
    }
    expect(answer).toBe('Review complete.');
  }, 30_000);

  it('verifies repository access first and stops after one request when it fails', async () => {
    const { reads, completions, results, answer } = await runReview({
      failedReads: { [METADATA_PATH]: 404 },
    });
    // Exactly one GitHub request: the access check. No file, directory, issues
    // or README probe is attempted, and nothing is retried.
    expect(reads).toEqual([METADATA_PATH]);
    expect(completions).toHaveLength(0);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ name: 'github.repos.get', state: 'failed' });
    expect(results[0]?.reason).toBe(
      'GitHub access failed: Repository or path not found. Check the name and the GitHub app’s access.',
    );
    expect(answer).toBe(results[0]?.reason);
  }, 30_000);

  it('reports a broken shared credential once instead of four operations', async () => {
    const { reads, completions, results, answer } = await runReview({ corruptCredential: true });
    expect(reads).toEqual([]);
    expect(completions).toHaveLength(0);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ name: 'github.repos.get', state: 'failed' });
    expect(results[0]?.reason).toContain('reconnect');
    expect(answer).toContain('reconnect');
  }, 30_000);

  it('keeps 401 distinct from "not found" during the access check', async () => {
    const { reads, completions, results, answer } = await runReview({
      failedReads: { [METADATA_PATH]: 401 },
    });
    expect(reads).toEqual([METADATA_PATH]);
    expect(completions).toHaveLength(0);
    expect(results).toHaveLength(1);
    expect(results[0]?.reason).toContain('rejected the stored credential');
    expect(answer).toContain('Reconnect GitHub in Plugins');
  }, 30_000);
});
