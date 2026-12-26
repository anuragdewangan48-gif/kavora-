# Website Studio: To-Do app template and WebContainer dev environment

This document describes what was built, how the pieces fit together, and the
honest limits of the browser-based development environment.

## The To-Do app ("Tasks")

`New project → Tasks — To-Do app` creates a real Studio project
(`index.html`, `styles.css`, `script.js`, `README.md`) — not a mock. It is a
complete to-do application using only the project's own files:

- **Views:** Today, Upcoming (grouped by day), All Tasks, Completed,
  Important, and custom lists (create / rename / delete with confirm).
- **Tasks:** create, edit in a details drawer, delete (with Undo toast),
  complete/reopen, notes, due dates (with Today/Tomorrow quick actions),
  priorities (None/Low/Medium/High, click the flag to cycle), subtasks with
  their own completion state, important star, list assignment.
- **Organisation:** search across title/notes/subtasks, four sort modes,
  drag-to-reorder (plus Alt+↑/↓), per-view counts, today progress ring.
- **Signature completion:** clicking the circle sweeps an accent ring around
  the circle, blooms the fill, draws the tick, pulses, and strikes the title
  through; status, counts, and progress update immediately, and Undo is
  offered. Respects `prefers-reduced-motion`.
- **Keyboard:** `n` new task, `/` search, `1`–`5` views, Space complete,
  Enter edit, `?` opens the shortcut sheet.

### Persistence

The interactive preview is an opaque-origin sandboxed iframe, so the app's
own `localStorage` throws there. Storage therefore resolves in this order:

1. `localStorage` when available (exported standalone HTML, file://, …).
2. The **host storage bridge**: the app posts validated requests
   (`kavora-studio-storage`) to the Studio host, which persists them in the
   real origin's localStorage namespaced by project id
   (`kavora.studio.storage.<projectId>.<key>`). See
   `src/features/website-studio/storage-bridge.ts`.
3. In-memory fallback (session only) if both fail.

Refreshing Studio keeps tasks; exporting the project to standalone HTML keeps
using localStorage in that context.

## Files panel

The explorer now supports the full file lifecycle: open, create (nested
paths allowed), edit in the code editor, **rename**, and **delete** (two-step
confirm). `index.html`, `styles.css`, and `script.js` are marked _core_ and
keep their names, because the preview builder wires them together by name —
renaming one would silently unstyle/unscript the preview. The model still
rejects dangerous paths (absolute, `..`, unknown extensions such as `.exe`
or `.env`).

## Real dev environment (WebContainer)

`New project → Web app (Vite)` creates a genuine Node project
(`package.json` with a `dev` script, `vite.config.ts`, `src/main.ts`, …).
The top-bar **Terminal** button opens a panel backed by
[`@webcontainer/api`](https://webcontainers.io) — a real Node.js runtime in
the browser (`src/features/website-studio/webcontainer-runtime.ts`):

- **Singleton boot lifecycle:** the API is imported lazily and booted once
  (`coep: 'credentialless'`), matching the official docs. Boot failures
  surface as typed errors in the terminal with a retry path.
- **Real filesystem:** the project is mounted as a nested `FileSystemTree`;
  every subsequent edit (code editor, explorer rename/delete, AI commits)
  syncs into the runtime filesystem, so Vite HMR sees file changes.
- **Real processes:** `npm install` runs for real (installs into the
  WebContainer, updates `package.json`/lockfile there); `npm run dev` starts
  the actual dev server; the interactive `jsh` shell backs the command line.
  Output streams into the log; **Stop** kills install/dev/shell processes.
- **Live preview:** the container's `server-ready` event URL replaces the
  static preview iframe. Stopping the server returns to the static preview.

### Cross-origin isolation audit (COOP/COEP)

WebContainers need `SharedArrayBuffer`, i.e. a cross-origin isolated page.
Before this change Kavora already sent `Cross-Origin-Opener-Policy:
same-origin` site-wide but no COEP anywhere. To limit blast radius:

- **`Cross-Origin-Embedder-Policy: credentialless`** is sent **only** for
  `/studio` and `/studio/*` (`next.config.ts`). `credentialless` (rather
  than `require-corp`) keeps cross-origin subresources loadable without
  credentials/CORP headers, so remote images and fonts elsewhere in the page
  keep working, and the sandboxed srcDoc previews (inline styles/scripts,
  `data:` images) are unaffected.
- **Auth is untouched:** sign-in happens on `/sign-in`, which is _not_
  isolated, and COOP `same-origin` was already the site-wide value before
  this change. Studio's own AI calls are same-origin `/api/chat`.
- **CSP allowances are Studio-scoped too** (`src/proxy.ts`): only the
  `/studio` document may load the WebContainer core from `unpkg.com`,
  connect to `*.webcontainer.io`, and frame dev-server previews. Every other
  page keeps the strict nonce policy with no WebContainer origins.
- Boot is guarded at runtime: if the page is not
  `crossOriginIsolated` (old browser, or a host/proxy that strips COEP), the
  terminal reports the exact blocker instead of pretending to run.

### Known limits (stated plainly)

- WebContainer support is Chromium-centric; Safari/Firefox support is
  partial and varies by version. Where it cannot boot, Studio's static
  preview and AI editing continue to work normally.
- The dev-server preview URL is a `*.webcontainer.io` origin framed from
  `/studio`; hosting providers must preserve the scoped COEP header (Vercel
  does via `next.config.ts` headers) or boot will report not-isolated.
- Files changed _inside_ the terminal (e.g. `npm install <pkg>` editing
  `package.json` in the WebContainer) are not automatically written back
  into the Studio project model yet; the runtime filesystem is the source of
  truth while the container lives. Editor/AI edits always flow Studio →
  runtime. Closing the tab discards the container and its `node_modules`.

## AI behaviour

The assistant already received the full project manifest and could edit
multiple files; it now also understands Node projects (`.json`, `.ts`,
`.tsx`, `.jsx` fences are accepted, and the system prompt covers
`package.json`/`npm run dev`). Opening the Files panel or the terminal never
blocks the assistant: all three surfaces read/write the same project state,
and AI commits sync into a booted runtime like any other edit.
