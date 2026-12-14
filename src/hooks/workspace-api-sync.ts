import type { Message, Thread, WorkspaceSnapshot } from '@/types/workspace';

// The database assigns its own IDs and only supports appending turns. Keep the
// correspondence beside the instant workspace cache, including across reloads.
const KEY = 'kavora.workspace.api-sync.v1';
type ThreadLink = {
  remoteId: string;
  version: number;
  metadata: string;
  messages: string[];
  messageIds?: string[];
};
/**
 * Links persisted by earlier builds also carried artifact maps for the removed
 * Artifact feature. Reads ignore them and writes never recreate them, so old
 * storage keys keep loading without throwing.
 */
type Links = {
  threads: Record<string, ThreadLink>;
  cleanup: string[];
};
type RemoteThread = Thread & { version: number };
type RemoteMessage = Message & { artifactId?: string | null; sequence: number };
type Page<T> = { items: T[]; nextCursor: string | null };
type Detail = {
  thread: RemoteThread;
  messages: RemoteMessage[];
  /** Tolerated for older backends; never read. */
  artifacts?: unknown[];
};

const syncableStatus = (status: Message['status']): 'complete' | 'streaming' | 'stopped' =>
  status === 'error' ? 'stopped' : (status ?? 'complete');
const metadata = (t: Thread) => JSON.stringify([t.title, t.group, t.modelId]);
const fingerprint = (m: Message) =>
  JSON.stringify([
    m.role,
    m.content,
    m.thoughts ?? [],
    syncableStatus(m.status),
    m.thought ?? '',
    m.thoughtMs ?? null,
  ]);
// Browsers cap the aggregate keepalive request body to 64 KiB. Leave room for
// other requests in flight, and fall back to an ordinary fetch for larger turns.
const KEEPALIVE_BODY_LIMIT = 60_000;
const safeKeepalive = (body: string | undefined): boolean =>
  body === undefined || new TextEncoder().encode(body).byteLength <= KEEPALIVE_BODY_LIMIT;
export type WorkspaceSyncError = Error & {
  status?: number;
  code: string;
  endpoint: string;
  operation: string;
  threadVersion?: number;
  durationMs: number;
  transient: boolean;
};

const request = async <T>(url: string, init?: RequestInit, keepalive = false): Promise<T> => {
  const startedAt = performance.now();
  const body = typeof init?.body === 'string' ? init.body : undefined;
  const method = init?.method ?? 'GET';
  let threadVersion: number | undefined;
  if (body) {
    try {
      const parsed = JSON.parse(body) as { expectedVersion?: unknown };
      if (typeof parsed.expectedVersion === 'number') threadVersion = parsed.expectedVersion;
    } catch {
      // Request bodies are generated internally; diagnostics must never include them.
    }
  }
  const endpoint = new URL(
    url,
    typeof location === 'undefined' ? 'https://kavora.invalid' : location.href,
  ).pathname;
  const failure = (code: string, status?: number, transient = false, cause?: unknown) => {
    const error = new Error(
      status
        ? `Workspace database unavailable: ${status}`
        : `Workspace persistence request failed (${code}).`,
      { cause },
    ) as WorkspaceSyncError;
    Object.assign(error, {
      code,
      status,
      endpoint,
      operation: method.toUpperCase(),
      threadVersion,
      durationMs: Math.round(performance.now() - startedAt),
      transient,
    });
    return error;
  };
  let response: Response;
  try {
    response = await fetch(url, {
      credentials: 'include',
      ...init,
      ...(keepalive && safeKeepalive(body) ? { keepalive: true } : {}),
    });
  } catch (cause) {
    const aborted = cause instanceof DOMException && cause.name === 'AbortError';
    throw failure(aborted ? 'ABORTED' : 'NETWORK_ERROR', undefined, !aborted, cause);
  }
  if (!response.ok) {
    let code = `HTTP_${response.status}`;
    try {
      const payload = (await response.clone().json()) as { error?: { code?: unknown } };
      if (typeof payload.error?.code === 'string') code = payload.error.code;
    } catch {
      // Status remains sufficient when the server returned a non-JSON response.
    }
    const transient =
      response.status === 408 ||
      response.status === 425 ||
      response.status === 429 ||
      response.status >= 500;
    throw failure(code, response.status, transient);
  }
  try {
    return (await response.json()) as T;
  } catch (cause) {
    // A malformed/lost response is uncertain for writes. Callers reconcile
    // append-only mutations with a fresh detail read before attempting again.
    throw failure('INVALID_RESPONSE', response.status, method !== 'GET', cause);
  }
};
const write = <T>(url: string, method: string, body: unknown, keepalive = false): Promise<T> =>
  request<T>(
    url,
    {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    keepalive,
  );
const urlFor = (id: string) => `/api/threads/${encodeURIComponent(id)}`;
const messageInput = (m: Message) => ({
  role: m.role,
  content: m.content,
  thoughts: (m.thoughts ?? []).slice(0, 32),
  status: syncableStatus(m.status),
  ...(m.thought ? { thought: m.thought } : {}),
  ...(m.thoughtMs === undefined ? {} : { thoughtMs: m.thoughtMs }),
});

function readLinks(): Links {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Links>;
    const cleanup = Array.isArray(parsed.cleanup)
      ? parsed.cleanup.filter((id) => typeof id === 'string')
      : [];
    return { threads: parsed.threads ?? {}, cleanup };
  } catch {
    return { threads: {}, cleanup: [] };
  }
}

