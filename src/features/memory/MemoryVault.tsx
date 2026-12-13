"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, ChevronDown, CircleCheck, Loader2, Pin, RotateCcw, Search, Trash2, TriangleAlert } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { chunkDocument, retrieveRelevantChunks, DEFAULT_TOKEN_BUDGET } from "@/lib/context-chunker";
import { estimateMarkdownTokens } from "@/lib/token-estimator";
import {
  addMemory,
  DEFAULT_MEMORIES,
  filterMemories,
  getPinnedTokenTotal,
  loadMemories,
  MEMORY_BUDGET_TOKENS,
  MEMORY_CATEGORIES,
  removeMemory,
  resetMemories,
  saveMemories,
  syncVaultToServerRagWithStatus,
  searchServerHybridRag,
  isServerSyncEnabled,
  type HybridSearchResult,
  togglePinned,
  type MemoryCategory,
  type MemoryItem,
  type VaultSyncState,
} from "./memory-store";

type CategoryFilter = MemoryCategory | "All";

const STUDIO_NAV_LINKS = [
  { href: "/", label: "Workspace" },
  { href: "/memory", label: "Memory" },
  { href: "/settings", label: "Settings" },
] as const;

const RETRIEVAL_BUDGET = DEFAULT_TOKEN_BUDGET;

function formatRelevancePercent(fusedScore: number, vectorScore: number, bm25Score: number): number {
  const signal = Math.max(vectorScore, bm25Score, Math.min(1, fusedScore * 30));
  return Math.max(1, Math.min(99, Math.round(signal * 100)));
}

/** UI states for the vault sync banner. `off` is the local kill switch, not a server answer. */
type SyncUiState = VaultSyncState | "off" | "syncing" | "idle";

interface SyncUiStatus {
  state: SyncUiState;
  message: string;
}

const SYNC_OFF_STATUS: SyncUiStatus = {
  state: "off",
  message: "Server sync is off — memories are saved in this browser only.",
};

const SYNC_IN_FLIGHT_STATUS: SyncUiStatus = {
  state: "syncing",
  message: "Syncing memories to the server…",
};

const SYNC_FAILED_STATUS: SyncUiStatus = {
  state: "sync-failed",
  message: "Server sync failed — memories are saved in this browser only.",
};

const SYNC_BANNER_CLASSES: Record<SyncUiState, string> = {
  synced: "text-success",
  syncing: "text-muted-foreground",
  idle: "text-muted-foreground",
  off: "text-warning",
  "local-only": "text-warning",
  "sync-disabled": "text-warning",
  "rate-limited": "text-warning",
  "persistence-unavailable": "text-warning",
  "sync-failed": "text-warning",
};

