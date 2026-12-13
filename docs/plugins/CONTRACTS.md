# Kavora Plugin Contracts

**Status: FROZEN (v1).** Changes require a coordinated update across the provider adapters
(`src/server/plugins/providers/**`, `src/server/plugins/registry/**`), the
orchestrator runtime (`src/server/plugins/runtime/**`) and the chat route
(`src/server/plugins/chat.ts`).

| Layer | File | Importable from |
| --- | --- | --- |
| Frontend-safe vocabulary | `src/features/plugins/contracts.ts` | browser + server |
| Server surfaces | `src/server/plugins/contracts.ts` | server only |

`src/server/plugins/contracts.ts` re-exports the frontend module, so server code
may import everything from the server path. Browser code must import from the
frontend path only — it contains no Node builtins, no secrets, and no adapter
types.

```ts
// Browser
import { PROVIDER_IDS, type PluginConnectionDto } from '@/features/plugins/contracts';

// Server
import type { PluginProviderAdapter } from '@/server/plugins/contracts';
```

---

## 1. Providers

```ts
PROVIDER_IDS = ['github','supabase','linear','notion','vercel','figma','slack','generic-mcp']
type ProviderId
type ProviderTransport = 'direct-api' | 'mcp' | 'hybrid'
type ProviderAuthKind  = 'oauth' | 'api-token' | 'service-connection'
```

Transport is a **per-provider runtime decision**, not an assumption: GitHub and
Supabase use direct official APIs (more reliable and better typed than MCP),
`generic-mcp` always uses MCP, and a provider may use `hybrid`.

Capabilities (`CapabilityId`) are the only vocabulary the router uses to match
intent to tools: `repo.read`, `repo.write`, `code.search`, `issues.read`,
`issues.write`, `pull-request.read`, `pull-request.write`, `db.read`, `db.write`,
`db.migrate`, `deploy.read`, `deploy.write`, `docs.read`, `docs.write`,
`design.read`, `chat.post`.

## 2. Connections

```ts
type PluginConnectionState =
  | 'disconnected' | 'pending' | 'connected' | 'expired' | 'revoked' | 'error';
```

Only `connected` is usable (`USABLE_CONNECTION_STATES`). `PluginConnectionDto`
is the **only** connection shape that may cross the network boundary. It never
contains a token, refresh token, credential handle or raw provider payload.

`ServerConnectionIdentity` (server only) adds `ownerId` and an opaque
`credentialHandle` minted by the adapter. A raw token never appears in a
contract type except `AdapterCredential.accessToken`, which is handed to the
adapter for the duration of one call and must never be logged, traced or shown
to the model.

## 3. Tools, risk and approval

```ts
type ToolRiskClass = 'read' | 'write' | 'destructive';
riskRequiresApproval(risk) // false only for 'read'
```

- `read` — automatically executable: repository inspection, issue listing, table
  reads, deployment status.
- `write` — always requires an explicit user grant: issue creation, pull
  requests, row writes, documentation edits, deployment.
- `destructive` — always requires an explicit user grant: deletions,
  migrations, permission changes, anything irreversible.

Tool descriptors carry `inputSchema` (the JSON Schema subset below) and
`capabilities`. **The model may only reference tools that exist in the registry
for an owner-verified connection.** Unknown tool names, unknown connection ids
and unknown providers are rejected before execution with `UNKNOWN_TOOL`,
`CONNECTION_NOT_FOUND` and `UNKNOWN_PROVIDER`.

### Supported JSON Schema subset

`type` (`string|number|integer|boolean|array|object`), `enum`, `minLength`,
`maxLength`, `pattern`, `minimum`, `maximum`, `items`, `minItems`, `maxItems`,
`properties`, `required`, `additionalProperties`, `default`.

No `$ref`, no `allOf`/`oneOf`, no `format`. This keeps validation linear,
dependency-free and identical on client and server. Violations surface as
`SchemaValidationIssue[]` and are never forwarded to the provider.

## 4. Owner context

```ts
interface PluginOwnerContext { ownerId: string; requestId: string; clientKey?: string }
```