/** One instance per mounted workspace. All writes are serialized by the hook. */
export function createWorkspaceApiSync() {
  const links = readLinks();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(links));
    } catch {
      /* offline/private storage */
    }
  };
  const pages = async <T>(url: string): Promise<T[]> => {
    const items: T[] = [];
    let cursor: string | null = null;
    do {
      const page: Page<T> = await request(
        `${url}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    return items;
  };

  async function hydrate(readCurrent: () => WorkspaceSnapshot): Promise<WorkspaceSnapshot> {
    // Fetch the thread list before changing state: a 503 must leave the local
    // cache untouched.
    const threads = await pages<RemoteThread>('/api/threads');
    const details = await Promise.all(
      threads
        .filter((thread) => !links.cleanup.includes(thread.id))
        .map((thread) => request<Detail>(urlFor(thread.id))),
    );
    const current = readCurrent();
    const local = new Map(current.threads.map((t) => [t.id, t]));
    const conversations = { ...current.conversations };
    const remoteIds = new Map(
      Object.entries(links.threads).map(([id, link]) => [link.remoteId, id]),
    );
    let changed = false;
    for (const detail of details) {
      if (detail.messages.length === 0 || links.cleanup.includes(detail.thread.id)) continue;
      const remote = detail.thread;
      const id = remoteIds.get(remote.id) ?? remote.id;
      const previous = local.get(id);
      const link = links.threads[id];
      const localMessages = conversations[id] ?? [];
      // Never discard offline edits or a still-streaming reply just because the
      // server clock is ahead of the last local timestamp.
      const dirty =
        link &&
        (link.metadata !== metadata(previous ?? remote) ||
          localMessages.length !== link.messages.length ||
          localMessages.some((m, i) => fingerprint(m) !== link.messages[i]));
      if (previous && (dirty || Date.parse(previous.updatedAt) > Date.parse(remote.updatedAt))) {
        if (!link) {
          links.threads[id] = {
            remoteId: remote.id,
            version: remote.version,
            metadata: metadata(remote),
            messages: detail.messages.map(fingerprint),
            messageIds: detail.messages.map((m) => m.id),
          };
        }
        continue;
      }
      const localById = new Map(localMessages.map((m) => [m.id, m]));
      const previousByRemoteId = new Map(
        link?.messageIds?.map((remoteId, index) => [remoteId, localMessages[index]]),
      );
      const restored: Message[] = detail.messages.map((m) => {
        const existing = previousByRemoteId.get(m.id) ?? localById.get(m.id);
        // The server stores only the sync payload. Keep browser-only metadata
        // only when this is still the same turn with the same synced content.
        const unchanged = existing && fingerprint(existing) === fingerprint(m);
        return {
          ...(unchanged ? existing : {}),
          id: existing?.id ?? m.id,
          role: m.role,
          content: m.content,
          thoughts: m.thoughts,
          status: m.status,
          thought: m.thought,
          thoughtMs: m.thoughtMs,
        };
      });
      const next: Thread = {
        id,
        title: remote.title,
        group: remote.group,
        modelId: remote.modelId,
        updatedAt: remote.updatedAt,
      };
      local.set(id, next);
      conversations[id] = restored;
      links.threads[id] = {
        remoteId: remote.id,
        version: remote.version,
        metadata: metadata(next),
        messages: restored.map(fingerprint),
        messageIds: detail.messages.map((m) => m.id),
      };
      changed = true;
    }
    save();
    // Replace the transient welcome placeholder once real remote rows exist —
    // even when nothing merged, so a junk "New thread" row can never wedge the
    // sidebar behind the `changed` early return (P3.2).
    const droppedPlaceholder =
      local.size > 1 && (conversations['new-thread'] ?? []).length === 0;
    if (droppedPlaceholder) {
      local.delete('new-thread');
      delete conversations['new-thread'];
    }
    if (!changed && !droppedPlaceholder) return current;
    const merged = [...local.values()].sort(
      (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
    );
    return {
      ...current,
      threads: merged,
      conversations,
      activeId: current.activeId && local.has(current.activeId) ? current.activeId : null,
    };
  }

  async function cleanupRemote(remoteId: string, keepalive: boolean): Promise<void> {
    try {
      await request(urlFor(remoteId), { method: 'DELETE' }, keepalive);
    } catch (error) {
      if ((error as { status?: number }).status !== 404) return;
    }
    links.cleanup = links.cleanup.filter((id) => id !== remoteId);
    save();
  }

  async function sync(
    snapshot: WorkspaceSnapshot,
    { keepalive = true }: { keepalive?: boolean } = {},
  ): Promise<void> {
    // Rows from an interrupted replacement or a failed delete stay hidden and
    // are retried on the next sync, including after a page reload.
    for (const remoteId of [...links.cleanup]) await cleanupRemote(remoteId, keepalive);
    const present = new Set(snapshot.threads.map((t) => t.id));
    for (const [id, link] of Object.entries(links.threads)) {
      if (present.has(id)) continue;
      try {
        await request(urlFor(link.remoteId), { method: 'DELETE' }, keepalive);
      } catch (error) {
        // The row is already gone — a previous delete lost its response, or
        // the server never saw the thread. 404 is the idempotent completion
        // of that pending tombstone; anything else is a real failure.
        if ((error as { status?: number }).status !== 404) throw error;
      }
      delete links.threads[id];
      save();
    }
    for (const thread of snapshot.threads) {
      // Finished turns only — but a turn that died mid-thought still syncs when
      // it carries a thought transcript, so the thinking block survives reloads.
      const messages = (snapshot.conversations[thread.id] ?? []).filter(
        (m) => m.status !== 'streaming' && (m.content.length > 0 || (m.thought?.length ?? 0) > 0),
      );
      let link = links.threads[thread.id];
      const inputs = messages.map(messageInput);
      const fingerprints = messages.map(fingerprint);
      const createLink = async (): Promise<ThreadLink> => {
        const created = await write<{ thread: RemoteThread; messages: RemoteMessage[] }>(
          '/api/threads',
          'POST',
          {
            title: thread.title,
            group: thread.group,
            modelId: thread.modelId,
            messages: inputs.slice(0, 50),
          },
          keepalive,
        );
        return {
          remoteId: created.thread.id,
          version: created.thread.version,
          metadata: metadata(thread),
          messages: fingerprints.slice(0, 50),
          messageIds: created.messages.map((m) => m.id),
        };
      };
      const append = async (target: ThreadLink, onProgress: () => void): Promise<void> => {
        let offset = target.messages.length;
        let conflictRetries = 0;
        while (offset < inputs.length) {
          try {
            const appended = await write<{ thread: RemoteThread; messages: RemoteMessage[] }>(
              urlFor(target.remoteId),
              'PATCH',
              { expectedVersion: target.version, messages: inputs.slice(offset, offset + 50) },
              keepalive,
            );
            target.version = appended.thread.version;
            target.messages = fingerprints.slice(0, offset + appended.messages.length);
            target.messageIds = [
              ...(target.messageIds ?? []),
              ...appended.messages.map((m) => m.id),
            ];
            offset = target.messages.length;
            onProgress();
          } catch (writeError) {
            const syncError = writeError as Partial<WorkspaceSyncError>;
            if (
              syncError.status !== 409 &&
              !syncError.transient &&
              syncError.code !== 'INVALID_RESPONSE'
            ) {
              throw writeError;
            }
            // A PATCH may have committed before its response was lost. Never
            // blindly replay an append: read the authoritative log first and
            // adopt matching rows (and their server IDs) before retrying.
            const detail = await request<Detail>(urlFor(target.remoteId));
            const remoteFingerprints = detail.messages.map(fingerprint);
            const knownPrefixMatches = target.messages.every(
              (value, index) => remoteFingerprints[index] === value,
            );
            const desiredPrefixMatches =
              remoteFingerprints.length <= fingerprints.length &&
              remoteFingerprints.every((value, index) => value === fingerprints[index]);
            if (!knownPrefixMatches || !desiredPrefixMatches) {
              if (syncError.status === 409) {
                // A different writer appended a different turn. Persist the
                // observed head, then let the next bounded sync pass take the
                // existing safe replacement path instead of replaying PATCH.
                target.version = detail.thread.version;
                target.messages = remoteFingerprints;
                target.messageIds = detail.messages.map((message) => message.id);
                onProgress();
                Object.assign(syncError, { transient: true });
              }
              throw writeError;
            }
            const committed = remoteFingerprints.length > offset;
            target.version = detail.thread.version;
            target.messages = remoteFingerprints;
            target.messageIds = detail.messages.map((message) => message.id);
            if (committed) {
              offset = target.messages.length;
              onProgress();
            } else if (syncError.status === 409 && conflictRetries < 1) {
              // A 409 may be the thread version check or the PostgREST
              // repository compare-and-swap. Reissue once from this freshly
              // read, matching append-only prefix; repeated conflicts stop.
              conflictRetries++;
              offset = target.messages.length;
            } else {
              if (syncError.status === 409) Object.assign(syncError, { transient: true });
              throw writeError;
            }
          }
        }
      };
      if (!link) {
        link = await createLink();
        links.threads[thread.id] = link;
        save();
      }
      // PATCH cannot edit/remove messages. Keep the old link authoritative
      // until the replacement has every batch. Until promotion the replacement
      // is a cleanup candidate, so a reload cannot hydrate a partial duplicate.
      const diverged =
        link.messages.length > fingerprints.length ||
        link.messages.some((value, i) => value !== fingerprints[i]);
      if (diverged) {
        const oldId = link.remoteId;
        const replacement = await createLink();
        links.cleanup.push(replacement.remoteId);
        save();
        await append(replacement, () => {});
        link = replacement;
        links.threads[thread.id] = link;
        links.cleanup = links.cleanup.filter((id) => id !== replacement.remoteId);
        links.cleanup.push(oldId);
        save();
        await cleanupRemote(oldId, keepalive);
      } else {
        await append(link, save);
      }
      if (link.metadata !== metadata(thread)) {
        const updated = await write<{ thread: RemoteThread }>(
          urlFor(link.remoteId),
          'PATCH',
          {
            expectedVersion: link.version,
            title: thread.title,
            group: thread.group,
            modelId: thread.modelId,
          },
          keepalive,
        );
        link.version = updated.thread.version;
        link.metadata = metadata(thread);
        save();
      }
    }
    save();
  }
  return { hydrate, sync };
}
