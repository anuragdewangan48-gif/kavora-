'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTheme } from 'next-themes';
import {
  DEFAULT_SETTINGS,
  SETTINGS_CACHE_KEY,
  THEME_VALUES,
  mergeSettings,
  parseStoredSettings,
  pendingSettingsKey,
  type KavoraSettings,
  type SettingsPatch,
  type ThemePreference,
} from './settings-schema';
import {
  getValidAccessToken,
  readStoredSession,
  signInWithPassword as sharedSignInWithPassword,
  signOut as sharedSignOut,
  supabasePublicConfig,
  toSupabaseUser,
  type SupabaseUser,
} from '@/features/auth/supabase-session';
import { resumeSettingsSync, scheduleSettingsSync } from './settings-sync';

export type SettingsUser = SupabaseUser;

interface SupabaseSession {
  accessToken: string;
  user: SettingsUser;
}

interface CacheEntry {
  data: KavoraSettings;
  updatedAt: number;
  syncPending?: boolean;
  accountId?: string;
}

const SESSION_KEY_PATTERN = /^sb-.+-auth-token$/;
const NEXT_THEMES_STORAGE_KEY = 'theme';
// Invalidate all outstanding reads when any settings consumer changes the store.
let settingsRevision = 0;
const SETTINGS_CHANGED_EVENT = 'kavora:settings-changed';

function publishSettings(data: KavoraSettings): void {
  window.dispatchEvent(new CustomEvent(SETTINGS_CHANGED_EVENT, { detail: data }));
}

const TEXT_SIZE_FONT_PX: Record<string, string> = {
  small: '15px',
  default: '16px',
  large: '18px',
};

