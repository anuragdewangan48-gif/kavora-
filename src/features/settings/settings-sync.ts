'use client';

import { toast } from 'sonner';
import { getValidAccessToken, readStoredSession } from '@/features/auth/supabase-session';
import {
  SETTINGS_CACHE_KEY,
  parseStoredSettings,
  pendingSettingsKey,
  type SettingsPatch,
} from './settings-schema';

const DEBOUNCE_MS = 400;
const RETRY_DELAYS_MS = [100, 250, 500] as const;

interface PendingWrite {
  userId: string;
  patch: SettingsPatch;
  writtenAt: number;
  writeId: string;
}

let pendingWrite: PendingWrite | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;
let activeWrite: PendingWrite | null = null;
let lastWriteAt = 0;
let failureNotified = false;
let sessionExpiredNotified = false;
let listenersInstalled = false;

function mergePatch(base: SettingsPatch | null, next: SettingsPatch): SettingsPatch {
  return {
    ...(base ?? {}),
    ...(next.appearance ? { appearance: { ...base?.appearance, ...next.appearance } } : {}),
    ...(next.chat ? { chat: { ...base?.chat, ...next.chat } } : {}),
  };
}

function makeWriteId(writtenAt: number): string {
  const random =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2);
  return `${writtenAt}-${random}`;
}

function backoff(delay: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delay));
}

function installReconnectListeners(): void {
  if (listenersInstalled || typeof window === 'undefined') return;
  listenersInstalled = true;
  window.addEventListener('online', () => {
    if (!pendingWrite) return;
    scheduleDrain(0);
  });
  window.addEventListener('kavora:supabase-session-change', () => {
    if (!pendingWrite) return;
    scheduleDrain(0);
  });
}

function scheduleDrain(delay: number): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void drain();
  }, delay);
}

function notifyFailure(message: string): void {
  if (failureNotified) return;
  failureNotified = true;
  toast.error(message);
}

async function sendWrite(
  write: PendingWrite,
  cacheBeforeWrite: string | null,
): Promise<'saved' | 'stale' | 'retry' | 'discard'> {
  let lastStatus = 0;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    const accessToken = await getValidAccessToken();
    const currentSession = readStoredSession();
    if (currentSession && currentSession.user.id !== write.userId) return 'discard';
    if (!accessToken || !currentSession) {
      if (currentSession && currentSession.user.id === write.userId) {
        if (!sessionExpiredNotified) {
          sessionExpiredNotified = true;
          notifyFailure('Your session expired. Sign in again to sync settings.');
        }
      }
      return 'retry';
    }

    try {
      const response = await fetch('/api/settings', {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'X-Settings-Write-At': String(write.writtenAt),
          'X-Settings-Write-Id': write.writeId,
        },
        body: JSON.stringify(write.patch),
      });
      lastStatus = response.status;
      if (response.ok) {
        failureNotified = false;
        sessionExpiredNotified = false;
        const body = (await response.json().catch(() => null)) as {
          accepted?: boolean;
          data?: unknown;
        } | null;
        if (body?.accepted === false && body.data) {
          const newer = getPendingWrite();
          let cacheUnchanged = false;
          try {
            cacheUnchanged = localStorage.getItem(SETTINGS_CACHE_KEY) === cacheBeforeWrite;
          } catch {
            /* unavailable */
          }
          if (
            cacheUnchanged &&
            !(newer?.userId === write.userId && newer.writtenAt > write.writtenAt)
          ) {
            window.dispatchEvent(
              new CustomEvent('kavora:settings-server-wins', {
                detail: { userId: write.userId, data: parseStoredSettings(body.data) },
              }),
            );
            return 'stale';
          }
        }
        return 'saved';
      }
      if (pendingWrite?.userId === write.userId && pendingWrite.writtenAt > write.writtenAt) {
        return 'retry';
      }
      // A concurrent writer changed the CAS version. Retrying the same
      // mutation is safe: the server's LWW timestamp check will either apply
      // it if newer or acknowledge it as superseded if older.
      if (response.status === 409 || response.status === 429 || response.status >= 500) {
        if (attempt < RETRY_DELAYS_MS.length) {
          await backoff(RETRY_DELAYS_MS[attempt]);
          continue;
        }
      } else if (response.status === 401) {
        // Re-read/refresh session once through the shared auth helper, then
        // allow the bounded retry loop to re-authenticate.
        if (attempt < RETRY_DELAYS_MS.length) {
          await backoff(RETRY_DELAYS_MS[attempt]);
          continue;
        }
      } else {
        break;
      }
    } catch {
      lastStatus = 0;
      if (pendingWrite?.userId === write.userId && pendingWrite.writtenAt > write.writtenAt) {
        return 'retry';
      }
      if (attempt < RETRY_DELAYS_MS.length) {
        await backoff(RETRY_DELAYS_MS[attempt]);
        continue;
      }
    }
  }

  if (lastStatus === 401 && readStoredSession()) {
    if (!sessionExpiredNotified) {
      sessionExpiredNotified = true;
      notifyFailure('Your session expired. Sign in again to sync settings.');
    }
  } else {
    notifyFailure('Could not sync settings. Your change is saved on this device.');
  }
  return 'retry';
}

