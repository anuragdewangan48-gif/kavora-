# Testing Kavora

Use Node **24.x** (`nvm use`, exact version in `.nvmrc`) and `npm ci`. No real
provider keys, production database, or hosted project is required for the default
suite. Keep test fixtures synthetic; never copy credentials into snapshots or logs.

## Commands and what they prove

| Command                 | Layer / prerequisites                                                                                                                                                                                                                  |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run typecheck`     | TypeScript, including CLI and database test code; does not execute tests.                                                                                                                                                              |
| `npm run lint`          | ESLint; warnings are reported separately from errors.                                                                                                                                                                                  |
| `npm test`              | All `tests/**/*.test.{ts,tsx}`: pure logic, React/jsdom, mocked route/provider contracts, generated policy cases, and hermetic MCP network tests. **Not** PostgreSQL integration.                                                      |
| `npm run test:oauth`    | Connection crypto, service, provider/route/store contract tests and redirect edge cases. Most persistence is mocked/in-memory here.                                                                                                    |
| `npm run test:mcp`      | Injected-client unit tests **and real TLS/official SDK transport tests**; requires `openssl` in PATH, no external MCP service.                                                                                                         |
| `npm run test:runtime`  | Orchestration, policy, executor contention/cancellation/retry exhaustion, audit outages, redaction, MCP and adapters.                                                                                                                  |
| `npm run test:security` | Focused URL/auth/secret-hygiene, origin/redirect, approval-property, audit and database-harness admission regressions.                                                                                                                 |
| `npm run test:db`       | Actual ordered migrations, RLS/grants/constraints/RPCs and OAuth refresh races on a **dedicated disposable PostgreSQL 17 cluster** (below). Fails if not configured; never silently skips.                                             |
| `npm run validate:env`  | Offline **production** configuration diagnostics, shared with `/api/health`. Loads `.env.local` if present; shell variables take precedence. Never prints values or contacts services. Optional-feature warnings need operator review. |
| `npm run test:answer-quality` | Offline answer-quality dataset, deterministic evaluator, judge parsing, runner, aggregation, and measured-routing tests. Real provider calls require the separately documented `npm run answer-quality -- --live` workflow. |
| `npm run build`         | Production Next.js compilation; requires the core production environment. Use synthetic values in CI, not deployment secrets.                                                                                                          |
| `npm run check`         | Typecheck + lint + default tests + build. Does **not** imply DB/browser/hosted checks ran.                                                                                                                                             |
| `npm run test:e2e`      | The three Playwright scripts (plugins marketplace, chat plugin picker, Pro + Think longer); requires Chromium and an already-running app.                                                                                              |

Focused Vitest commands also accept a file/filter, for example:

```sh
npx vitest run tests/plugins-runtime/execution.test.ts -t 'lease stress'
npx vitest run tests/plugins-runtime/policy-properties.test.ts
```

The approval-property tests use `fast-check`, a fixed seed and shrinking. Preserve
the failing seed/path when adding a regression. Generated cases are not a proof
of all inputs; they complement explicit positive/negative security cases.

## Test architecture and boundaries

```mermaid
flowchart TD
  Unit[Pure policy, schemas, crypto, React] --> Mocked[Routes and adapters with synthetic dependencies]
  Mocked --> Runtime[Executor stress and abort/retry/audit fault injection]
  Runtime --> TLS[Official MCP SDK + production undici fetch/Agent + local TLS fixture]
  Runtime --> SQL[Production connection service/store + test wire bridge + actual PostgreSQL RPCs]
  SQL --> Migrations[All tracked SQL + Supabase-shaped role/auth/vault fixtures]
  Browser[Playwright against running Next app] --> UI[Real UI, mocked plugin API snapshots]
  Browser --> Stream[Real Pro/Think SSE route; optional live model]
  Hosted[Separately authorized staging smoke] --> Platform[Actual Supabase Auth/PostgREST, pg_cron and real OAuth providers]
