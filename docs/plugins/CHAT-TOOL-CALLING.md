# Chat ↔ plugin tool calling

Spec for the fix that makes an authenticated chat turn actually use the
connections shown as **Connected** on `/plugins`.

Status: implemented on `arena/40a8f2eb-kavora`. Tests live in
`tests/plugins-runtime/{invoke,chat-context}.test.ts`,
`tests/api-chat-plugins.test.ts`, `tests/ai-provider-plugin-tools.test.ts`,
`tests/plugins-ui/turn-picker.test.tsx` and `tests/chat-auth-header.test.tsx`.

---

## 1. Symptom

`/plugins` lists GitHub as `Connected`, but opening the composer's plugin
picker shows:

> Connected plugins could not be loaded. No plugin has been selected for this turn.

Three independent defects produced that state.

| # | Defect | Where |
|---|--------|-------|
| A | The picker had no retry and collapsed every failure (expired session, cold start, timeout) into one message, and it never cancelled a listing that was still in flight. | `src/components/plugins/PluginTurnPicker.tsx` |
| B | The chat client attached the bearer token behind a dead `try/catch`, so a stored-but-unrefreshable session silently became a guest turn with no trace. | `src/hooks/use-workspace.ts` |
| C | Even when plugin context resolved, nothing was ever sent to the model as a tool: `runChatPluginContext` returned a prompt-block string only and no provider request had a `tools` array. | `src/server/plugins/chat.ts`, `src/app/api/chat/route.ts`, `src/lib/ai/*` |

## 2. Invariants

1. **Plugins stay optional.** Guest, BYOK and plugin-irrelevant turns are
   byte-for-byte unchanged: no `tools` array, no extra upstream call.
2. **A model can never widen what is executable.** A model tool call is turned
   into a `ProposedPlan` and re-validated by `buildPlan` (connection belongs to
   the verified owner → tool exists in that connection's discovered tools →
   arguments satisfy the declared JSON Schema → granted scopes → risk/approval).
   The chat path never passes approvals, so only `read` tools can run.
3. **The owner is re-verified for every call.** `runChatPluginToolCall`
   re-runs `requireVerifiedPluginUser`; nothing about the caller is taken from
   the model or the client body.
4. **Tool output is untrusted data.** It reaches the model only inside
   `<untrusted_plugin_context>` / `<plugin_tool_result>` blocks with an
   instruction line, after `extractFindings` → `dedupeFindings` →
   `boundEvidence` → `buildPromptBlock`.
5. **No secret ever reaches a log.** Diagnostics are fixed, credential-free
   counts and contract error codes. No tokens, owner ids, connection ids,
   argument values or provider bodies.
6. **One tool round per turn.** At most 4 model-requested calls are executed,
   then exactly one follow-up request is streamed **without** tools, so the
   model must answer instead of looping.

## 3. Server flow

```
POST /api/chat  (Authorization: Bearer <supabase access token>)
  isSameOriginRequest → chatRateLimiter → validate body
  pluginMayRun = latestUserText && hasBearerAuthorization(request)
  └─ runChatPluginContext(request, latestUserText, signal)
        requireVerifiedPluginUser            (Supabase /auth/v1/user)
        runtime.orchestrate(...)             → promptBlock + discovery snapshot
        analyzeIntent(userMessage)           → tools only on a plugin-relevant turn
        toModelTools(discovery.views)        → read-only tools, ≤ 16, unique names
  log [chat] plugin context { attempted, authenticated, connections, tools, sentToModel }
  createChatStream(modelRequest, { pluginTools, executePluginTool })
        lane request WITH tools
        model answers with tool_calls →
          executePluginTool(call) → runChatPluginToolCall(request, call, signal)
                requireVerifiedPluginUser
                runtime.discover → name → { providerId, connectionId, toolName }
                runtime.invoke({ owner, proposal, signal })   (buildPlan + executePlan)
          results attached to the latest user turn as untrusted data
        one follow-up lane request WITHOUT tools
```

### Function names

`plugin_<provider>_<tool>` with every character outside `[A-Za-z0-9_-]`
replaced by `_`, truncated to 64 characters and de-duplicated with a numeric
suffix. The mapping is recomputed server-side from fresh discovery on every
call; a name the owner no longer has resolves to `UNKNOWN_TOOL`.

### Provider wire shapes

| Lane | Request | Tool call in the stream |
|------|---------|--------------------------|
| OpenAI / Groq / OpenRouter / Token Router / built-in | `tools: [{ type: 'function', function: { name, description, parameters } }]`, `tool_choice: 'auto'` | `choices[0].delta.tool_calls[]` fragments, or `choices[0].message.tool_calls[]` |
| Anthropic | `tools: [{ name, description, input_schema }]` | `content_block_start` (`tool_use`) + `content_block_delta` (`input_json_delta.partial_json`) |
| Gemini | `tools: [{ functionDeclarations: [{ name, description, parameters }] }]`, schema reduced to the fields Gemini's `Schema` proto accepts (no `additionalProperties`, no `default`) | `candidates[0].content.parts[].functionCall` |

If a lane that was sent tools answers `400`, `404` or `422` before any text,
the same lane is retried once **without** tools, so a model or proxy that does
not support function calling degrades to the previous behaviour instead of
failing the turn.

## 4. Diagnostics

| Log | Fields |
|-----|--------|
| `[chat] plugin context` (route, every turn) | `attempted`, `authenticated`, `connections`, `tools`, `sentToModel` |
| `[plugins] chat context` (bridge) | `authenticated`, `connections`, `usableConnections`, `discoveredTools`, `tools`, `promptBlock` |
| `[plugins] chat context skipped` | `authenticated: false`, `reason: 'no-bearer' \| 'providers-disabled'` |
| `[plugins] chat context unavailable` (warn) | `authenticated`, `code` |
| `[plugins] chat tool call` | `authenticated`, `tool` (`provider.tool`), `state`, `findings`, `evidence`, `codes?` |
| `[chat] plugin tool round` (engine) | `requested`, `executed`, `succeeded` |
| `[chat] request auth` (browser) | `state: 'guest' \| 'authenticated' \| 'refresh-failed'` |

## 5. Client

* `sessionAuthorization()` in `src/features/auth/supabase-session.ts` is the one
  place that turns the stored Supabase session into an `Authorization` header.
  `/api/chat` and `/api/tools` both use it. It resolves to
  `{ state, header }` and never throws: a stored session that cannot be
  refreshed yields `header: null` and `state: 'refresh-failed'` instead of
  being swallowed into an indistinguishable guest turn. The chat client keeps
  its synchronous guest check, so an anonymous turn reaches `fetch` without
  yielding.
* `PluginTurnPicker` retries once, owns an `AbortController` (12 s cap, aborted
  on unmount), and reports the actual reason: sign-in for 401, a transient
  failure otherwise. When the listing succeeds it names the connected
  providers and their accounts.
