export function isGitHubRepository(value: string): boolean {
  const match = /^[a-z0-9_-]{1,100}\/([a-z0-9_.-]{1,100})$/i.exec(value);
  return !!match && match[1] !== '.' && match[1] !== '..';
}

/** Clone remotes commonly append `.git`; strip it before validating the slug. */
function stripGitSuffix(repo: string): string {
  return repo.replace(/\.git$/i, '');
}

/**
 * Normalize free-form repository input to a canonical `owner/repo` slug.
 *
 * Accepts the plain slug, a github.com URL (with or without scheme, `www.`,
 * a trailing slash or `.git`), and an scp-like `git@github.com:owner/repo.git`
 * remote. Everything else — other hosts, missing parts, stray characters —
 * returns `undefined` so the caller can show a useful validation message
 * instead of sending a broken name to GitHub.
 *
 * Trailing hyphens are part of real repository names (e.g.
 * `areebausaf742-design/kavora-`) and are never trimmed.
 */
export function normalizeGitHubRepositoryInput(value: string): string | undefined {
  const raw = value.trim();
  if (!raw) return undefined;
  const candidates: string[] = [];
  const scp = /^git@github\.com:([^/\s]+)\/([^/\s]+)$/i.exec(raw);
  if (scp) candidates.push(`${scp[1]}/${stripGitSuffix(scp[2])}`);
  const url =
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+)\/([^/\s?#]+)(?:[/?#][^\s]*)?$/i.exec(raw);
  if (url) candidates.push(`${url[1]}/${stripGitSuffix(url[2])}`);
  const slug = /^([^/\s]+)\/([^/\s]+?)\/?$/.exec(raw);
  if (slug) candidates.push(`${slug[1]}/${stripGitSuffix(slug[2])}`);
  for (const candidate of candidates) {
    if (isGitHubRepository(candidate)) return candidate;
  }
  return undefined;
}

const PREFIX = 'Suggest improvements for the GitHub repository ';
const INSTRUCTIONS =
  '. Use only read-only GitHub tools for this exact repository. Review the repository metadata and relevant existing GitHub issues. ' +
  'Prioritize up to three actionable recommendations about documentation, tests, or maintainability and cite what supports each. ' +
  'If access or evidence is limited, say what you could not verify rather than guessing or reviewing a different repository.';

export function githubImprovementPrompt(repository: string): string {
  return `${PREFIX}${repository}${INSTRUCTIONS}`;
}

export type GitHubRepository = { owner: string; repo: string };

/**
 * Validate the selected slug against the visible turn. Older tabs and retries
 * only retain role/content, so also accept an exact, round-tripped starter.
 * Never infer a review or target from a general mention of GitHub or history.
 */
export function githubStarterRepository(
  message: string,
  selected?: unknown,
): GitHubRepository | undefined {
  if (!message.startsWith(PREFIX)) return undefined;
  if (selected === undefined) selected = message.slice(PREFIX.length, -INSTRUCTIONS.length);
  else if (typeof selected === 'string') {
    // The starter field also accepts a GitHub URL; the stored message always
    // carries the canonical slug, so normalize before comparing the two.
    selected = normalizeGitHubRepositoryInput(selected) ?? selected;
  }
  if (
    typeof selected !== 'string' ||
    !isGitHubRepository(selected) ||
    message !== githubImprovementPrompt(selected)
  ) {
    return undefined;
  }
  const [owner, repo] = selected.split('/');
  return { owner, repo };
}
