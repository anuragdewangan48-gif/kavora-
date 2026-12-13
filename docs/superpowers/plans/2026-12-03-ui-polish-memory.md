# UI Polish, Honest Shortcuts, and Memory Redesign — Implementation Plan

> **For agentic workers:** Execute this plan task-by-task, verifying each step's expected output before moving on (see `AGENTS.md`). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Kavora's workspace and Memory page feel hand-made rather than templated, remove keyboard shortcuts a browser silently steals, and give Memory a simple add-first page.

**Architecture:** Existing Next.js 16 App Router client components keep their state logic; only the shortcut registry, the Memory page's markup, and the design-system CSS change. Motion is one token set in `tokens.css` consumed by `shell.css` / `composer.css`. No new dependencies.

**Tech Stack:** Next.js 16.4, React 19.3, Tailwind CSS 4.3, Base UI / Radix via `src/components/ui`, Vitest + Testing Library, Playwright (pixel audit).

**Spec:** `docs/superpowers/specs/2026-12-03-ui-polish-memory-design.md`

## Global Constraints

- No new dependencies in `package.json`.
- `src/components/**` and `src/features/memory/MemoryVault.tsx` must contain no hex colours and no `px|rem|em|ms` literals (design-tokens and studio-cleanup tests enforce this); geometry lives in `src/styles/*.css` through tokens.
- Motion moves `transform` and `opacity` only (colour changes allowed on hover); under `prefers-reduced-motion` everything rests.
- `npm run check` (typecheck, lint, test, build) must exit 0 before the branch is done.

## Review Focus

- A returning user with a saved vault must see their own memories after hydration (no default overwrite).
- Adding a memory with no title must still produce a usable entry.
- Every shortcut shown in the UI must be one the browser lets a page receive.
- The memory list must stay usable at 390px: no horizontal scroll, 44px targets.

---

### Task 1: Remove browser-reserved shortcuts

**Files:**
- Modify: `src/hooks/use-shortcuts.ts`
- Modify: `src/components/layout/WorkspaceShell.tsx`, `Sidebar.tsx`, `CommandPalette.tsx`
- Modify: `src/components/chat/ComposerDock.tsx`, `DictationButton.tsx`
- Test: `tests/power-tools.test.ts`, `tests/integration-workspace.test.tsx`

**Interfaces:**
- Produces: `ShortcutId` = `'command-palette' | 'toggle-sidebar' | 'toggle-workbench' | 'shortcuts-dialog' | 'toggle-extended' | 'stop-generation'`; `SHORTCUT_REGISTRY` has 6 entries; `SHORTCUT_MAP` keys are the same six ids.

- [x] Step 1: Update the two test files (registry length 6, no `Mod+N` / `Mod+,` / `Mod+Shift+M`, reserved combos resolve to `null`).
- [x] Step 2: Run `npx vitest run tests/power-tools.test.ts tests/integration-workspace.test.tsx` — expect FAIL on the new expectations.
- [x] Step 3: Remove the three ids from the registry, matcher, handlers, and every visible hint.
- [x] Step 4: Re-run the two test files — expect PASS; then run the whole suite.
- [x] Step 5: Commit `feat(shortcuts): drop browser-reserved shortcuts`.

### Task 2: Motion tokens and workspace polish

**Files:**
- Modify: `src/styles/tokens.css`, `src/styles/shell.css`, `src/styles/composer.css`
- Test: `tests/design-tokens.test.ts` (extend with the motion-token contract)

**Interfaces:**
- Produces: tokens `--ease-enter`, `--ease-exit`, `--duration-instant`, `--duration-base`, `--duration-slow`, `--duration-enter`, `--stagger` in `tokens.css`.

- [x] Step 1: Add the motion-token test; run it — FAIL.
- [x] Step 2: Add the tokens and the entrance / hover / focus rules.
- [x] Step 3: Run `npx vitest run tests/design-tokens.test.ts tests/shell-design-system.test.tsx tests/composer-premium.test.tsx` — PASS.
- [x] Step 4: Commit `feat(ui): one motion system for the workspace`.

### Task 3: Memory page, add-first

**Files:**
- Modify: `src/features/memory/memory-store.ts` (add `deriveMemoryTitle`)
- Modify: `src/features/memory/MemoryVault.tsx`
- Modify: `src/styles/shell.css`
- Test: `tests/memory-vault.test.tsx`, `tests/claude-audit-studios-cleanup.test.ts`

**Interfaces:**
- Produces: `deriveMemoryTitle(content: string): string` — first meaningful line, stripped of Markdown marks, capped at 60 characters.
- Keeps: `data-testid="vault-sync-status"` with `data-state`; headings `Context Preview`, `Excerpts`; labels `Search memories`, `Test Retrieval Query`; buttons `Add memory` is now a submit button named `Save memory` inside a form labelled `Add memory`.

- [x] Step 1: Write failing tests for `deriveMemoryTitle` and the inline add flow (no dialog click).
- [x] Step 2: Run `npx vitest run tests/memory-vault.test.tsx tests/claude-audit-studios-cleanup.test.ts` — FAIL.
- [x] Step 3: Implement the helper and the new page markup and styles.
- [x] Step 4: Re-run those tests, then the full suite — PASS.
- [x] Step 5: Commit `feat(memory): add-first memory page`.

### Task 4: Pixel audit and fixes

**Files:**
- Create (git-ignored): `.taste-skill/` audit output
- Modify: whichever styles the audit flags

- [x] Step 1: Measure 1440 / 1024 / 768 / 390 in dark and light with Playwright: edges, tap targets, overflow, contrast, entrance timing.
- [x] Step 2: Fix every finding; re-measure.
- [x] Step 3: Commit `fix(ui): pixel audit findings`.

### Task 5: Final verification

- [x] Step 1: `npm run check` exits 0.
- [x] Step 2: Commit any remaining formatting.

## Pixel audit result (Playwright, headless Chromium 158)

24 runs: home, chat, memory x 1440 / 1024 / 768 / 390 x dark / light. Touch
viewports emulate a coarse pointer. Final numbers after the fixes:

| Measure | Result |
| --- | --- |
| Horizontal overflow | 0px at every size |
| Elements outside the viewport | 0 |
| Touch targets under 40px (1024 / 768 / 390) | 0 |
| Touch targets under 24px | 0 |
| Lowest text contrast | 5.05:1 light, 5.10:1 dark (floor 4.5:1) |
| Console errors | 0 |
| Perpetual animations | 0 |
| Welcome entrance | 4 x 520ms, 60ms stagger, cubic-bezier(0.22, 1, 0.36, 1) |
| Composer, welcome to docked | identical box at every size (820 / 704 / 448 / 366px wide) |

Desktop (fine pointer) keeps compact controls of 28-38px by design.

Known issue left open: assistant Markdown tables render as raw pipe text
because `MemoizedMarkdown` uses `react-markdown` without `remark-gfm`.
Fixing it needs one dependency, which the project rules forbid adding
without a decision.
