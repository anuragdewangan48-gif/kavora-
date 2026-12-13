import type {
  AdapterCredential,
  AdapterInvokeInput,
  PluginAdapterTool,
  PluginProviderAdapter,
  PluginToolInputSchema,
  ProviderId,
  ServerConnectionIdentity,
  StructuredPluginError,
} from '@/server/plugins/contracts';
import { getPluginConnectionService } from '@/server/plugins/connections/service';
import {
  isPluginEncryptionConfigured,
  isPluginPersistenceConfigured,
} from '@/server/plugins/connections';
import { isPluginProviderConfigured } from '@/server/plugins/providers/registry';
import { isVerifiedAuthConfigured } from '@/server/plugins/connections/auth';
import { isServerProvidersEnabled } from '@/lib/ai/rate-limit';
import { registerAdapters } from '@/server/plugins/registry/adapters';
import { scrubSecrets } from '@/server/plugins/runtime/redact';
import { isGitHubRepository } from '@/features/plugins/github-starter';

const OWNER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_RESPONSE_BYTES = 256_000;
/**
 * GitHub repository payloads are projected down to a handful of fields before
 * they reach the model, so their raw response may be read with a larger bound
 * than an unprojected one.
 */
const MAX_PROJECTED_RESPONSE_BYTES = 1_000_000;
const API_BASES = {
  github: 'https://api.github.com',
  supabase: 'https://api.supabase.com',
  linear: 'https://api.linear.app',
  vercel: 'https://api.vercel.com',
  figma: 'https://api.figma.com',
} as const;

type FirstPartyProviderId = keyof typeof API_BASES;

/**
 * Minimal GitHub repository summary handed back to the model.
 *
 * The GitHub REST API returns a very large object per repository (every API
 * URL, permission bit, owner profile, branch metadata and counters). A page of
 * 30 of those easily exceeds the tool output budget and floods the model
 * context, so the adapter projects each repository down to the handful of
 * fields that are actually useful.
 */
export interface GitHubRepoSummary {
  name: string;
  full_name: string;
  private: boolean;
  default_branch: string;
  description: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Upper bound for a single summary field. GitHub caps repository names and
 * descriptions well below this, so truncation only ever trims pathological
 * payloads that would otherwise inflate the tool output.
 */
const MAX_SUMMARY_FIELD_LENGTH = 500;

function boundedText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return scrubSecrets(value).slice(0, MAX_SUMMARY_FIELD_LENGTH);
}

/**
 * Project a single raw GitHub repository onto {@link GitHubRepoSummary}.
 * Missing or mistyped fields fall back to safe, typed defaults so the model
 * never receives an unexpected shape.
 */
export function toGitHubRepoSummary(repo: unknown): GitHubRepoSummary {
  const source = isRecord(repo) ? repo : {};
  return {
    name: boundedText(source.name),
    full_name: boundedText(source.full_name),
    private: source.private === true,
    default_branch: boundedText(source.default_branch),
    description: typeof source.description === 'string' ? boundedText(source.description) : null,
  };
}

/**
 * Project a raw GitHub repository listing (an array of full repository
 * objects) onto the minimal summary records returned to the model. Anything
 * that is not a repository object is dropped rather than forwarded.
 */
export function toGitHubRepoSummaries(payload: unknown): GitHubRepoSummary[] {
  if (!Array.isArray(payload)) return [];
  return payload.filter(isRecord).map(toGitHubRepoSummary);
}

const objectSchema = (
  properties: PluginToolInputSchema['properties'],
  required: readonly string[] = [],
): PluginToolInputSchema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const string = (description: string, maxLength = 200) => ({
  type: 'string' as const,
  description,
  minLength: 1,
  maxLength,
});
/**
 * A repository-relative path may legitimately be empty: `""` and `"/"` both
 * mean the repository root, so the schema must not require a non-empty string.
 */
const pathString = (description: string, maxLength = 200) => ({
  type: 'string' as const,
  description,
  maxLength,
});

