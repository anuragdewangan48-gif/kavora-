# Security Policy

Kavora is a self-hosted AI workspace that holds OAuth credentials and executes
tool calls against connected services. We take its security — and yours —
seriously. Thank you for helping us improve it responsibly.

## Supported versions

| Version | Status                                     |
| ------- | ------------------------------------------ |
| 0.1.x   | Active development — security fixes here   |

We ship security fixes on `main` and cut patch releases. Please run the most
recent `v0.1.x` tag when self-hosting.

## Reporting a vulnerability

**Please do not report security vulnerabilities through public GitHub issues,
discussions, or pull requests.**

Instead, report privately via [GitHub Security Advisories](https://github.com/areebausaf742-design/kavora-/security/advisories/new)
("Report a vulnerability"). This keeps the details confidential until a fix is
available, and credits you if you'd like.

Include as much of the following as you can:

- Type of issue (e.g. broken ownership check, credential leak, injection, SSRF)
- Full paths of source file(s) related to the issue
- Location of the affected code (tag/branch/commit or direct URL)
- Step-by-step instructions to reproduce the problem
- Proof-of-concept or exploit code (if possible)
- Impact, including how an attacker might exploit it

### What to expect

- **Acknowledgement** within 5 business days.
- **Assessment and a plan** (fix, mitigation, or won't-fix with rationale)
  within 14 business days.
- **Fix and coordinated disclosure.** We'll keep you in the loop, credit you in
  the release notes (unless you prefer anonymity), and publish an advisory when
  the patch ships.

## Scope

In scope:

- The Kavora web application and its API routes (`src/app`, `src/server`)
- The plugin orchestration and **policy layer** — anything that lets a tool
  call run without the required user approval, bypass ownership checks, or
  exceed granted scopes
- OAuth connection handling and credential storage
- The standalone [`@kavora/human-approval-policy`](packages/human-approval-policy)
  library

Out of scope:

- The hosted demo at `kavora-lyart.vercel.app` beyond the application itself
  (e.g. Vercel platform issues — report those to Vercel)
- Automated scanner output without a demonstrated, reproducible impact
- Social engineering, phishing, physical attacks, or denial of service
- Self-hosted deployments that intentionally disable the security controls
  documented in the README and [production runbook](docs/PRODUCTION_RUNBOOK.md)

## Safe harbor

We will not pursue or support action against researchers who act in good faith,
avoid privacy violations and service disruption, and give us reasonable time to
remediate before public disclosure.

## Security design invariants

If you're contributing, these are the properties the codebase must preserve —
and the ones we most want tested:

1. **Policy, not the model, authorizes tool execution.** Model output and tool
   output can never create or broaden an approval
   (`APPROVAL_GRANTOR` is always the authenticated `'user'`).
2. **Ownership is checked before anything else.** A connection that does not
   belong to the requesting owner is indistinguishable from one that does not
   exist.
3. **Risk classification is fail-safe.** Capabilities, name hints, and provider
   annotations can raise a tool's risk class; nothing can lower it below what
   its capabilities imply.
4. **Credentials never reach the client or the model.** Server-held tokens stay
   server-side; BYOK keys are used for a single request and never stored.

See [Architecture](docs/ARCHITECTURE.md) and [plugin orchestration](docs/plugins/ORCHESTRATION.md)
for the full model.

## Deployment security for self-hosters

- Run behind HTTPS (the codebase actively enforces Supabase HTTPS and
  same-origin guards — see `tests/supabase-https-enforcement.test.ts`).
- Set all [required production environment variables](README.md#required-production-environment-variables)
  and run `npm run validate:env` to check your configuration offline.
- Verify Supabase RLS and grants before exposing the deployment (runbook SQL in
  the README).
- Keep your deployment on the latest release tag.