function readCacheEntry(): CacheEntry | null {
  try {
    const raw = localStorage.getItem(SETTINGS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CacheEntry>;
    if (!parsed || typeof parsed !== 'object' || !('data' in parsed)) return null;
    const updatedAt = typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0;
    return {
      data: parseStoredSettings(parsed.data),
      updatedAt,
      syncPending: parsed.syncPending === true,
      accountId: typeof parsed.accountId === 'string' ? parsed.accountId : undefined,
    };
  } catch {
    return null;
  }
}

function readCache(): KavoraSettings | null {
  return readCacheEntry()?.data ?? null;
}

function readNextThemesPreference(): ThemePreference | null {
  try {
    const storedTheme = localStorage.getItem(NEXT_THEMES_STORAGE_KEY);
    return (THEME_VALUES as readonly string[]).includes(storedTheme ?? '')
      ? (storedTheme as ThemePreference)
      : null;
  } catch {
    return null;
  }
}

/** Keep the immediate next-themes preference authoritative over a stale API copy. */
function preferNextThemesPreference(settings: KavoraSettings): KavoraSettings {
  const theme = readNextThemesPreference();
  if (!theme || theme === settings.appearance.theme) return settings;
  return { ...settings, appearance: { ...settings.appearance, theme } };
}

function writeCache(
  data: KavoraSettings,
  options: { syncPending?: boolean; accountId?: string } = {},
): void {
  try {
    const existing = readCacheEntry();
    const entry: CacheEntry = {
      data,
      updatedAt: Date.now(),
      syncPending: options.syncPending ?? existing?.syncPending ?? false,
      accountId: options.accountId ?? existing?.accountId,
    };
    localStorage.setItem(SETTINGS_CACHE_KEY, JSON.stringify(entry));
  } catch {
    // Private-mode or quota failures must not break the settings UI.
  }
}

/** Recover an unsent snapshot only for the account that created it. */
function restorePendingAccountSettings(accountId: string): KavoraSettings | null {
  try {
    const raw = localStorage.getItem(pendingSettingsKey(accountId));
    const pending = raw ? (JSON.parse(raw) as CacheEntry) : null;
    const existing = readCacheEntry();
    if (
      !pending?.syncPending ||
      pending.accountId !== accountId ||
      (existing?.syncPending &&
        existing.accountId === accountId &&
        existing.updatedAt >= pending.updatedAt)
    )
      return null;
    const data = parseStoredSettings(pending.data);
    localStorage.setItem(SETTINGS_CACHE_KEY, JSON.stringify({ ...pending, data }));
    return data;
  } catch {
    return null;
  }
}

/**
 * Read the Supabase Auth session written by the sign-in / sign-up forms
 * (shared `sb-<project-ref>-auth-token` storage). Returns null for guests.
 * Delegates to the shared session module so settings sync and plugin
 * connections observe identical session state.
 */
export function readSupabaseSession(): SupabaseSession | null {
  const stored = readStoredSession();
  if (!stored) return null;
  return { accessToken: stored.accessToken, user: stored.user };
}

/** Refresh expired Supabase sessions before using their access token. */
async function validSession(): Promise<SupabaseSession | null> {
  const token = await getValidAccessToken();
  if (!token) return null;
  const stored = readStoredSession();
  if (!stored) return null;
  return { accessToken: token, user: stored.user };
}

type SettingsResponse = { data?: unknown; version?: number; updatedAt?: string | null } | null;
let inFlightRead: {
  userId: string;
  revision: number;
  pending: boolean;
  promise: Promise<SettingsResponse>;
} | null = null;

function fetchAccountSettings(userId: string, pending: boolean): Promise<SettingsResponse> {
  if (
    inFlightRead?.userId === userId &&
    inFlightRead.revision === settingsRevision &&
    inFlightRead.pending === pending
  )
    return inFlightRead.promise;
  const promise = validSession()
    .then((session) => {
      if (!session || session.user.id !== userId) return null;
      return fetch('/api/settings', {
        headers: { Authorization: `Bearer ${session.accessToken}` },
      }).then((response) => (response.ok ? (response.json() as Promise<SettingsResponse>) : null));
    })
    .finally(() => {
      if (inFlightRead?.promise === promise) inFlightRead = null;
    });
  inFlightRead = { userId, revision: settingsRevision, pending, promise };
  return promise;
}

/** Sign in with email + password against Supabase Auth (REST, no SDK). */
export async function signInWithPassword(email: string, password: string): Promise<SettingsUser> {
  return sharedSignInWithPassword(email, password);
}

/** Sign out: drop the local session and end the server session (best effort). */
export async function signOut(): Promise<void> {
  // Account boundary: guest-grade local writes must not shield a freshly
  // signed-in (or signed-out) account from its server copy.
  settingsRevision += 1;
  const session = readSupabaseSession();
  const cached = readCacheEntry();
  if (session && cached?.syncPending && cached.accountId === session.user.id) {
    try {
      localStorage.setItem(pendingSettingsKey(session.user.id), JSON.stringify(cached));
    } catch {
      // The existing cache remains best effort if storage is unavailable.
    }
  }
  await sharedSignOut();
  try {
    localStorage.removeItem(SETTINGS_CACHE_KEY);
  } catch {
    /* storage unavailable */
  }
}

/** Persist the display name in Supabase Auth user metadata. */
export async function updateDisplayName(name: string): Promise<SettingsUser> {
  const session = readSupabaseSession();
  const config = supabasePublicConfig();
  if (!session || !config) throw new Error('Sign in to change your display name.');
  const response = await fetch(`${config.url}/auth/v1/user`, {
    method: 'PUT',
    headers: {
      apikey: config.anonKey,
      Authorization: `Bearer ${session.accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ data: { display_name: name.trim() } }),
  });
  if (!response.ok) throw new Error('Could not save your display name.');
  const updated = (await response.json()) as { user?: unknown };
  const user = toSupabaseUser(updated.user ?? updated);
  if (!user) throw new Error('Could not save your display name.');
  // Refresh the stored session so the new name is read everywhere.
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key || !SESSION_KEY_PATTERN.test(key)) continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed.access_token === 'string' && parsed.access_token === session.accessToken) {
        localStorage.setItem(key, JSON.stringify({ ...parsed, user: updated.user ?? updated }));
      }
    }
  } catch {
    // The returned user is still authoritative for this tab.
  }
  return user;
}

export interface UseSettingsResult {
  data: KavoraSettings;
  user: SettingsUser | null;
  ready: boolean;
  isHydrated: boolean;
  update: (patch: SettingsPatch) => void;
  refreshUser: () => void;
}

/**
 * Settings store for the /settings area.
 *
 * - Reads the localStorage cache instantly (no flash of defaults).
 * - When signed in, fetches the server copy and merges it over the cache.
 * - Applies optimistic updates, caches them immediately, and debounces the
 *   account sync; a failed request never rolls back the local preference.
 * - Guests never touch the network: their settings live in localStorage.
 */
export function useSettings(): UseSettingsResult {
  const { setTheme } = useTheme();
  const setThemeRef = useRef<(theme: string) => void>(setTheme);
  useEffect(() => {
    // Skip no-op re-applies (focus/60s server refresh) so an unchanged theme
    // is never re-applied and cannot flash.
    setThemeRef.current = (theme: string) => {
      if (readNextThemesPreference() === theme) return;
      setTheme(theme);
    };
  }, [setTheme]);
  const [data, setData] = useState<KavoraSettings>(DEFAULT_SETTINGS);
  const [user, setUser] = useState<SettingsUser | null>(null);
  const [ready, setReady] = useState(false);
  const [isHydrated, setIsHydrated] = useState(false);
  const dataRef = useRef(data);

  useEffect(() => {
    const apply = (next: KavoraSettings) => {
      dataRef.current = next;
      setData(next);
    };
    const onChange = (event: Event) => apply((event as CustomEvent<KavoraSettings>).detail);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== SETTINGS_CACHE_KEY || !event.newValue) return;
      const entry = readCacheEntry();
      if (!entry) return;
      settingsRevision += 1;
      apply(entry.data);
    };
    const onSessionChange = () => {
      setUser(readSupabaseSession()?.user ?? null);
    };
    window.addEventListener('kavora:supabase-session-change', onSessionChange);
    window.addEventListener(SETTINGS_CHANGED_EVENT, onChange);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('kavora:supabase-session-change', onSessionChange);
      window.removeEventListener(SETTINGS_CHANGED_EVENT, onChange);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  // Hydrate browser-only state after the deterministic server render. This
  // mount-only effect intentionally seeds state from localStorage so the first
  // painted frame matches the persisted cache.
  useEffect(() => {
    const session = readSupabaseSession();
    const restored = session ? restorePendingAccountSettings(session.user.id) : null;
    if (restored) setThemeRef.current(restored.appearance.theme);
    const cached = preferNextThemesPreference(readCache() ?? DEFAULT_SETTINGS);
    if (!readCacheEntry() && readNextThemesPreference()) writeCache(cached);
    dataRef.current = cached;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setData(cached);
    setUser(session?.user ?? null);
    setIsHydrated(true);
  }, []);

  // Fetch the server copy once signed in; preserve guest cache for first-time accounts.
  useEffect(() => {
    if (!isHydrated) return;
    const session = readSupabaseSession();
    if (!session) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setReady(true);
      return;
    }
    const restored = restorePendingAccountSettings(session.user.id);
    if (restored) {
      setThemeRef.current(restored.appearance.theme);
      publishSettings(restored);
    }
    const cached = readCacheEntry();
    if (cached?.syncPending && (!cached.accountId || cached.accountId === session.user.id)) {
      resumeSettingsSync(session.user.id, cached.data, cached.updatedAt);
    }
    let cancelled = false;
    const refresh = () => {
      const revisionAtStart = settingsRevision;
      const currentCache = readCacheEntry();
      const pendingAtStart = Boolean(
        currentCache?.syncPending &&
        (!currentCache.accountId || currentCache.accountId === session.user.id),
      );
      void fetchAccountSettings(session.user.id, pendingAtStart)
        .then((body: SettingsResponse) => {
          if (
            cancelled ||
            !body?.data ||
            revisionAtStart !== settingsRevision ||
            readSupabaseSession()?.user.id !== session.user.id
          )
            return;
          const cacheEntry = readCacheEntry();
          const local = preferNextThemesPreference(cacheEntry?.data ?? dataRef.current);
          const cacheBelongsToUser =
            !cacheEntry?.accountId || cacheEntry.accountId === session.user.id;
          const localIsPending = Boolean(cacheEntry?.syncPending && cacheBelongsToUser);

          // First sign-in: preserve and migrate the guest cache through the same
          // coalesced/retrying writer as every other update.
          if (!body.updatedAt) {
            settingsRevision += 1;
            dataRef.current = local;
            setData(local);
            writeCache(local, { syncPending: true, accountId: session.user.id });
            publishSettings(local);
            resumeSettingsSync(session.user.id, local, cacheEntry?.updatedAt);
            return;
          }

          // A read begun while a write was pending may have observed the old
          // server value even if that write has since completed.
          if (localIsPending) {
            dataRef.current = local;
            setData(local);
            return;
          }
          if (pendingAtStart) return;

          const merged = parseStoredSettings(body.data);
          settingsRevision += 1;
          dataRef.current = merged;
          setData(merged);
          writeCache(merged, { syncPending: false, accountId: session.user.id });
          setThemeRef.current(merged.appearance.theme);
          publishSettings(merged);
        })
        .catch(() => {
          // Offline or unconfigured backend: the local cache stays authoritative.
        })
        .finally(() => {
          if (!cancelled) setReady(true);
        });
    };
    refresh();
    const onFocus = () => refresh();
    window.addEventListener('focus', onFocus);
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, 60_000);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', onFocus);
      window.clearInterval(interval);
    };
  }, [user?.id, isHydrated]);

  // If a remote device has a newer LWW mutation, its acknowledged server
  // snapshot becomes the local copy too (unless this hook belongs to another
  // signed-in account).
  useEffect(() => {
    if (!user) return;
    const onServerWins = (event: Event) => {
      const detail = (event as CustomEvent<{ userId?: string; data?: unknown }>).detail;
      if (detail?.userId !== user.id || !detail.data) return;
      const latest = parseStoredSettings(detail.data);
      settingsRevision += 1;
      dataRef.current = latest;
      setData(latest);
      writeCache(latest, { syncPending: false, accountId: user.id });
      setThemeRef.current(latest.appearance.theme);
      publishSettings(latest);
    };
    window.addEventListener('kavora:settings-server-wins', onServerWins);
    return () => window.removeEventListener('kavora:settings-server-wins', onServerWins);
  }, [user]);

  // Theme changes are applied only at their source, never from an independently
  // rendered hook snapshot. Text size is safe to apply after hydration.
  useEffect(() => {
    if (!isHydrated) return;
    const fontSize = TEXT_SIZE_FONT_PX[data.appearance.textSize];
    if (fontSize) document.documentElement.style.fontSize = fontSize;
  }, [isHydrated, data.appearance.textSize]);

  const update = useCallback((patch: SettingsPatch) => {
    settingsRevision += 1;
    const next = mergeSettings(readCache() ?? dataRef.current, patch);
    dataRef.current = next;
    setData(next);
    const session = readSupabaseSession();
    writeCache(next, {
      syncPending: Boolean(session),
      ...(session ? { accountId: session.user.id } : {}),
    });
    publishSettings(next);
    if (session) scheduleSettingsSync(session.user.id, patch);
  }, []);

  const refreshUser = useCallback(() => {
    // Invalidate requests from the previous account.
    settingsRevision += 1;
    const session = readSupabaseSession();
    if (!session) {
      const guest = preferNextThemesPreference(readCache() ?? DEFAULT_SETTINGS);
      dataRef.current = guest;
      setData(guest);
      publishSettings(guest);
    }
    setUser(session?.user ?? null);
  }, []);

  return { data, user, ready, isHydrated, update, refreshUser };
}