const repositorySchema = (extra: PluginToolInputSchema['properties'] = {}) =>
  objectSchema({ owner: string('Repository owner'), repo: string('Repository name'), ...extra }, [
    'owner',
    'repo',
  ]);

function tool(
  providerId: FirstPartyProviderId,
  toolName: string,
  label: string,
  description: string,
  capabilities: PluginAdapterTool['capabilities'],
  inputSchema: PluginToolInputSchema,
): PluginAdapterTool {
  return {
    providerId,
    toolName,
    label,
    description,
    riskClass: 'read',
    requiresApproval: false,
    readOnly: true,
    capabilities,
    inputSchema,
  };
}

const TOOL_CATALOG: Readonly<Record<FirstPartyProviderId, readonly PluginAdapterTool[]>> = {
  github: [
    tool(
      'github',
      'repos.get',
      'Get repository',
      'Use for a known GitHub repository to read its metadata, including its default branch. Requires the repository owner and name; it does not list the user’s repositories or recent activity. Returns only the repository summary: name, full name, private flag, default branch and description.',
      ['repo.read'],
      repositorySchema(),
    ),
    tool(
      'github',
      'files.get',
      'Read repository file',
      'Read a bounded UTF-8 text excerpt from a file on the default branch. Omit path to check for a README and read it if present.',
      ['repo.read'],
      repositorySchema({ path: pathString('Optional file path relative to the repository root') }),
    ),
    tool(
      'github',
      'directories.list',
      'List repository directory',
      'List files and subdirectories on the default branch. Omit path for the repository root. Not recursive.',
      ['repo.read'],
      repositorySchema({
        path: pathString('Optional directory path relative to the repository root'),
      }),
    ),
    tool(
      'github',
      'repos.list',
      'List repositories',
      "List repositories visible to the connected GitHub account. If the user asks for their OWN repositories, do not ask for a username. Call this tool with no parameters to fetch the authenticated user's repositories. An optional owner lists that user's public repositories. Returns at most 30 repositories in one request; do not paginate. Each repository is summarised as name, full name, private flag, default branch and description; no other GitHub metadata is returned.",
      ['repo.read'],
      objectSchema({
        owner: string('Optional GitHub username to list public repositories for'),
        perPage: { type: 'integer', minimum: 1, maximum: 30, default: 30 },
      }),
    ),
    tool(
      'github',
      'issues.list',
      'List issues',
      'Use to inspect the open issues and pull requests returned by GitHub for a known repository. Requires the owner and repository name; returns up to perPage items (default 20, maximum 50), not a complete issue history.',
      ['issues.read'],
      repositorySchema({ perPage: { type: 'integer', minimum: 1, maximum: 50, default: 20 } }),
    ),
    tool(
      'github',
      'code.search',
      'Search code',
      'Use to locate matching code in a known GitHub repository when the user provides a search query. Requires the owner, repository name, and query; returns at most 10 code-search results, not file contents or a full repository audit.',
      ['code.search'],
      objectSchema(
        {
          owner: string('Repository owner'),
          repo: string('Repository name'),
          query: string('Code search query', 200),
        },
        ['owner', 'repo', 'query'],
      ),
    ),
  ],
  supabase: [
    tool(
      'supabase',
      'organizations.list',
      'List organizations',
      'List organizations visible to this Supabase account.',
      ['db.read'],
      objectSchema({}),
    ),
    tool(
      'supabase',
      'projects.list',
      'List projects',
      'List projects visible to this Supabase account.',
      ['db.read'],
      objectSchema({ organizationSlug: string('Optional organization slug') }),
    ),
  ],
  linear: [
    tool(
      'linear',
      'issues.search',
      'Search issues',
      'Search Linear issues by text.',
      ['issues.read'],
      objectSchema(
        {
          query: string('Search query', 200),
          limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 },
        },
        ['query'],
      ),
    ),
  ],
  vercel: [
    tool(
      'vercel',
      'deployments.list',
      'List deployments',
      'List recent deployments for the connected Vercel account.',
      ['deploy.read'],
      objectSchema({
        projectId: string('Optional project identifier'),
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 10 },
      }),
    ),
  ],
  figma: [
    tool(
      'figma',
      'files.get',
      'Get Figma file',
      'Read a Figma file summary and its top-level document structure.',
      ['design.read'],
      objectSchema({ fileKey: string('Figma file key') }, ['fileKey']),
    ),
  ],
};

