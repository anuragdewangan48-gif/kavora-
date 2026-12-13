/**
 * Resource extraction and argument binding.
 *
 * Tool arguments come from ONE of two places:
 *  - values the user actually typed (repo slug, issue number, table name, URL), or
 *  - a value bound from a dependency's result at execution time.
 *
 * If a required argument cannot be sourced, Kavora asks the user instead of
 * guessing. Guessing a repository is how a tool inspects the wrong codebase, so
 * ambiguity is a first-class outcome (`needsClarification`), not a fallback.
 */
import type { PluginAdapterTool, PluginJsonSchema } from '@/server/plugins/contracts';

export interface ResourceHints {
  owner?: string;
  repo?: string;
  /** `owner/repo` combined form. */
  slug?: string;
  issueNumber?: number;
  pullRequestNumber?: number;
  table?: string;
  path?: string;
  branch?: string;
  url?: string;
  project?: string;
  /** Identifier in backticks, useful for tables/columns/keys. */
  identifier?: string;
  /** Issue/document title the user typed (quoted or after "titled"). */
  title?: string;
  /** Free-text body the user typed (quoted block or after a colon). */
  body?: string;
  /** Explicit search query the user typed in quotes. */
  query?: string;
  /** Explicitly named provider, e.g. "my work GitHub account". */
  accountLabel?: string;
}