Constructed **only** from the verified `kavora_owner` cookie via `getOwner()`.
The runtime rejects any attempt to widen scope: a connection whose `ownerId`
differs from the request owner yields `OWNER_MISMATCH` (never a silent skip, and
never a fallback to another owner's connection).

## 5. Provider adapter interface

```ts
interface PluginProviderAdapter {
  readonly providerId: ProviderId;
  isAvailable(): boolean;
  verifyConnection(input): Promise<{ok:true; grantedScopes} | {ok:false; error}>;
  listConnections({ ownerId, signal }): Promise<ServerConnectionIdentity[]>;
  discoverTools({ connection, signal, allowCache }): Promise<PluginAdapterTool[]>;
  invoke({ connection, credential, toolName, args, signal, traceId }):
    Promise<{ok:true; output: AdapterInvokeOutput} | {ok:false; error}>;
  dispose?(): Promise<void>;
}
```

Contract rules:

1. **No policy.** The adapter does not check ownership, risk, scopes or
   approvals. The runtime already did, and hands over an owner-verified
   connection identity.
2. **No tokens out.** Neither result type carries a token or raw headers.
3. **No retries inside the adapter.** Retry/backoff/circuit-breaking live in the
   runtime so they are measured and bounded in one place.
4. **Honour `signal`.** Cancellation must abort provider I/O promptly.
5. **Errors are values.** Provider failures return `{ok:false, error}` with a
   `StructuredPluginError`; they never throw for expected failures.
6. **`dispose()` is idempotent.**

Adapters opt in by registering in the runtime's adapter map
(`createPluginRuntime({ adapters })`). Unregistered providers still appear in
`providers()` with `adapterAvailable: false` and produce `ADAPTER_UNAVAILABLE`
if planned.

## 6. Runtime interface

```ts
interface PluginOrchestratorRuntime {
  orchestrate(input: PluginOrchestrateInput): Promise<PluginOrchestrateResult>;
  providers(): readonly PluginProviderDto[];
  connections(input: { ownerId; signal? }): Promise<readonly PluginConnectionSummary[]>;
  shutdown(): Promise<void>;
}
```

`PluginOrchestrateResult` = `{ result: PluginRunResult; events: ExecutionProgressEvent[] }`.

`PluginRunResult` fields:

| Field | Purpose |
| --- | --- |
| `plan` | Inert, inspectable plan (`ExecutionPlanDto`) — no secrets, no reasoning |
| `state` | `completed` \| `partially-completed` \| `failed` \| `cancelled` \| `awaiting-approval` |
| `findings` | Deduplicated, verified findings with evidence ids |
| `evidence` | `EvidenceReference[]`, capped and deduplicated |
| `digest` | Plain-text summary of what ran (for logs/diagnostics) |
| `promptBlock` | Delimited **untrusted data** block for the chat model, optional |
| `errors` | `StructuredPluginError[]` |
| `pendingApprovals` | Steps that need a user grant |
| `timings` | Per-phase milliseconds |

The runtime is inert when nothing matches: it returns
`state: 'completed'`, zero findings, and **no `promptBlock`**, so the chat turn
degrades to normal behaviour.

## 7. Lifecycle states

`planning → discovering → selecting → running → verifying →`
`completed | partially-completed | failed | cancelled`

`awaiting-approval` suspends a run: verification does not start until every
granted step is approved or denied. Terminal states are in
`TERMINAL_EXECUTION_STATES`.

## 8. Progress events

All events extend `ExecutionEventBase { seq, at, traceId }`:

| `type` | Carries |
| --- | --- |
| `lifecycle` | `state`, optional `durationMs`, safe `message` |
| `discovery` | `providerId`, `connectionId`, `toolCount`, `fromCache` |
| `selection` | chosen safe tool labels, `considered` count |
| `step` | `phase`, `stepId`, provider, tool, label, `durationMs`, `attempts`, error |
| `verification` | kept/dropped/duplicate/suspicious counts |
| `approval` | `ApprovalRequirement` |
| `summary` | terminal `state`, counts, `durationMs`, errors |

Events carry **no chain-of-thought** — only phase, provider, safe tool label,
timings and structured errors.

## 9. Errors

`PluginErrorCode` is a closed union (grouped: request/planning, registry,
identity/authorization, execution, MCP, misc). `StructuredPluginError` is
credential-free by construction: `{ code, message, providerId?, toolName?,
stepId?, retryable, details? }` where `details` values are scalars only. Raw
provider bodies, headers, stack traces and tokens never enter an error.

## 10. Approvals

```ts
interface ApprovalGrant {
  stepId: string;
  decision: 'approve' | 'deny';
  grantedBy: 'user';   // the literal, nothing else is accepted
  grantedAt: string;
  note?: string;
}
```

A grant is valid only when: `grantedBy === 'user'`, `stepId` matches a step in
the current plan **that requires approval**, and the grant was supplied by the
authenticated request (not by a tool result or the model). A grant for a
read-only step is rejected (`APPROVAL_INVALID`) — the model may not use approval
to gain anything it did not already have. The model cannot approve its own
operations: there is no code path from tool output or model output into
`ApprovalGrant`.

## 11. Change protocol

1. Open an issue describing the required contract change.
2. Land the change in `src/features/plugins/contracts.ts` and/or
   `src/server/plugins/contracts.ts` **together with** adapter and runtime
   adjustments in the same PR series.
3. Bump `PLUGIN_CONTRACT_VERSION`.
4. Never change a frozen contract silently: additive, optional fields are the
   only non-breaking change.
