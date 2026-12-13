'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTheme } from 'next-themes';
import {
  DEFAULT_SETTINGS,
  SETTINGS_CACHE_KEY,
  THEME_VALUES,
  mergeSettings,
  parseStoredSettings,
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
/**
 * How long after a local write the cached copy stays authoritative over a
 * server replica that may not have caught up (the PATCH is debounced and
 * the server read can race it). Cheap and survives remounts/reloads because
 * the cache entry stores its own client-side updatedAt.
 */
const LOCAL_WRITE_GRACE_MS = 10_000;
// Module-level epoch of the last local write in this session. Paired with the
// cache entry's updatedAt so a fresh local write wins even across remounts.
let lastLocalWriteAt = 0;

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

/** Sign in with email + password against Supabase Auth (REST, no SDK). */
export async function signInWithPassword(email: string, password: string): Promise<SettingsUser> {
  return sharedSignInWithPassword(email, password);
}

/** Sign out: drop the local session and end the server session (best effort). */
export async function signOut(): Promise<void> {
  // Account boundary: guest-grade local writes must not shield a freshly
  // signed-in (or signed-out) account from its server copy.
  lastLocalWriteAt = 0;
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
  const [data, setData] = useState<KavoraSettings>(DEFAULT_SETTINGS);
  const [user, setUser] = useState<SettingsUser | null>(null);
  const [ready, setReady] = useState(false);
  const [isHydrated, setIsHydrated] = useState(false);
  const dataRef = useRef(data);
  const lastSyncedRef = useRef<KavoraSettings | null>(data);
  const modifiedRef = useRef(false);

  // Hydrate browser-only state after the deterministic server render. This
  // mount-only effect intentionally seeds state from localStorage so the first
  // painted frame matches the persisted cache.
  useEffect(() => {
    const cached = preferNextThemesPreference(readCache() ?? DEFAULT_SETTINGS);
    if (readNextThemesPreference()) writeCache(cached);
    dataRef.current = cached;
    lastSyncedRef.current = cached;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setData(cached);
    const session = readSupabaseSession();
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
    const cached = readCacheEntry();
    if (cached?.syncPending && (!cached.accountId || cached.accountId === session.user.id)) {
      resumeSettingsSync(session.user.id, cached.data, cached.updatedAt);
    }
    let cancelled = false;
    validSession()
      .then((current) =>
        current
          ? fetch('/api/settings', {
              headers: { Authorization: `Bearer ${current.accessToken}` },
            })
          : null,
      )
      .then((response) => (response?.ok ? response.json() : null))
      .then(
        async (body: { data?: unknown; version?: number; updatedAt?: string | null } | null) => {
          if (cancelled || !body?.data || modifiedRef.current) return;
          const cacheEntry = readCacheEntry();
          const local = preferNextThemesPreference(cacheEntry?.data ?? dataRef.current);
          const cacheBelongsToUser =
            !cacheEntry?.accountId || cacheEntry.accountId === session.user.id;
          const localIsPending = Boolean(cacheEntry?.syncPending && cacheBelongsToUser);

          // First sign-in: preserve and migrate the guest cache through the same
          // coalesced/retrying writer as every other update.
          if (!body.updatedAt) {
            dataRef.current = local;
            setData(local);
            writeCache(local, { syncPending: true, accountId: session.user.id });
            resumeSettingsSync(session.user.id, local, cacheEntry?.updatedAt);
            return;
          }

          const merged = preferNextThemesPreference(parseStoredSettings(body.data));
          const lastWrite = Math.max(lastLocalWriteAt, cacheEntry?.updatedAt ?? 0);
          if (localIsPending || (lastWrite && Date.now() - lastWrite < LOCAL_WRITE_GRACE_MS)) {
            // A local write may have been interrupted by a reload/offline gap.
            // Keep it visible and requeue it so reconnection converges to it.
            lastSyncedRef.current = local;
            dataRef.current = local;
            setData(local);
            writeCache(local, { syncPending: true, accountId: session.user.id });
            resumeSettingsSync(session.user.id, local, cacheEntry?.updatedAt);
            return;
          }
          lastSyncedRef.current = merged;
          dataRef.current = merged;
          setData(merged);
          writeCache(merged, { syncPending: false, accountId: session.user.id });
        },
      )
      .catch(() => {
        // Offline or unconfigured backend: the local cache stays authoritative.
      })
      .finally(() => {
        if (!cancelled) setReady(true);
      });
    return () => {
      cancelled = true;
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
      const latest = preferNextThemesPreference(parseStoredSettings(detail.data));
      dataRef.current = latest;
      lastSyncedRef.current = latest;
      setData(latest);
      writeCache(latest, { syncPending: false, accountId: user.id });
    };
    window.addEventListener('kavora:settings-server-wins', onServerWins);
    return () => window.removeEventListener('kavora:settings-server-wins', onServerWins);
  }, [user]);

  // Apply appearance preferences to the live app. Skips the pre-hydration
  // render so the server default never paints over the cached/stored theme
  // (next-themes' pre-paint script already applied the right one).
  useEffect(() => {
    if (!isHydrated) return;
    setTheme(data.appearance.theme);
    const fontSize = TEXT_SIZE_FONT_PX[data.appearance.textSize];
    if (fontSize) document.documentElement.style.fontSize = fontSize;
  }, [isHydrated, data.appearance.theme, data.appearance.textSize, setTheme]);

  const update = useCallback((patch: SettingsPatch) => {
    modifiedRef.current = true;
    lastLocalWriteAt = Date.now();
    const next = mergeSettings(dataRef.current, patch);
    dataRef.current = next;
    setData(next);
    const session = readSupabaseSession();
    writeCache(next, {
      syncPending: Boolean(session),
      ...(session ? { accountId: session.user.id } : {}),
    });
    if (session) scheduleSettingsSync(session.user.id, patch);
  }, []);

  const refreshUser = useCallback(() => {
    modifiedRef.current = false;
    // Account boundary: let the next server fetch apply unimpeded.
    lastLocalWriteAt = 0;
    const session = readSupabaseSession();
    if (!session) {
      dataRef.current = DEFAULT_SETTINGS;
      lastSyncedRef.current = DEFAULT_SETTINGS;
      setData(DEFAULT_SETTINGS);
    }
    setUser(session?.user ?? null);
  }, []);

  return { data, user, ready, isHydrated, update, refreshUser };
}
