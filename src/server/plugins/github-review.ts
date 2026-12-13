import type { GitHubRepository } from '@/features/plugins/github-starter';
import type {
  PluginRunResult,
  PluginToolRegistryView,
  StructuredPluginError,
} from '@/server/plugins/contracts';

/** The same narrow allowlist applies before planning, at registration and again at invocation. */
export const GITHUB_REVIEW_READS: readonly string[] = [
  'repos.get',
  'files.get',
  'directories.list',
  'issues.list',
];

export function scopeGitHubTools(
  views: readonly PluginToolRegistryView[],
  repository?: GitHubRepository,
): PluginToolRegistryView[] {
  // Don't grant unrelated plugin turns new access to private file contents.
  if (!repository) {
    return views.map((view) =>
      view.provider.providerId !== 'github'
        ? view
        : {
            ...view,
            tools: view.tools.filter(
              (tool) => !['files.get', 'directories.list'].includes(tool.toolName),
            ),
          },
    );
  }
  return views
    .filter((view) => view.provider.providerId === 'github')
    .map((view) => ({
      ...view,
      tools: view.tools.filter(
        (tool) =>
          tool.readOnly &&
          tool.riskClass === 'read' &&
          !tool.requiresApproval &&
          GITHUB_REVIEW_READS.includes(tool.toolName),
      ),
    }));
}

/** Never surface an exception, upstream body, model arguments or a private URL in progress. */
export function githubAccessFailure(
  code?: string,
  details?: StructuredPluginError['details'],
): string {
  // Connection and session problems are decided by their code first: a
  // connection-store 404 must never borrow GitHub's resource-"not found" text.
  switch (code) {
    case 'UNAUTHENTICATED':
      return 'GitHub access failed: Sign in to Kavora again to use your GitHub connection.';
    case 'CONNECTION_NOT_USABLE':
    case 'CONNECTION_NOT_FOUND':
    case 'NO_CONNECTED_PROVIDER':
      return 'GitHub access failed: No active GitHub connection was found. Reconnect GitHub in Plugins.';
    default:
      break;
  }
  // From here on the status is GitHub's own response for a provider read.
  if (details?.status === 404) {
    return 'GitHub access failed: Repository or path not found. Check the name and the GitHub app’s access.';
  }
  if (details?.status === 401) {
    return 'GitHub access failed: GitHub rejected the stored credential. Reconnect GitHub in Plugins.';
  }
  if (details?.status === 400 || details?.status === 422) {
    return 'GitHub access failed: GitHub could not process this request. Check the repository name and try again.';
  }
  switch (code) {
    case 'INSUFFICIENT_SCOPE':
    case 'PROVIDER_AUTH':
      return 'GitHub access failed: GitHub did not authorize this read. Check repository permissions or reconnect GitHub in Plugins.';
    case 'RATE_LIMITED':
      return 'GitHub access failed: GitHub’s rate limit was reached. Try again later.';
    case 'PROVIDER_UNAVAILABLE':
      return 'GitHub access failed: GitHub is not responding. Try again later.';
    case 'TIMEOUT':
    case 'CANCELLED':
      return 'GitHub access failed: The repository read did not finish. Try again.';
    case 'OUTPUT_TOO_LARGE':
      return 'GitHub access failed: The requested data exceeded the read limit.';
    case 'INVALID_TOOL_ARGUMENTS':
      return 'GitHub access failed: The tool request was invalid for this repository.';
    case 'MODEL_UNAVAILABLE':
      return 'GitHub access failed: No model could complete the review with GitHub tools. Try again or switch models.';
    case 'ADAPTER_UNAVAILABLE':
    case 'UNKNOWN_TOOL':
      return 'GitHub access failed: The required GitHub tools are unavailable. Check your connection in Plugins.';
    default:
      return 'GitHub access failed: The repository could not be read. Check your connection and try again.';
  }
}

/** A rejected step or an inert plan can report “completed” without ever executing a read. */
export function githubReviewError(result: PluginRunResult, toolCount: number): string | undefined {
  const error = result.errors[0];
  if (error) return githubAccessFailure(error.code, error.details);
  if (!toolCount) return githubAccessFailure('NO_CONNECTED_PROVIDER');
  const rejection = result.plan.rejected[0];
  if (rejection) return githubAccessFailure(rejection.code);
  if (
    toolCount !== GITHUB_REVIEW_READS.length ||
    result.plan.steps.length !== GITHUB_REVIEW_READS.length
  ) {
    return githubAccessFailure('UNKNOWN_TOOL');
  }
  if (result.state === 'cancelled') return githubAccessFailure('CANCELLED');
  if (result.state !== 'completed' || !result.findings.length || !result.promptBlock) {
    return githubAccessFailure();
  }
}