const GITHUB_URL = /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})/;
// A word boundary would backtrack past a valid trailing hyphen in `owner/repo-.`.
const SLUG = /\b([A-Za-z0-9][A-Za-z0-9_.-]{0,99})\/([A-Za-z0-9][A-Za-z0-9_.-]{0,99})(?<!\.)(?![\w-])/;
const ISSUE_NUMBER = /(?:issue|#)\s*#?(\d{1,9})\b/i;
const PR_NUMBER = /\b(?:pr|pull request|pull|merge request)\s*#?(\d{1,9})\b/i;
const TABLE = /\b(?:table|relation|from)\s+`?([A-Za-z_][A-Za-z0-9_.]{0,63})`?/i;
const BACKTICK = /`([A-Za-z0-9_./-]{1,120})`/;
const FILE_PATH = /\b((?:[\w.-]+\/){1,10}[\w.-]+\.(?:ts|tsx|js|jsx|py|go|rs|java|rb|sql|json|yml|yaml|md))\b/;
const TITLED = /\btitle[ds]?\s*[:=]?\s*["'\u201c\u2018]([^"'\u201d\u2019]{1,200})["'\u201d\u2019]/i;
const TITLED_BARE = /\btitle[ds]?\s*[:=]?\s+([^,.;\n]{2,120})/i;
const QUOTED = /["'\u201c\u2018]([^"'\u201d\u2019]{2,200})["'\u201d\u2019]/;
const BACKTICK_BODY = /```([\s\S]{1,2000})```/;

function quotedValues(text: string): string[] {
  const values: string[] = [];
  for (const match of text.matchAll(new RegExp(QUOTED.source, 'g'))) {
    const value = match[1]?.trim();
    if (value) values.push(value);
  }
  return values;
}

/** Files/paths that are never a repo slug even if they look like `a/b`. */
const NON_SLUG_SUFFIXES = /\.(?:ts|tsx|js|jsx|py|go|rs|java|rb|sql|json|yml|yaml|md|css|html)$/i;
const NON_SLUG_OWNERS = new Set(['http', 'https', 'www', 'api', 'docs', 'notion', 'linear', 'figma']);

/** Extract the resource references the user actually typed. */
export function extractResourceHints(text: string): ResourceHints {
  const hints: ResourceHints = {};
  const source = typeof text === 'string' ? text : '';

  const ghUrl = GITHUB_URL.exec(source);
  if (ghUrl) {
    hints.owner = ghUrl[1];
    hints.repo = ghUrl[2].replace(/\.git$/, '');
    hints.slug = `${hints.owner}/${hints.repo}`;
    hints.url = ghUrl[0];
  }

  if (!hints.slug) {
    for (const match of source.matchAll(new RegExp(SLUG.source, 'g'))) {
      const owner = match[1];
      const repo = match[2];
      const start = match.index ?? 0;
      const end = start + match[0].length;
      // A match that is part of a longer path ("src/lib" inside
      // "src/lib/ai/engine.ts") is a file path, never a repository slug.
      if (source[end] === '/' || (start > 0 && source[start - 1] === '/')) continue;
      if (NON_SLUG_OWNERS.has(owner.toLowerCase())) continue;
      if (NON_SLUG_SUFFIXES.test(repo) || NON_SLUG_SUFFIXES.test(owner)) continue;
      hints.owner = owner;
      hints.repo = repo;
      hints.slug = `${owner}/${repo}`;
      break;
    }
  }

  const pr = PR_NUMBER.exec(source);
  if (pr) hints.pullRequestNumber = Number(pr[1]);
  const issue = ISSUE_NUMBER.exec(source);
  if (issue) {
    const value = Number(issue[1]);
    if (hints.pullRequestNumber === value) {
      // "#12" after the word issue and before "PR 12" — keep them separate.
    } else if (hints.pullRequestNumber === undefined) {
      hints.issueNumber = value;
    }
  }

  const table = TABLE.exec(source);
  if (table) hints.table = table[1];

  const path = FILE_PATH.exec(source);
  if (path) hints.path = path[1];

  const backtick = BACKTICK.exec(source);
  if (backtick && !hints.path) hints.identifier = backtick[1];

  const branch = /\b(?:branch|on)\s+`?([A-Za-z0-9._\/-]{1,100})`?/i.exec(source);
  if (branch && !NON_SLUG_SUFFIXES.test(branch[1])) hints.branch = branch[1];

  const block = BACKTICK_BODY.exec(source);
  if (block) hints.body = block[1].trim();

  const titled = TITLED.exec(source) ?? TITLED_BARE.exec(source);
  const quoted = quotedValues(source);
  const title = titled?.[1]?.trim() ?? (hints.slug ? quoted[0] : undefined);
  if (title) hints.title = title;
  // A quoted string that is not the title and not a repo slug is treated as the
  // search query the user asked for.
  if (quoted.length > 0 && quoted[0] !== title && !hints.slug) hints.query = quoted[0];

  return hints;
}

/** Which resource a parameter name refers to. */
export type ResourceKind =
  | 'owner'
  | 'repo'
  | 'slug'
  | 'issueNumber'
  | 'pullRequestNumber'
  | 'table'
  | 'path'
  | 'branch'
  | 'url'
  | 'project'
  | 'identifier'
  | 'query'
  | 'title'
  | 'body'
  | 'unknown';

const PARAM_KINDS: readonly { pattern: RegExp; kind: ResourceKind }[] = [
  { pattern: /^(owner|org|organization|login|user|username)$/i, kind: 'owner' },
  { pattern: /^(repo|repository|repo_name|reponame|project_name)$/i, kind: 'repo' },
  { pattern: /^(slug|full_name|fullname|repository_full_name)$/i, kind: 'slug' },
  { pattern: /(pull_request|pullrequest|pr)[_-]?(number|id|no)$/i, kind: 'pullRequestNumber' },
  { pattern: /^(pull_request|pr|pullrequest)$/i, kind: 'pullRequestNumber' },
  { pattern: /(issue)[_-]?(number|id|no)$/i, kind: 'issueNumber' },
  { pattern: /^(issue|issue_number)$/i, kind: 'issueNumber' },
  { pattern: /^(table|table_name|relation|collection)$/i, kind: 'table' },
  { pattern: /^(path|file|file_path|filename|filepath|source)$/i, kind: 'path' },
  { pattern: /^(branch|ref|head|sha)$/i, kind: 'branch' },
  { pattern: /^(url|link|href)$/i, kind: 'url' },
  { pattern: /^(project|project_id|project_ref|workspace|workspace_id|database)$/i, kind: 'project' },
  { pattern: /^(id|key|identifier|name|resource_id|record_id)$/i, kind: 'identifier' },
  { pattern: /^(query|q|search|term|keywords)$/i, kind: 'query' },
  { pattern: /^(title|subject|headline|summary)$/i, kind: 'title' },
  { pattern: /^(body|description|content|text|message|comment)$/i, kind: 'body' },
];

export function resourceKindFor(param: string): ResourceKind {
  for (const entry of PARAM_KINDS) if (entry.pattern.test(param)) return entry.kind;
  return 'unknown';
}

/** Human noun for a clarification question. */
const KIND_NOUNS: Record<ResourceKind, string> = {
  owner: 'organization or owner',
  repo: 'repository',
  slug: 'repository (owner/name)',
  issueNumber: 'issue number',
  pullRequestNumber: 'pull request number',
  table: 'table',
  path: 'file path',
  branch: 'branch',
  url: 'URL',
  project: 'project',
  identifier: 'identifier',
  query: 'search query',
  title: 'title',
  body: 'body text',
  unknown: 'value',
};

export interface BindResult {
  args: Record<string, unknown>;
  /** Required parameters that could not be sourced. */
  missing: { param: string; kind: ResourceKind }[];
}

/**
 * Fill a tool's required scalar parameters from user-typed hints.
 *
 * Optional parameters are never invented. Enum parameters fall back to the first
 * allowed value only when the parameter is optional — a required enum with no
 * explicit value is reported as missing, because picking a write mode for the
 * user would change the operation's semantics.
 */
export function bindResourceArgs(
  tool: PluginAdapterTool,
  hints: ResourceHints,
  intentTerms: readonly string[],
): BindResult {
  const schema = tool.inputSchema;
  const required = new Set(schema.required ?? []);
  const args: Record<string, unknown> = {};
  const missing: { param: string; kind: ResourceKind }[] = [];

  for (const [param, propertySchema] of Object.entries(schema.properties ?? {})) {
    const kind = resourceKindFor(param);
    const fromHints = valueFromHints(kind, hints);
    const fallback = kind === 'query' ? intentTerms.slice(0, 8).join(' ') : undefined;
    const value = fromHints ?? fallback ?? defaultFor(propertySchema);

    if (value !== undefined) {
      if (propertySchema.type === 'array') {
        args[param] = Array.isArray(value) ? value : [value];
      } else if (propertySchema.type === 'integer' || propertySchema.type === 'number') {
        const numeric = typeof value === 'number' ? value : Number(value);
        if (Number.isFinite(numeric)) args[param] = numeric;
        else if (required.has(param)) missing.push({ param, kind });
      } else if (propertySchema.type === 'boolean') {
        if (typeof value === 'boolean') args[param] = value;
      } else {
        args[param] = String(value);
      }
      continue;
    }

    if (required.has(param)) missing.push({ param, kind });
  }

  return { args, missing };
}

function valueFromHints(kind: ResourceKind, hints: ResourceHints): unknown {
  switch (kind) {
    case 'owner':
      return hints.owner;
    case 'repo':
      return hints.repo;
    case 'slug':
      return hints.slug;
    case 'issueNumber':
      return hints.issueNumber;
    case 'pullRequestNumber':
      return hints.pullRequestNumber;
    case 'table':
      return hints.table ?? hints.identifier;
    case 'path':
      return hints.path;
    case 'branch':
      return hints.branch;
    case 'url':
      return hints.url;
    case 'project':
      return hints.project;
    case 'identifier':
      return hints.identifier;
    case 'title':
      return hints.title;
    case 'body':
      return hints.body;
    case 'query':
      return hints.query;
    default:
      return undefined;
  }
}

function defaultFor(schema: PluginJsonSchema): unknown {
  if (schema.default !== undefined) return schema.default;
  // An optional enum with a declared default value is safe to pre-fill.
  if (schema.type === 'boolean') return undefined;
  return undefined;
}

/** Build a single, specific question naming what is missing. */
export function clarificationQuestion(
  providerLabel: string,
  missing: readonly { kind: ResourceKind }[],
  kindOfOperation: 'read' | 'write',
): string | undefined {
  if (missing.length === 0) return undefined;
  const kinds = [...new Set(missing.map((entry) => entry.kind))];
  const named = kinds.map((kind) => KIND_NOUNS[kind]).filter(Boolean);
  if (named.length === 0) return undefined;
  const list =
    named.length === 1
      ? named[0]
      : `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`;
  return `Which ${list} should I use in ${providerLabel}? ${
    kindOfOperation === 'read'
      ? 'I did not inspect anything yet.'
      : 'Nothing was changed.'
  }`;
}