```

- **Mocked contracts:** the default suite intentionally isolates most provider
  fetches, route authentication, and store serialization. These tests do not prove
  deployed database grants, provider availability, or Supabase Auth behavior.
- **Live answer quality:** the default suite uses scripted generators. Real
  provider answer quality requires the explicit, charge-aware workflow in
  [ANSWER-QUALITY.md](ANSWER-QUALITY.md); it is not implied by a green unit run.
- **MCP transport:** `tests/plugins-runtime/mcp-network.test.ts` generates a short-lived
  certificate, trusts that certificate only in the fixture connection, and exercises
  real TLS sockets, HTTP streams and the official SDK. Its socket-boundary shim
  records the production pinned lookup answer, then routes it to loopback. Tests
  cover rebinding/mixed unsafe DNS answers, mapped/transition IPs, Host/SNI/bearer
  handling, all redirects, off-origin requests, oversized fixed/chunked JSON/SSE,
  deadlines, cancellation and failed-session eviction. TLS verification is never
  disabled. No public DNS/provider service is required.
- **Real SQL:** `vitest.db.config.ts` includes only `tests/db/**/*.integration.ts` and
  disables file parallelism. The harness creates minimal `auth.users`, `auth.uid()`,
  the `vault.secrets`/`vault.decrypted_secrets` platform primitive and platform
  roles; **every Kavora table/function comes from tracked migrations**.
  SQL checks inspect and execute real RLS, ACLs, FKs, indexes, owner-scoped RPCs,
  transaction rollback, simultaneous state consumption/quota and token CAS.
- **Service + SQL:** `oauth-refresh.integration.ts` uses the production connection
  service and PostgREST store with a narrow test-only HTTP-to-SQL bridge. Provider
  responses are simulated; the serialized owner filters and RPCs execute on real
  PostgreSQL. It covers concurrent refresh conflict recovery and a late
  `invalid_grant` not erasing the committed winner, and stale identity verification
  not erasing a refresh or reviving a revocation. The bridge is **not a real
  PostgREST server** and minimal Auth fixtures are **not Supabase Auth**.
- **Browser checks:** marketplace/picker scripts intercept plugin responses and
  OAuth navigation to avoid external credentials. Pro/Think exercises the real
  route and accepts an honest SSE error without a model key. It does not prove
  answer quality or real provider success; `KAVORA_PRO_THINK_EXPECT_DELTA=1` opts
  into requiring live text in an explicitly provisioned environment.
- **Not covered by hermetic CI:** full hosted Auth/PostgREST integration, real
  provider OAuth authorization/refresh/revocation, installed `pg_cron` scheduling,
  backup restoration and multi-instance production load. Use the separately
  authorized [production runbook](PRODUCTION_RUNBOOK.md) for those checks.

## Disposable PostgreSQL setup

**Never use a production/shared cluster, an SSH tunnel to one, or your normal
Supabase local stack.** The harness creates cluster-scoped roles and databases.
Use plain PostgreSQL 17 without `pg_cron` for the tested extension-absent path.
A local database name alone cannot prove the cluster is disposable.

Example with Docker, in a separate terminal (fixture password, not a secret):

```sh
docker run --rm --name kavora-test-postgres \
  -e POSTGRES_DB=kavora_test -e POSTGRES_PASSWORD=local-test-only \
  -p 127.0.0.1:55432:5432 postgres:17
```

Then run, after the cluster is ready:

```sh
export TEST_DATABASE_URL='postgresql://postgres:local-test-only@127.0.0.1:55432/kavora_test'
npm run test:db
```

A disposable native PostgreSQL installation works too. The login must be able to
create roles/databases and `SET ROLE`. Admission accepts only PostgreSQL URLs on
`localhost`, `127.0.0.1`, or `[::1]` with base database `kavora_test` or
`kavora_test_<suffix>`. Query/fragment overrides are rejected (a `host=` query
could otherwise bypass the loopback guard). Missing/unsafe URLs fail before any
connection. Do not put the URL in a tracked file or paste a non-fixture password.

Each integration file gets a random `kavora_test_<uuid>` database. Connections are
closed before dropping it. The base database and cluster roles remain until the
throwaway cluster is removed; a killed test may leave a random test database.
Remove the disposable container to clean those up, not a production database.
The tests never invoke hosted migrations, deploy secrets, or repair migration
history. GitHub Actions' dedicated `database` job runs the same `test:db` command.

## Browser / production build checks

Install Chromium on a machine with access to Playwright's download host:

```sh
npx playwright install --with-deps chromium
npm run build
npm run start -- --hostname 0.0.0.0
# In another terminal:
npm run test:e2e
```

Set `KAVORA_PLAYWRIGHT_BASE_URL` to the running app origin if not
`http://localhost:3000`. `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` can select an
installed system browser. On a proxied workspace, browser code uses same-origin
relative API URLs; never configure it to call the sandbox's localhost. Do not
weaken production CSP/frame protection merely to run tests inside an iframe.
Screenshots and local verification logs belong in ignored `artifacts/`.

## Verification discipline

For route/auth/database/provider changes: write the focused regression first,
observe the intended failure, implement the smallest safe fix, then rerun related
suites. Before integration run all checks applicable to the actual changed tree:

1. `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`.
2. `npm run test:db` for SQL/store/OAuth lifecycle changes (separate required CI job).
3. The relevant Playwright scripts against the built app; report any environment
   download/network limitation instead of calling unrun checks green.
4. A separate branch diff/security review, then verify the **PR head's** complete
   CI checks and mergeability. Local green is not remote CI green.

Record commands, exit codes, counts and limitations. Keep SQL-text/static tests
as cheap regressions, but never cite them as evidence that a migration executed.
Offline readiness/`GET /api/health` reports configuration, not database/provider
reachability or backup recoverability. The legacy security verifier is static by
default; its `--live` read-only probe needs explicit operator approval.