export function MemoryVault() {
  // Seed with the deterministic defaults on both server and client so the
  // hydration pass always matches; the user's saved vault is loaded in an
  // effect below (same pattern the rest of the app uses for localStorage
  // state). Reading localStorage during the first render would produce
  // server/client mismatches for returning users and force a full client
  // re-render of the page.
  const [memories, setMemories] = useState<MemoryItem[]>(() =>
    DEFAULT_MEMORIES.map((item) => ({ ...item })),
  );
  const [loaded, setLoaded] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("All");
  const [searchQuery, setSearchQuery] = useState("");
  const [hybridMode, setHybridMode] = useState(false);
  const [hybridResults, setHybridResults] = useState<HybridSearchResult[]>([]);
  const syncQueue = useRef<Promise<unknown>>(Promise.resolve());
  const [syncStatus, setSyncStatus] = useState<SyncUiStatus>({ state: "idle", message: "" });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [retrievalQuery, setRetrievalQuery] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newCategory, setNewCategory] = useState<MemoryCategory>("Architecture");
  const [newContent, setNewContent] = useState("");

  // Before the first sync resolves, the kill switch decides what to show: off means
  // local-only by configuration, on means a sync is already in flight.
  const visibleSyncStatus: SyncUiStatus =
    syncStatus.state === "idle"
      ? isServerSyncEnabled()
        ? SYNC_IN_FLIGHT_STATUS
        : SYNC_OFF_STATUS
      : syncStatus;

  const markSyncing = () => {
    if (isServerSyncEnabled()) setSyncStatus(SYNC_IN_FLIGHT_STATUS);
  };

  // Load the saved vault exactly once, after hydration. Guarded with a ref so
  // StrictMode's double-invoked effects do not clobber a quick first edit
  // with a stale snapshot.
  const loadedRef = useRef(false);
  useEffect(() => {
    if (loadedRef.current) return;
    loadedRef.current = true;
    setMemories(loadMemories());
    setLoaded(true);
  }, []);

  useEffect(() => {
    // Never persist the seeded defaults over a stored vault that has not been
    // loaded yet.
    if (!loaded) return;
    saveMemories(memories);
    if (!isServerSyncEnabled()) return;
    const run = syncQueue.current
      .catch(() => {})
      .then(() => syncVaultToServerRagWithStatus(memories));
    syncQueue.current = run;
    void run
      .then((status) => {
        setSyncStatus({ state: status.state, message: status.message });
      })
      .catch(() => {
        setSyncStatus(SYNC_FAILED_STATUS);
      });
  }, [loaded, memories]);

  useEffect(() => {
    if (!hybridMode || !searchQuery.trim()) return;
    let active = true;
    if (!isServerSyncEnabled()) {
      const local = filterMemories(memories, { query: searchQuery }).slice(0, 100).map((entry) => ({ chunkId: entry.id, title: entry.title, text: entry.content, fusedScore: 0, vectorScore: 0, bm25Score: 0, source: "local" as const }));
      void Promise.resolve().then(() => { if (active) setHybridResults(local); });
      return () => { active = false; };
    }
    void syncQueue.current.catch(() => {}).then(() => searchServerHybridRag(searchQuery, 100)).then((results) => {
      if (active) setHybridResults(results);
    });
    return () => { active = false; };
  }, [hybridMode, searchQuery, memories]);

  const pinnedTotal = getPinnedTokenTotal(memories);
  const pinnedCount = memories.filter((item) => item.pinned).length;
  const budgetPercent = Math.min(
    100,
    Math.round((pinnedTotal / MEMORY_BUDGET_TOKENS) * 100),
  );

  const filtered = useMemo(
    () => filterMemories(memories, { category: categoryFilter, query: searchQuery }),
    [memories, categoryFilter, searchQuery],
  );

  const selectedMemory = useMemo(
    () =>
      memories.find((item) => item.id === selectedId) ??
      filtered[0] ??
      memories[0] ??
      null,
    [memories, selectedId, filtered],
  );

  const selectedChunks = useMemo(
    () => (selectedMemory ? chunkDocument(selectedMemory.content) : []),
    [selectedMemory],
  );

  const retrievalResults = useMemo(
    () =>
      retrievalQuery.trim()
        ? retrieveRelevantChunks(retrievalQuery, memories, {
            topK: 5,
            tokenBudget: RETRIEVAL_BUDGET,
          })
        : [],
    [retrievalQuery, memories],
  );

  const retrievalCost = retrievalResults.reduce(
    (sum, result) => sum + result.chunk.tokenCount,
    0,
  );

  const injectedKeys = useMemo(
    () => new Set(retrievalResults.map((result) => `${result.sourceId}:${result.chunk.id}`)),
    [retrievalResults],
  );

  const handleTogglePin = (id: string) => {
    markSyncing();
    setMemories((previous) => togglePinned(previous, id));
  };

  const handleDelete = (id: string) => {
    markSyncing();
    setMemories((previous) => removeMemory(previous, id));
    if (selectedId === id) setSelectedId(null);
  };

  const handleReset = () => {
    markSyncing();
    const fresh = resetMemories();
    setMemories(fresh);
    setSelectedId(null);
    setRetrievalQuery("");
    setSearchQuery("");
    setCategoryFilter("All");
  };

  const handleCreate = () => {
    const content = newContent.trim();
    if (!content) return;
    markSyncing();
    const next = addMemory(memories, { title: newTitle.trim(), category: newCategory, content });
    setMemories(next);
    setSelectedId(next[next.length - 1].id);
    setNewTitle("");
    setNewContent("");
    setNewCategory("Architecture");
  };

  const newContentTokens = newContent.trim() ? estimateMarkdownTokens(newContent) : 0;

  return (
    <div className="min-h-dvh bg-background text-foreground">
      <main className="kv-feature-page">
        <nav aria-label="Studio navigation" className="kv-feature-nav">
          {STUDIO_NAV_LINKS.map((link) => (
            <Link
              key={link.href}
              href={link.href}
              aria-current={link.href === "/memory" ? "page" : undefined}
            >
              {link.label}
            </Link>
          ))}
        </nav>

        <header className="kv-feature-header">
          <div className="min-w-0">
            <h1
              aria-label="Kavora Memory · Context & Knowledge Vault"
              className="kv-feature-title"
            >
              Memory
            </h1>
            <p className="kv-feature-description">
              Save notes, rules, and reference context to ground future answers.
            </p>
            {visibleSyncStatus.state === "idle" ? null : (
              <p
                role="status"
                aria-live="polite"
                data-testid="vault-sync-status"
                data-state={visibleSyncStatus.state}
                className={`mt-3 flex max-w-2xl items-start gap-1.5 text-xs ${SYNC_BANNER_CLASSES[visibleSyncStatus.state]}`}
              >
                {visibleSyncStatus.state === "synced" ? (
                  <CircleCheck aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                ) : visibleSyncStatus.state === "syncing" ? (
                  <Loader2 aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 animate-spin" />
                ) : (
                  <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                )}
                <span>{visibleSyncStatus.message}</span>
              </p>
            )}
          </div>
          <div className="flex shrink-0 flex-col items-start gap-3 lg:items-end">
            <div aria-label="Active Context Budget" className="flex min-w-56 flex-col gap-1.5">
              <span className="kv-feature-overline">Context budget</span>
              <span className="tabular-nums text-sm text-foreground">
                {pinnedTotal} tokens pinned
              </span>
              <span className="tabular-nums text-xs text-muted-foreground">
                {pinnedCount} active memories · budget {MEMORY_BUDGET_TOKENS} tokens
              </span>
              <span
                role="progressbar"
                aria-label="Pinned token budget used"
                aria-valuenow={budgetPercent}
                aria-valuemin={0}
                aria-valuemax={100}
                className="mt-1 block h-1 w-full overflow-hidden rounded-[var(--radius-sm)] bg-elevated"
              >
                <span
                  className="block h-full rounded-[var(--radius-sm)] bg-accent"
                  style={{ width: `${budgetPercent}%` }}
                />
              </span>
            </div>
            <Button variant="outline" onClick={handleReset}>
              <RotateCcw aria-hidden="true" />
              Reset vault
            </Button>
          </div>
        </header>

        <div className="kv-memory-split">
          <section aria-label="Your memory" className="flex min-w-0 flex-col gap-5">
            <form
              aria-labelledby="add-memory-heading"
              className="kv-feature-card kv-memory-add"
              onSubmit={(event) => {
                event.preventDefault();
                handleCreate();
              }}
            >
              <h2 id="add-memory-heading" className="kv-feature-section-title">
                Add memory
              </h2>
              <div className="flex flex-col gap-2">
                <Label htmlFor="new-memory-title">Title</Label>
                <Input
                  id="new-memory-title"
                  className="h-10"
                  placeholder="Optional — named after the first line"
                  value={newTitle}
                  onChange={(event) => setNewTitle(event.target.value)}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="new-memory-content">Content (Markdown)</Label>
                <Textarea
                  id="new-memory-content"
                  className="min-h-28 resize-none"
                  placeholder="What should Kavora remember?"
                  value={newContent}
                  onChange={(event) => setNewContent(event.target.value)}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Label htmlFor="new-memory-category" className="kv-feature-meta">
                    Category
                  </Label>
                  <select
                    id="new-memory-category"
                    className="kv-select"
                    value={newCategory}
                    onChange={(event) => setNewCategory(event.target.value as MemoryCategory)}
                  >
                    {MEMORY_CATEGORIES.map((category) => (
                      <option key={category} value={category}>
                        {category}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex items-center gap-3">
                  <span className="tabular-nums text-xs text-muted-foreground">
                    {newContentTokens} tokens
                  </span>
                  <Button type="submit" disabled={!newContent.trim()}>
                    Save memory
                  </Button>
                </div>
              </div>
            </form>

            <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--hairline)] pb-3">
              <h2 className="kv-feature-section-title">Your memory</h2>
              <span className="tabular-nums text-xs text-muted-foreground">
                {filtered.length} of {memories.length} entries
              </span>
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="memory-search" className="kv-feature-overline">
                Search memories
              </Label>
              <div className="kv-feature-search">
                <Search aria-hidden="true" />
                <Input
                  id="memory-search"
                  className="h-10 rounded-[var(--radius-sm)] border-[var(--border)] bg-[var(--bg)] text-sm text-foreground placeholder:text-muted-foreground"
                  placeholder="Search memory"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                />
                <Button
                  type="button"
                  variant="ghost"
                  aria-pressed={hybridMode}
                  onClick={() => setHybridMode((value) => !value)}
                  className="kv-search-toggle"
                >
                  Passages
                </Button>
              </div>
            </div>

            <div role="group" aria-label="Filter by category" className="kv-feature-toolbar-group">
              {(["All", ...MEMORY_CATEGORIES] as const).map((category) => (
                <Button
                  key={category}
                  size="sm"
                  variant="ghost"
                  aria-pressed={categoryFilter === category}
                  onClick={() => setCategoryFilter(category)}
                  className={`kv-segment ${
                    categoryFilter === category
                      ? "bg-[var(--elevated)] text-foreground"
                      : "text-muted-foreground"
                  }`}
                >
                  {category}
                </Button>
              ))}
            </div>

            {hybridMode && searchQuery.trim() ? (
              <div aria-label="Memory search results" className="flex flex-col gap-2 border-y border-[var(--hairline)] py-3">
                {hybridResults.filter((result) => memories.some((entry) =>
                  (result.chunkId === entry.id || result.chunkId.startsWith(`${entry.id}:`)) && entry.content.includes(result.text) &&
                  (categoryFilter === "All" || entry.category === categoryFilter)
                )).slice(0, 5).map((result) => (
                  <article key={result.chunkId} className="py-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-sm font-medium">{result.title}</h3>
                      {result.source === "local" ? (
                        <span className="text-xs text-muted-foreground">Match</span>
                      ) : (
                        <span className="rounded-full border border-border bg-elevated px-2 py-0.5 tabular-nums text-xs text-muted-foreground">
                          {formatRelevancePercent(result.fusedScore, result.vectorScore, result.bm25Score)}% match
                        </span>
                      )}
                    </div>
                    <p className="mt-1 whitespace-pre-wrap text-sm text-muted-foreground">{result.text}</p>
                  </article>
                ))}
              </div>
            ) : null}

            {filtered.length === 0 ? (
              <div className="kv-feature-empty">
                <p className="text-sm font-medium text-foreground">No memories match the current filter.</p>
                <p className="kv-feature-meta">
                  Clear the search box or pick another category to see the rest of your vault.
                </p>
              </div>
            ) : (
              <ul className="kv-memory-list">
                {filtered.map((item) => {
                  const isSelected = selectedMemory?.id === item.id;
                  return (
                    <li key={item.id}>
                      <div className="kv-memory-row" data-selected={isSelected}>
                        <button
                          type="button"
                          className="kv-memory-row-select"
                          aria-pressed={isSelected}
                          aria-label={`Memory: ${item.title}`}
                          onClick={() => setSelectedId(item.id)}
                        >
                          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <span className="kv-memory-row-title">{item.title}</span>
                            {item.pinned ? (
                              <span className="kv-feature-overline text-[var(--text)]">Active</span>
                            ) : null}
                          </span>
                          <span className="kv-feature-meta">{item.category}</span>
                          <span className="kv-memory-row-excerpt">{item.content}</span>
                        </button>
                        <div className="kv-memory-row-actions">
                          <Button
                            size="sm"
                            variant={item.pinned ? "secondary" : "outline"}
                            className="kv-memory-pin"
                            data-pinned={item.pinned ? "true" : "false"}
                            aria-pressed={item.pinned}
                            aria-label={
                              item.pinned ? `Unpin ${item.title}` : `Pin ${item.title}`
                            }
                            onClick={() => handleTogglePin(item.id)}
                          >
                            <Pin aria-hidden="true" />
                            {item.pinned ? "Active" : "Pin"}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Delete ${item.title}`}
                            onClick={() => handleDelete(item.id)}
                          >
                            <Trash2 aria-hidden="true" />
                            Delete
                          </Button>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section
            aria-label="Context Preview"
            className="kv-feature-card flex min-w-0 flex-col gap-5"
          >
            <div className="flex flex-col gap-1.5 border-b border-[var(--hairline)] pb-4">
              <h2 className="kv-feature-section-title">Context Preview</h2>
              <span className="sr-only">Live Context Simulator</span>
              <p className="kv-feature-meta">
                Chunk Inspector for the selected memory. Ask a question to preview which passages will be included.
              </p>
            </div>

            {selectedMemory ? (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <h3 className="truncate text-sm font-medium">{selectedMemory.title}</h3>
                  <span className="kv-feature-meta">{selectedMemory.category}</span>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground">
                  <span>{selectedMemory.tokenCount} tokens</span>
                  <span>{selectedChunks.length} passages</span>
                </div>
              </div>
            ) : (
              <p className="kv-feature-meta">
                Select a memory to inspect its passages.
              </p>
            )}

            <div className="flex flex-col gap-2">
              <Label htmlFor="retrieval-query" className="kv-feature-overline">
                Test Retrieval Query
              </Label>
              <Input
                id="retrieval-query"
                className="h-10 rounded-[var(--radius-sm)] border-[var(--border)] bg-[var(--bg)] text-sm text-foreground placeholder:text-muted-foreground"
                placeholder="e.g. How should I style buttons?"
                value={retrievalQuery}
                onChange={(event) => setRetrievalQuery(event.target.value)}
              />
              <p className="tabular-nums text-xs text-muted-foreground">
                Retrieval budget {RETRIEVAL_BUDGET} tokens · top 5 passages
              </p>
            </div>

            {retrievalQuery.trim() ? (
              <div
                aria-label="Retrieval results"
                className="flex flex-col gap-3 border-y border-[var(--hairline)] py-4"
              >
                <div className="flex items-center justify-between gap-3">
                  <h3 className="text-sm font-medium">Injected chunks</h3>
                  <span className="tabular-nums text-sm font-medium">
                    {retrievalCost} tokens
                  </span>
                </div>
                <p className="tabular-nums text-xs text-muted-foreground">
                  Total injected: {retrievalCost} tokens across {retrievalResults.length} passages
                </p>
                {retrievalResults.length === 0 ? (
                  <p className="kv-feature-meta">
                    No matching passages found for this query.
                  </p>
                ) : (
                  <>
                    <ul className="flex flex-col gap-2">
                      {retrievalResults.map((result) => (
                        <li
                          key={`${result.sourceId}-${result.chunk.id}`}
                          className="flex flex-col gap-1 border-l border-[var(--border)] pl-3"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-xs font-medium">
                              {result.sourceTitle} · {result.chunk.heading}
                            </span>
                            <span className="tabular-nums text-xs text-muted-foreground">
                              {result.chunk.tokenCount} tokens
                            </span>
                          </div>
                          <p className="text-sm text-muted-foreground">{result.chunk.content}</p>
                        </li>
                      ))}
                    </ul>
                    <details className="kv-disclosure">
                      <summary>
                        Scoring details
                        <ChevronDown aria-hidden="true" className="size-4 shrink-0" />
                      </summary>
                      <div className="kv-disclosure-body">
                        <ul className="flex flex-col gap-1">
                          {retrievalResults.map((result) => (
                            <li
                              key={`${result.sourceId}-${result.chunk.id}-score`}
                              className="flex items-center justify-between gap-3 text-xs text-muted-foreground"
                            >
                              <span className="min-w-0 truncate">
                                {result.sourceTitle} · {result.chunk.heading}
                              </span>
                              <span className="shrink-0 tabular-nums">
                                score {result.score.toFixed(2)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    </details>
                  </>
                )}
              </div>
            ) : null}

            <div className="flex flex-col gap-3">
              <h3 className="text-sm font-medium">Excerpts</h3>
              {selectedChunks.length === 0 ? (
                <p className="kv-feature-meta">No excerpts to inspect.</p>
              ) : (
                <ol className="flex flex-col gap-3">
                  {selectedChunks.map((chunk) => {
                    const isInjected = selectedMemory
                      ? injectedKeys.has(`${selectedMemory.id}:${chunk.id}`)
                      : false;
                    return (
                      <li
                        key={chunk.id}
                        data-injected={isInjected}
                        className={
                          isInjected
                            ? "flex flex-col gap-2 rounded-[var(--radius-md)] bg-elevated p-4"
                            : "flex flex-col gap-2 rounded-[var(--radius-md)] p-4"
                        }
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-medium">
                            Passage {chunk.index + 1} · {chunk.heading}
                          </span>
                          <span className="flex items-center gap-2 text-xs tabular-nums text-muted-foreground">
                            <span>{chunk.tokenCount} tokens</span>
                            {isInjected ? <span>Injected</span> : null}
                          </span>
                        </div>
                        <p className="whitespace-pre-wrap text-sm text-muted-foreground">
                          {chunk.content}
                        </p>
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>
          </section>
        </div>

        <Link
          href="/"
          className="mt-10 inline-flex min-h-10 items-center gap-1.5 text-sm text-muted-foreground transition hover:text-foreground"
        >
          <ArrowLeft aria-hidden="true" className="size-3.5" />
          Back to Workspace
        </Link>
      </main>
    </div>
  );
}
