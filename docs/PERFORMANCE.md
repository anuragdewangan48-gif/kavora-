# Performance & Motion

Kavora's chat surface is engineered to stay at display refresh rate while a
response streams, a long thread scrolls, and the shell animates. This document
records the mechanisms and the contracts that keep them intact.

## Rendering pipeline

- **React Compiler (native Rust port).** `next.config.ts` enables
  `reactCompiler` with `experimental.turbopackRustReactCompiler`, so every
  component is auto-memoized inside Turbopack without a Babel pass. Hand-written
  `memo`/`useCallback` on hot paths remain as explicit contracts.
- **RAF-batched stream deltas.** `use-workspace.ts` coalesces SSE delta frames
  per read chunk and commits at most one React update per animation frame.
- **Settled-turn reuse.** `MessageList` caches turn elements keyed by every prop
  (`shouldReuseTurn`), so a streamed frame re-renders only the active turn.
  Pinned by `tests/message-list-streaming-performance.test.tsx`.
- **Chunked streaming Markdown.** `MemoizedMarkdown` splits long streaming
  answers into immutable completed blocks plus one active tail, so only the
  tail is re-parsed per delta.
- **Stable composer callbacks.** `WorkspaceShell` passes `useCallback`-stable
  handlers to the memoized `ComposerDock`; inline arrows would re-render the
  composer on every streamed token.
- **On-demand dialogs.** `CommandPalette` and `ShortcutsDialog` are `React.lazy`
  chunks loaded when first opened, keeping their code out of the initial load.

## Perceived latency (the named wait)

- **The wait is named, not implied.** `/api/chat` writes a `status` frame in the
  same turn as the `: ready` comment, so a silent lane shows
  `Waiting for <model>…` instead of an anonymous sweep. Escalations ride the
  same plan the engine uses for failover: `still-waiting` at
  `plan.firstTokenTargetMs`, `slow` (which offers Stop and retry) at
  `plan.firstTokenMs`. The line clears on the first real chunk, thought block,
  reasoning step or running tool — and PDF and Web Search turns keep their own
  progress copy instead.
- **One indicator per turn.** The wait line sets `data-streaming-indicator` and
  suppresses the optimistic reasoning skeleton while it is live
  (`suppressOptimisticThinking`), so the two can never stack.
- **Latency is traced per turn.** The route logs one credential-free
  `[chat] turn latency` line with `firstContentMs` (time to first content) and
  `totalMs`, so a regression is attributable to the wait or the decode without
  adding a tracing dependency.

## Scrolling (`src/components/chat/scroll-follow.ts`)

- Auto-follow is a **frame-rate-independent exponential glide** (`glideStep`):
  one `scrollTop` write per frame on the conversation region itself. It never
  uses `scrollIntoView`, which scrolls every ancestor and forces full-document
  layout per token.
- **User intent always wins.** An upward wheel tick, touch drag, or
  PageUp/ArrowUp/Home releases the follow immediately — even near the bottom.
  Programmatic scroll echoes are matched against the last written `scrollTop`
  (±2px) so the glide never mistakes its own motion for the user leaving.
  A downward user scroll landing within 24px of the bottom re-locks; beyond
  120px releases; between the two the state is kept (hysteresis).
- Mounts, thread switches, appends, and rewinds pin instantly; only a growing
  tail glides. `prefers-reduced-motion` pins instead of gliding. A
  `ResizeObserver` keeps the view pinned through keyboard/rotation/sidebar
  resizes. Contracts: `tests/message-list-smooth-follow.test.tsx`.

## Layout & paint

- **Offscreen turns skip layout and paint.** `.message-turn` uses
  `content-visibility: auto` with `contain-intrinsic-size: auto 96px`, so a
  thousand-turn thread costs like the turns on screen — streaming, sidebar
  collapse, and window resizes only reflow visible content. The 6px inline
  padding (returned as negative margin) keeps geometry identical while giving
  paint containment room for focus rings. Unsupported browsers render as before.
- **Compositor-only elevation.** The composer's resting/focused shadows are
  pre-rendered on `::before`/`::after` layers and crossfade with `opacity`;
  focus never repaints a blurred shadow per frame.
- **Contained sidebar.** `.desktop-sidebar` has `contain: layout paint style`;
  its fixed-width interior never re-wraps during the width animation.
- **Transform/opacity motion only.** Entrances, menus, dialogs, the thinking
  sweep, and the composer beam animate `transform`/`opacity` exclusively.
  Press feedback (`scale(0.94)`) on icon and composer buttons is compositor-only
  and disabled under `prefers-reduced-motion`.

## Verification

- `npm run typecheck && npm run lint && npm run test && npm run build`.
- Headless Chromium against the production build verified: 160-turn thread
  opens pinned to the latest turn; wheel-up releases without fight-back;
  jump-to-latest is a multi-frame glide; a live 160-delta stream is followed
  with ~100px worst-case lag across ~70 distinct scroll positions and settles
  within 3px of the bottom; palette/shortcuts lazy chunks load; zero console
  errors with the compiler enabled.
