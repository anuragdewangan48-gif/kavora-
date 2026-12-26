# Contributing to Kavora

First off — thank you for taking the time to contribute. Kavora is open source
under the [MIT license](./LICENSE), and it gets better because people like you
file issues, fix bugs, and build new integrations.

This guide covers everything from setting up a dev environment to opening a
pull request. If anything here is unclear, please open an issue and we'll
improve the docs.

## Code of Conduct

We follow a standard, welcoming Code of Conduct: be respectful, assume good
faith, and keep discussion focused on the work. Harassment or abusive behavior
is not tolerated in issues, PRs, or discussions.

## Ways to contribute

- **Report bugs** using the bug report template — include steps to reproduce,
  expected vs. actual behavior, and your environment.
- **Suggest features** using the feature request template.
- **Good first issues** are labeled [`good first issue`](https://github.com/areebausaf742-design/kavora-/labels/good%20first%20issue)
  and are a great place to start.
- **Improve docs** — typos, clearer setup steps, and architecture notes all help.
- **Build a provider adapter** — the plugin system is designed to be extended.

## Development setup

Kavora is a Next.js (App Router) + TypeScript app.

### Requirements

- **Node.js 24.x** (see [`.nvmrc`](./.nvmrc); `nvm use` if you have nvm)
- npm
- A Supabase project and provider credentials **only** for the features you
  want to exercise locally

### Steps

```bash
git clone https://github.com/areebausaf742-design/kavora-.git
cd kavora-
npm ci
cp .env.example .env.local
# Fill in the variables you need (see README "Configure environment variables")
npm run dev
```

Open <http://localhost:3000>.

> Not every feature needs credentials. Plain chat works with a single model
> provider key; Web Search needs Tavily; verified accounts and persistence need
> Supabase. See `.env.example` for the full, documented list.

## Project layout

| Path                  | Purpose                                                        |
| --------------------- | -------------------------------------------------------------- |
| `src/app`             | Next.js App Router routes and pages                            |
| `src/server/plugins`  | Plugin orchestration, policy layer, and provider adapters      |
| `src/server/plugins/policy` | The human-in-the-loop approval engine (see below)       |
| `src/features`        | Feature modules (plugins, voice, pillars)                      |
| `src/lib`             | Shared client/server-safe libraries                            |
| `docs`                | Architecture, security, testing, and operations runbooks       |
| `packages/human-approval-policy` | Standalone, framework-free policy library           |

## The policy layer is the heart of Kavora

Kavora's defining property is that **policy — not the model — decides what a
tool call is allowed to do.** Before any proposed step runs, the policy layer
verifies ownership, granted scopes, declared schema, and risk:

- Read-only tools can run automatically.
- Write or destructive steps are suspended as `awaiting-approval` until the
  authenticated user approves that *specific* step.
- Model output and tool output can **never** mint an approval.

If you change anything in `src/server/plugins/policy` (or the standalone
[`packages/human-approval-policy`](../packages/human-approval-policy)), you must
add or update tests that prove these properties still hold. The existing
property-based and unit tests in the package and `tests/` are the contract.

## Branching and commits

- Branch from `main` (or the relevant `arena/*` working branch) with a
  descriptive name: `fix/scope-check-owner-mismatch`, `feat/notion-adapter`.
- Keep commits focused; write messages that explain *why*, not just *what*.
- Run the checks below before pushing.

## Before you open a PR

```bash
npm run typecheck   # TypeScript
npm run lint        # ESLint
npm run test        # Unit / mocked + real TLS MCP contracts
npm run build       # Production build
# or all at once:
npm run check
```

Run the more focused suites when relevant:

```bash
npm run test:db     # Real PostgreSQL (needs TEST_DATABASE_URL)
npm run test:oauth  # OAuth / service / route contracts
npm run test:mcp    # Focused TLS/SDK + MCP tests
```

## Pull requests

- Fill out the PR template: **Summary**, **What changed**, **How I tested it**,
  and **Screenshots** (phone + desktop) when the change affects the UI.
- Link the issue your PR closes (`Closes #123`).
- If the change touches security, auth, or the policy layer, call it out
  explicitly so reviewers give it the attention it needs.
- Keep PRs small and reviewable where possible.

## Adding a provider adapter (good first contribution)

Provider adapters live under `src/server/plugins`. Each adapter declares the
capabilities it supports, the scopes it requests (least privilege), and the
tools it exposes. The policy layer then enforces ownership, scope, and risk for
you — you do not need to re-implement approval.

## Releasing

Releases are tagged `vX.Y.Z` on `main` and published through GitHub Releases.
See the [changelog/release notes](https://github.com/areebausaf742-design/kavora-/releases)
for the current version. Do not publish or re-tag a release without a
maintainer's sign-off.

## Questions?

Open a [Discussion](https://github.com/areebausaf742-design/kavora-/discussions)
or an issue. We're happy to help you get unstuck.

Happy hacking! 🚀