function getPendingWrite(): PendingWrite | null {
  return pendingWrite;
}

function clearCachePending(userId: string, expectedCache: string | null): void {
  try {
    const raw = localStorage.getItem(SETTINGS_CACHE_KEY);
    if (!raw || raw !== expectedCache) return;
    const cache = JSON.parse(raw) as { data?: unknown; updatedAt?: number; accountId?: string };
    if (cache.accountId && cache.accountId !== userId) return;
    localStorage.setItem(
      SETTINGS_CACHE_KEY,
      JSON.stringify({ ...cache, accountId: userId, syncPending: false }),
    );
    localStorage.removeItem(pendingSettingsKey(userId));
  } catch {
    // Local storage is best effort; cloud persistence is already complete.
  }
}

async function drain(): Promise<void> {
  if (running || !pendingWrite) return;
  running = true;
  let savedUserId: string | null = null;
  let savedCache: string | null = null;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  try {
    while (pendingWrite) {
      const write = pendingWrite;
      pendingWrite = null;
      activeWrite = write;
      let cacheBeforeWrite: string | null = null;
      try {
        cacheBeforeWrite = localStorage.getItem(SETTINGS_CACHE_KEY);
      } catch {
        /* unavailable */
      }
      const result = await sendWrite(write, cacheBeforeWrite);
      activeWrite = null;
      if (result === 'saved' || result === 'stale') {
        savedUserId = write.userId;
        savedCache = cacheBeforeWrite;
      }
      if (result === 'discard') continue;
      if (result === 'retry') {
        // Preserve the failed write for a later reconnect or new edit. If a
        // newer patch arrived while it was in flight, it takes precedence.
        const newer = getPendingWrite();
        if (newer && newer.userId !== write.userId) continue;
        pendingWrite = {
          ...write,
          patch: mergePatch(write.patch, newer?.patch ?? {}),
          writtenAt: Math.max(write.writtenAt, newer?.writtenAt ?? 0),
          writeId: newer?.writeId ?? write.writeId,
          userId: newer?.userId ?? write.userId,
        };
        break;
      }
    }
  } finally {
    running = false;
    activeWrite = null;
    if (savedUserId && !pendingWrite) clearCachePending(savedUserId, savedCache);
    if (pendingWrite && !timer && readStoredSession()?.user.id === pendingWrite.userId) {
      scheduleDrain(30_000);
    }
  }
}

/** Queue one account-scoped settings change. All hook instances in this tab
 * share a debounce and a single-flight writer; patches are coalesced so theme
 * clicks never create overlapping requests or stale full-document writes. */
export function scheduleSettingsSync(userId: string, patch: SettingsPatch): void {
  installReconnectListeners();
  const writtenAt = Math.max(Date.now(), lastWriteAt + 1);
  lastWriteAt = writtenAt;
  const current = pendingWrite?.userId === userId ? pendingWrite : null;
  pendingWrite = {
    userId,
    patch: mergePatch(current?.patch ?? null, patch),
    writtenAt,
    writeId: makeWriteId(writtenAt),
  };
  failureNotified = false;
  sessionExpiredNotified = false;
  scheduleDrain(DEBOUNCE_MS);
}

/** Used when a signed-in user's local cache contains an edit that never
 * reached the server before reload/offline. */
export function resumeSettingsSync(userId: string, patch: SettingsPatch, writtenAt?: number): void {
  // Another hook already queued or is sending the same account's cache.
  // Never merge an older full snapshot over a newer queued patch.
  if (pendingWrite?.userId === userId || activeWrite?.userId === userId) return;
  const timestamp = Math.max(0, Math.floor(writtenAt ?? Date.now()));
  lastWriteAt = Math.max(lastWriteAt, timestamp);
  const current = pendingWrite?.userId === userId ? pendingWrite : null;
  pendingWrite = {
    userId,
    patch: mergePatch(current?.patch ?? null, patch),
    writtenAt: Math.max(timestamp, current?.writtenAt ?? 0),
    writeId: makeWriteId(Math.max(timestamp, current?.writtenAt ?? 0)),
  };
  installReconnectListeners();
  scheduleDrain(DEBOUNCE_MS);
}

export function resetSettingsSyncForTests(): void {
  if (timer) clearTimeout(timer);
  pendingWrite = null;
  timer = null;
  running = false;
  activeWrite = null;
  lastWriteAt = 0;
  failureNotified = false;
  sessionExpiredNotified = false;
}
