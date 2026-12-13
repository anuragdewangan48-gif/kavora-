export function isGitHubRepository(value: string): boolean {
  const match = /^[a-z0-9_-]{1,100}\/([a-z0-9_.-]{1,100})$/i.exec(value);
  return !!match && match[1] !== '.' && match[1] !== '..';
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
