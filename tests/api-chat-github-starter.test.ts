// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/chat/route';
import { githubImprovementPrompt } from '@/features/plugins/github-starter';
import {
  BUILT_IN_LIVE_ENDPOINT,
  BUILT_IN_LIVE_MODELS_ENDPOINT,
  providers,
  resetBuiltInLiveModelCache,
} from '@/lib/ai/provider-client';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';
import type { ChatStreamEvent } from '@/lib/ai/types';
import { buildTokenAad, encryptSecret } from '@/server/plugins/connections/crypto';
import {
  createPluginConnectionService,
  setPluginConnectionServiceForTests,
} from '@/server/plugins/connections/service';
import {
  fullProviderTestEnv,
  InMemoryPluginConnectionStore,
  makeTestEncryptionKeyHex,
  USER_A_ID,
} from './plugins-connections/helpers';

afterEach(() => {
  setPluginConnectionServiceForTests(null);
  resetBuiltInLiveModelCache();
  resetRateLimitStore();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const repo = '/repos/octo/widget-';
const readme = `${repo}/readme`;

async function runReview({
  failedReads,
  requestedFile,
}: {
  failedReads: Record<string, 403 | 404>;
  requestedFile?: string;
}) {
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
    accessTokenEncrypted: encrypted.envelope,
    refreshTokenEncrypted: null,
    encryptionKeyId: encrypted.keyId,
    grantedScopes: ['offline_access'],
    tokenExpiresAt: null,
    refreshTokenExpiresAt: null,
  });
  setPluginConnectionServiceForTests(createPluginConnectionService({ store, env }));

  const reads: { path: string; authorized: boolean; method?: string }[] = [];
  const completions: {
    tools?: { function: { name: string } }[];
    messages: unknown;
    model: string;
  }[] = [];
  vi.stubGlobal('fetch', async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === '/auth/v1/user') return Response.json({ id: USER_A_ID });
    if (url.pathname === '/rest/v1/kavora_plugin_connection_events') return new Response(null);
    if (url.origin === 'https://api.github.com') {
      reads.push({
        path: url.pathname,
        method: init?.method,
        authorized: new Headers(init?.headers).get('authorization') === `Bearer ${token}`,
      });
      const status = failedReads[url.pathname];
      if (status) return new Response(`Private upstream details: ${token}`, { status });
      if (url.pathname === repo)
        return Response.json({
          name: 'widget-',
          full_name: 'octo/widget-',
          description: 'Tiny widgets',
        });
      if (url.pathname === readme) {
        return Response.json({
          type: 'file',
          path: 'README.md',
          encoding: 'base64',
          content: Buffer.from('Install with npm ci').toString('base64'),
        });
      }
      if (url.pathname === `${repo}/contents`)
        return Response.json([{ type: 'dir', path: 'tests' }]);
      if (url.pathname === `${repo}/issues`)
        return Response.json([{ number: 7, title: 'Flaky test' }]);
      throw new Error('Unexpected GitHub request');
    }
    if (url.href === BUILT_IN_LIVE_MODELS_ENDPOINT) {
      return Response.json({
        data: [
          { id: 'catalog/plain', category: 'text' },
          { id: 'catalog/with-tools', category: 'text', supported_parameters: ['tools'] },
        ],
      });
    }
    if (url.href === BUILT_IN_LIVE_ENDPOINT) {
      completions.push(JSON.parse(String(init?.body)));
      const call = {
        index: 0,
        id: 'call_1',
        type: 'function',
        function: {
          name: 'plugin_github_files_get',
          arguments: JSON.stringify({ owner: 'octo', repo: 'widget-', path: requestedFile }),
        },
      };
      const choice =
        requestedFile && completions.length === 1
          ? {
              delta: { content: 'Please paste the README.', tool_calls: [call] },
              finish_reason: 'tool_calls',
            }
          : { delta: { content: 'Add a regression test for issue #7.' }, finish_reason: 'stop' };
      const frame = { choices: [choice] };
      return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`);
    }
    throw new Error('Unexpected network request');
  });

  const githubReview = 'octo/widget-';
  const content = githubImprovementPrompt(githubReview);
  const response = await POST(
    new Request('https://kavora.example/api/chat', {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic-session', 'x-kavora-default-live': 'true' },
      body: JSON.stringify({ githubReview, messages: [{ role: 'user', content }] }),
    }),
  );
  const stream = await response.text();
  const events: ChatStreamEvent[] = stream
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)));
  const results = events.filter((event) => event.type === 'tool_result');
  const answer = events
    .filter((event) => event.type === 'delta' || event.type === 'text_delta')
    .map((event) => event.content)
    .join('');
  expect(events.at(-1)?.type).toBe('done');
  expect(reads.every(({ authorized, method }) => authorized && method === 'GET')).toBe(true);
  const exposed = stream + JSON.stringify(completions);
  expect(exposed).not.toContain(token);
  expect(exposed).not.toContain('Private upstream details');
  expect(stream).not.toContain('Please paste');
  return { reads, completions, results, answer };
}

it('registers only the four repository reads on the GitHub starter and uses the owner’s decrypted token', async () => {
  const { reads, completions, results, answer } = await runReview({
    requestedFile: 'tests/widget.spec.ts',
    failedReads: { [`${repo}/contents/tests/widget.spec.ts`]: 403 },
  });
  expect(completions[0]?.tools?.map((tool) => tool.function.name).sort()).toEqual([
    'plugin_github_directories_list',
    'plugin_github_files_get',
    'plugin_github_issues_list',
    'plugin_github_repos_get',
  ]);
  for (const tool of completions[0]?.tools ?? []) {
    expect(tool.function).toMatchObject({
      parameters: { properties: { owner: { enum: ['octo'] }, repo: { enum: ['widget-'] } } },
    });
  }
  expect(completions[0]?.model).toBe('catalog/with-tools');
  const messages = JSON.stringify(completions[0]?.messages);
  for (const finding of ['Tiny widgets', 'Install with npm ci', 'tests/', 'Flaky test']) {
    expect(messages).toContain(finding);
  }
  expect(reads.map(({ path }) => path).sort()).toEqual([
    repo,
    `${repo}/contents`,
    `${repo}/contents/tests/widget.spec.ts`,
    `${repo}/issues`,
    readme,
  ]);

  // A denied model-requested read must settle in progress and end the turn
  // with the same safe reason, not start a tool-free “please paste” round.
  expect(completions).toHaveLength(1);
  const failed = results.find((event) => event.state === 'failed');
  expect(failed?.reason).toMatch(/^GitHub access failed: .*permissions/);
  expect(answer).toBe(failed?.reason);
});

it('continues the review with metadata, directory and issues when the repository has no README', async () => {
  const { reads, completions, results, answer } = await runReview({
    failedReads: { [readme]: 404 },
  });
  expect(reads.map(({ path }) => path)).toContain(readme);
  expect(results).toContainEqual(
    expect.objectContaining({ name: 'github.files.get', state: 'succeeded' }),
  );
  expect(results.every(({ state }) => state === 'succeeded')).toBe(true);
  expect(completions).toHaveLength(1);
  const messages = JSON.stringify(completions[0].messages);
  for (const finding of ['Tiny widgets', 'README not found', 'tests/', 'Flaky test']) {
    expect(messages).toContain(finding);
  }
  expect(messages).not.toContain('Incomplete steps:');
  expect(answer).toBe('Add a regression test for issue #7.');
});

it('keeps a 404 for an explicitly requested file as a terminal access failure', async () => {
  const { reads, completions, results, answer } = await runReview({
    requestedFile: 'docs/readme',
    failedReads: { [`${repo}/contents/docs/readme`]: 404 },
  });
  expect(reads.map(({ path }) => path)).toContain(`${repo}/contents/docs/readme`);
  expect(completions).toHaveLength(1);
  const file = results.find(({ name }) => name === 'plugin_github_files_get');
  expect(file?.state).toBe('failed');
  expect(file?.reason).toMatch(/^GitHub access failed: .*not found/);
  expect(answer).toBe(file?.reason);
});

it('fails before calling the model when repository access and the README both return 404', async () => {
  const { completions, results, answer } = await runReview({
    failedReads: { [repo]: 404, [readme]: 404 },
  });
  expect(completions).toHaveLength(0);
  const metadata = results.find(({ name }) => name === 'github.repos.get');
  expect(metadata?.state).toBe('failed');
  expect(metadata?.reason).toMatch(/^GitHub access failed: .*not found/);
  expect(answer).toBe(metadata?.reason);
  expect(results).not.toContainEqual(
    expect.objectContaining({ name: 'github.files.get', state: 'succeeded' }),
  );
});