function safeError(
  providerId: ProviderId,
  code: StructuredPluginError['code'],
  message: string,
  retryable = false,
  status?: number,
): { ok: false; error: StructuredPluginError } {
  return {
    ok: false,
    error: { code, message, providerId, retryable, ...(status ? { details: { status } } : {}) },
  };
}

function argumentString(args: Readonly<Record<string, unknown>>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) {
    throw new TypeError('Invalid tool argument.');
  }
  return value;
}
function optionalString(args: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  return argumentString(args, key);
}
function argumentInt(
  args: Readonly<Record<string, unknown>>,
  key: string,
  fallback: number,
  max: number,
): number {
  const value = args[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max
    ? value
    : fallback;
}

function buildRequest(
  input: AdapterInvokeInput,
  providerId: FirstPartyProviderId,
): { url: URL; method: 'GET' | 'POST'; body?: string; headers: Record<string, string> } {
  const args = input.args;
  const headers: Record<string, string> = { Accept: 'application/json' };
  const token = input.credential.accessToken;
  if (!token) throw new Error('Missing credential.');
  let url: URL;
  let method: 'GET' | 'POST' = 'GET';
  let body: string | undefined;

  switch (providerId) {
    case 'github': {
      headers.Authorization = `Bearer ${token}`;
      headers['X-GitHub-Api-Version'] = '2022-11-28';
      headers['User-Agent'] = 'Kavora-AI';
      if (input.toolName === 'repos.list') {
        const owner = optionalString(args, 'owner');
        url = owner
          ? new URL(`/users/${encodeURIComponent(owner)}/repos`, API_BASES.github)
          : new URL('/user/repos', API_BASES.github);
        url.searchParams.set('per_page', String(argumentInt(args, 'perPage', 30, 30)));
      } else if (input.toolName === 'repos.get') {
        const owner = encodeURIComponent(argumentString(args, 'owner'));
        const repo = encodeURIComponent(argumentString(args, 'repo'));
        url = new URL(`/repos/${owner}/${repo}`, API_BASES.github);
      } else if (input.toolName === 'files.get' || input.toolName === 'directories.list') {
        const repository = `${argumentString(args, 'owner')}/${argumentString(args, 'repo')}`;
        if (!isGitHubRepository(repository)) throw new TypeError('Invalid repository.');
        // The model may send "", "/" or "src/" for the same directory. Strip the
        // cosmetic leading and trailing slashes so they resolve to the root or
        // to the path itself instead of failing the whole call.
        const rawPath = typeof args.path === 'string' ? args.path : undefined;
        const path = rawPath?.trim().replace(/^\/+|\/+$/g, '') || undefined;
        if (path !== undefined && path.length > 200) {
          throw new TypeError('Invalid repository path.');
        }
        const parts = path?.split('/') ?? [];
        // URL normalizes dot segments even when percent encoded. Reject them
        // before constructing a path; never follow a provider's download_url.
        if (parts.some((part) => !part || part === '.' || part === '..' || part.includes('\\'))) {
          throw new TypeError('Invalid repository path.');
        }
        const resource = path
          ? `contents/${parts.map(encodeURIComponent).join('/')}`
          : input.toolName === 'files.get'
            ? 'readme'
            : 'contents';
        url = new URL(`/repos/${repository}/${resource}`, API_BASES.github);
      } else if (input.toolName === 'issues.list') {
        const owner = encodeURIComponent(argumentString(args, 'owner'));
        const repo = encodeURIComponent(argumentString(args, 'repo'));
        url = new URL(`/repos/${owner}/${repo}/issues`, API_BASES.github);
        url.searchParams.set('state', 'open');
        url.searchParams.set('per_page', String(argumentInt(args, 'perPage', 20, 50)));
      } else if (input.toolName === 'code.search') {
        const owner = encodeURIComponent(argumentString(args, 'owner'));
        const repo = encodeURIComponent(argumentString(args, 'repo'));
        url = new URL('/search/code', API_BASES.github);
        url.searchParams.set(
          'q',
          `${argumentString(args, 'query')} repo:${decodeURIComponent(owner)}/${decodeURIComponent(repo)}`,
        );
        url.searchParams.set('per_page', '10');
      } else throw new Error('Unknown tool.');
      break;
    }
    case 'supabase': {
      headers.Authorization = `Bearer ${token}`;
      if (input.toolName === 'organizations.list')
        url = new URL('/v1/organizations', API_BASES.supabase);
      else if (input.toolName === 'projects.list') {
        url = new URL('/v1/projects', API_BASES.supabase);
        const organizationSlug = optionalString(args, 'organizationSlug');
        if (organizationSlug) url.searchParams.set('organization_slug', organizationSlug);
      } else throw new Error('Unknown tool.');
      break;
    }
    case 'linear': {
      headers.Authorization = `Bearer ${token}`;
      headers['Content-Type'] = 'application/json';
      url = new URL('/graphql', API_BASES.linear);
      method = 'POST';
      body = JSON.stringify({
        query:
          'query KavoraIssueSearch($query: String!, $first: Int!) { issueSearch(query: $query, first: $first) { nodes { id identifier title description url state { name } assignee { name } } } }',
        variables: {
          query: argumentString(args, 'query'),
          first: argumentInt(args, 'limit', 10, 25),
        },
      });
      break;
    }
    case 'vercel': {
      headers.Authorization = `Bearer ${token}`;
      url = new URL('/v6/deployments', API_BASES.vercel);
      url.searchParams.set('limit', String(argumentInt(args, 'limit', 10, 20)));
      const projectId = optionalString(args, 'projectId');
      if (projectId) url.searchParams.set('projectId', projectId);
      break;
    }
    case 'figma': {
      headers['X-Figma-Token'] = token;
      const fileKey = encodeURIComponent(argumentString(args, 'fileKey'));
      url = new URL(`/v1/files/${fileKey}`, API_BASES.figma);
      url.searchParams.set('depth', '1');
      break;
    }
  }
  return { url, method, ...(body ? { body } : {}), headers };
}

async function readBoundedJson(
  response: Response,
  maxBytes = MAX_RESPONSE_BYTES,
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new RangeError('Provider response exceeded its size limit.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks));
  return text ? (JSON.parse(text) as unknown) : null;
}

/** Only report an absent README for metadata identifying the requested repository. */
function missingReadmeFinding(payload: unknown, args: AdapterInvokeInput['args']) {
  if (!isRecord(payload)) return null;
  const { name, full_name: fullName, owner } = payload;
  const matches = (value: unknown, expected: string) =>
    typeof value === 'string' && value.toLowerCase() === expected.toLowerCase();
  if (name === undefined && fullName === undefined) return null;
  if (name !== undefined && !matches(name, String(args.repo))) return null;
  if (fullName !== undefined && !matches(fullName, `${args.owner}/${args.repo}`)) return null;
  if (owner !== undefined && (!isRecord(owner) || !matches(owner.login, String(args.owner))))
    return null;
  return { title: 'README not found' };
}

/**
 * Project a raw provider payload onto the minimal shape that is safe to hand
 * to the model. Keep the fields understood by the findings verifier, not
 * GitHub's raw base64, download URLs, user profiles or API links.
 */
function projectToolOutput(toolName: string, payload: unknown): unknown {
  if (toolName === 'repos.list') {
    if (!Array.isArray(payload)) {
      console.warn('GitHub repository listing returned an unexpected payload shape', {
        providerId: 'github',
        toolName,
      });
      return [];
    }
    return toGitHubRepoSummaries(payload);
  }
  if (toolName === 'repos.get') {
    return isRecord(payload) ? toGitHubRepoSummary(payload) : null;
  }
  if (toolName === 'files.get') {
    if (
      !isRecord(payload) ||
      payload.type !== 'file' ||
      payload.encoding !== 'base64' ||
      typeof payload.content !== 'string'
    )
      return null;
    const bytes = Buffer.from(payload.content, 'base64');
    if (bytes.includes(0)) return null;
    // Never send binary data or base64 to the model. The verifier applies its
    // own per-finding and per-turn budgets to the scrubbed excerpt.
    try {
      const text = scrubSecrets(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      return { path: boundedText(payload.path), text: text.slice(0, 4_000) };
    } catch {
      return null;
    }
  }
  if (toolName === 'directories.list') {
    if (!Array.isArray(payload)) return null;
    const entries = payload
      .filter(isRecord)
      .slice(0, 80)
      .map((item) => `${boundedText(item.path ?? item.name)}${item.type === 'dir' ? '/' : ''}`);
    return { title: 'Directory listing', detail: entries.join(', ').slice(0, 4_000) };
  }
  if (toolName === 'issues.list') {
    if (!Array.isArray(payload)) return null;
    if (payload.length === 0) return { title: 'No open issues or pull requests' };
    return payload
      .filter(isRecord)
      .slice(0, 50)
      .map((item) => {
        const number = typeof item.number === 'number' ? ` #${item.number}` : '';
        return {
          title: `${item.pull_request ? 'Pull request' : 'Issue'}${number}: ${boundedText(item.title)}`,
          body: boundedText(item.body),
        };
      });
  }
  return payload;
}

/** Tools whose raw provider payload is reduced before it reaches the model. */
function isProjectedTool(toolName: string): boolean {
  return ['repos.list', 'repos.get', 'files.get', 'directories.list', 'issues.list'].includes(
    toolName,
  );
}

class FirstPartyAdapter implements PluginProviderAdapter {
  readonly providerId: FirstPartyProviderId;

  constructor(providerId: FirstPartyProviderId) {
    this.providerId = providerId;
  }

  isAvailable(): boolean {
    return (
      isServerProvidersEnabled() &&
      isVerifiedAuthConfigured() &&
      isPluginPersistenceConfigured() &&
      isPluginEncryptionConfigured() &&
      isPluginProviderConfigured(this.providerId)
    );
  }

  async listConnections({
    ownerId,
    signal,
  }: {
    ownerId: string;
    signal?: AbortSignal;
  }): Promise<readonly ServerConnectionIdentity[]> {
    if (!OWNER_UUID.test(ownerId) || !this.isAvailable()) return [];
    try {
      const result = await getPluginConnectionService().listConnections(ownerId, {
        provider: this.providerId,
        signal,
      });
      return result.connections
        .filter((row) => row.provider === this.providerId)
        .map((row) => ({
          connectionId: row.id,
          providerId: this.providerId,
          ownerId,
          state:
            row.status === 'connected'
              ? 'connected'
              : row.status === 'expired'
                ? 'expired'
                : row.status === 'revoked'
                  ? 'revoked'
                  : row.status === 'disconnected'
                    ? 'disconnected'
                    : 'error',
          credentialHandle: row.id,
          grantedScopes: row.scopes,
          ...(row.account.label ? { accountLabel: row.account.label } : {}),
          ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
          createdAt: row.connectedAt,
        }));
    } catch {
      return [];
    }
  }

  async verifyConnection({
    connection,
    signal,
  }: {
    connection: ServerConnectionIdentity;
    credential: AdapterCredential;
    signal?: AbortSignal;
  }): Promise<
    { ok: true; grantedScopes: readonly string[] } | { ok: false; error: StructuredPluginError }
  > {
    if (connection.providerId !== this.providerId) {
      return {
        ok: false,
        error: {
          code: 'OWNER_MISMATCH',
          message: 'Connection is not available for this provider.',
          providerId: this.providerId,
          retryable: false,
        },
      };
    }
    const resolved = await resolveCredential(connection, signal);
    return resolved.ok
      ? { ok: true, grantedScopes: connection.grantedScopes }
      : { ok: false, error: resolved.error };
  }

  async discoverTools({
    connection,
  }: {
    connection: ServerConnectionIdentity;
  }): Promise<readonly PluginAdapterTool[]> {
    return connection.providerId === this.providerId ? TOOL_CATALOG[this.providerId] : [];
  }

  async invoke(
    input: AdapterInvokeInput,
  ): Promise<
    | { ok: true; output: { data: unknown; byteLength?: number } }
    | { ok: false; error: StructuredPluginError }
  > {
    if (input.connection.ownerId.length === 0 || input.connection.providerId !== this.providerId) {
      return safeError(
        this.providerId,
        'OWNER_MISMATCH',
        'Connection is not available for this provider.',
      );
    }
    let request: ReturnType<typeof buildRequest>;
    try {
      request = buildRequest(input, this.providerId);
    } catch (error) {
      if (this.providerId === 'github') {
        console.warn('GitHub tool args rejected', {
          tool: input.toolName,
          reason: error instanceof Error ? error.message : 'unknown',
        });
      }
      return safeError(this.providerId, 'INVALID_TOOL_ARGUMENTS', 'Tool arguments are invalid.');
    }
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new DOMException('Timeout', 'TimeoutError')),
      5_000,
    );
    const signal = input.signal
      ? AbortSignal.any([input.signal, controller.signal])
      : controller.signal;
    try {
      const init: RequestInit = {
        method: request.method,
        headers: request.headers,
        ...(request.body ? { body: request.body } : {}),
        signal,
        cache: 'no-store',
        redirect: 'error',
      };
      let response = await fetch(request.url, init);
      const missingReadme =
        this.providerId === 'github' &&
        input.toolName === 'files.get' &&
        input.args.path === undefined &&
        response.status === 404;
      if (missingReadme) {
        // GitHub also returns 404 for inaccessible repositories. The starter's
        // metadata read runs concurrently, and model calls run independently.
        // Confirm access with this exact credential and the same timeout/limits.
        void response.body?.cancel().catch(() => {});
        const metadata = buildRequest({ ...input, toolName: 'repos.get' }, 'github');
        response = await fetch(metadata.url, init);
      }
      if (!response.ok) {
        // Error bodies and request URLs may contain echoed credentials and
        // private repository data. Diagnose with fixed fields only; do not
        // buffer an unbounded upstream error response just for logging.
        void response.body?.cancel().catch(() => {});
        if (this.providerId === 'github') {
          console.error('GitHub API request failed', { status: response.status });
        }
        if (this.providerId === 'github' && response.status === 404) {
          return safeError(
            this.providerId,
            'TOOL_EXECUTION_FAILED',
            'GitHub repository or path not found. Check the name and app permissions.',
            false,
            response.status,
          );
        }
        if (this.providerId === 'github' && (response.status === 400 || response.status === 422)) {
          // GitHub rejected the request itself (malformed parameters, unsupported
          // API version). Retrying or blaming access would both be wrong.
          return safeError(
            this.providerId,
            'INVALID_TOOL_ARGUMENTS',
            'GitHub could not process this request.',
            false,
            response.status,
          );
        }
        if (this.providerId === 'github' && (response.status === 401 || response.status === 403)) {
          if (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0') {
            return safeError(
              this.providerId,
              'RATE_LIMITED',
              'GitHub rate limit reached. Please try again later.',
              true,
            );
          }
          return safeError(
            this.providerId,
            'PROVIDER_AUTH',
            response.status === 401
              ? 'GitHub authentication failed. Please reconnect the GitHub plugin.'
              : 'GitHub denied access. Check the plugin permissions or reconnect GitHub.',
            false,
            response.status,
          );
        }
        return safeError(
          this.providerId,
          response.status === 401
            ? 'PROVIDER_AUTH'
            : response.status === 429
              ? 'RATE_LIMITED'
              : 'PROVIDER_UNAVAILABLE',
          'The provider could not complete this read request.',
          response.status === 429 || response.status >= 500,
          response.status,
        );
      }
      const projected = this.providerId === 'github' && isProjectedTool(input.toolName);
      const raw = await readBoundedJson(
        response,
        projected ? MAX_PROJECTED_RESPONSE_BYTES : MAX_RESPONSE_BYTES,
      );
      const data = missingReadme
        ? missingReadmeFinding(raw, input.args)
        : projected
          ? projectToolOutput(input.toolName, raw)
          : raw;
      if (projected && data === null) {
        return safeError(
          this.providerId,
          'TOOL_EXECUTION_FAILED',
          'GitHub returned no usable data.',
        );
      }
      return {
        ok: true,
        output: { data, byteLength: Buffer.byteLength(JSON.stringify(data ?? null)) },
      };
    } catch (error) {
      if (this.providerId === 'github') {
        console.error('GitHub API request threw an error', {
          cancelled: input.signal?.aborted === true,
          timedOut: controller.signal.aborted,
          oversized: error instanceof RangeError,
        });
      }
      if (input.signal?.aborted)
        return safeError(this.providerId, 'CANCELLED', 'Provider request was cancelled.');
      if (controller.signal.aborted)
        return safeError(this.providerId, 'TIMEOUT', 'Provider request timed out.', true);
      if (error instanceof RangeError)
        return safeError(
          this.providerId,
          'OUTPUT_TOO_LARGE',
          'Provider response exceeded the allowed size.',
        );
      return safeError(
        this.providerId,
        'PROVIDER_UNAVAILABLE',
        'The provider could not be reached.',
        true,
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  async resolveCredential(
    connection: ServerConnectionIdentity,
    signal?: AbortSignal,
  ): Promise<
    { ok: true; credential: AdapterCredential } | { ok: false; error: StructuredPluginError }
  > {
    if (connection.providerId !== this.providerId) {
      return safeError(
        this.providerId,
        'OWNER_MISMATCH',
        'Connection is not available for this provider.',
      );
    }
    return resolveCredential(connection, signal);
  }
}

async function resolveCredential(
  connection: ServerConnectionIdentity,
  signal?: AbortSignal,
): Promise<
  { ok: true; credential: AdapterCredential } | { ok: false; error: StructuredPluginError }
> {
  if (!OWNER_UUID.test(connection.ownerId))
    return safeError(
      connection.providerId,
      'OWNER_MISMATCH',
      'Connection is not available for this owner.',
    );
  try {
    const usable = await getPluginConnectionService().getUsableProviderCredential({
      ownerId: connection.ownerId,
      provider: connection.providerId as FirstPartyProviderId,
      connectionId: connection.connectionId,
      signal,
    });
    return {
      ok: true,
      credential: { credentialHandle: usable.connectionId, accessToken: usable.accessToken },
    };
  } catch {
    return safeError(
      connection.providerId,
      'PROVIDER_AUTH',
      'Connected provider credentials are unavailable.',
    );
  }
}

export class GitHubAdapter extends FirstPartyAdapter {
  constructor() {
    super('github');
  }
}
export class SupabaseAdapter extends FirstPartyAdapter {
  constructor() {
    super('supabase');
  }
}
export class LinearAdapter extends FirstPartyAdapter {
  constructor() {
    super('linear');
  }
}
export class VercelAdapter extends FirstPartyAdapter {
  constructor() {
    super('vercel');
  }
}
export class FigmaAdapter extends FirstPartyAdapter {
  constructor() {
    super('figma');
  }
}

const FIRST_PARTY_ADAPTERS: readonly PluginProviderAdapter[] = [
  new GitHubAdapter(),
  new SupabaseAdapter(),
  new LinearAdapter(),
  new VercelAdapter(),
  new FigmaAdapter(),
];

export function registerFirstPartyAdapters(): void {
  registerAdapters(FIRST_PARTY_ADAPTERS);
}

/** Test-only helper: immutable read-only descriptors for assertions and docs. */
export function firstPartyToolCatalog(
  providerId: FirstPartyProviderId,
): readonly PluginAdapterTool[] {
  return TOOL_CATALOG[providerId];
}
