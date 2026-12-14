'use client';

import { useEffect, useRef, useState } from 'react';
import { Brain, Database, Sparkles, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { SettingsCard } from '@/features/settings/SettingsCard';
import { SettingsHeader } from '@/features/settings/SettingsHeader';
import { SettingsRow } from '@/features/settings/SettingsRow';
import { BottomSheet } from '@/features/settings/BottomSheet';
import { SETTINGS_CACHE_KEY } from '@/features/settings/settings-schema';
import { readSupabaseSession } from '@/features/settings/use-settings';
import { MEMORY_STORAGE_KEY } from '@/features/memory/memory-store';
import { STORAGE_KEY, parseWorkspace } from '@/lib/workspace-storage';

const SYNC_LINKS_KEY = 'kavora.workspace.api-sync.v1';

type DeleteScope = 'chats' | 'memory' | 'all';

interface AiLearningResponse {
  ok?: boolean;
  preference?: {
    enabled?: boolean;
  };
}

const SCOPE_COPY: Record<DeleteScope, { title: string; copy: string; action: string }> = {
  chats: {
    title: 'Delete all chats?',
    copy: 'This permanently deletes every chat on this device and on the server. This cannot be undone.',
    action: 'Delete all chats',
  },
  memory: {
    title: 'Clear memory?',
    copy: 'This permanently clears every saved memory on this device and on the server. This cannot be undone.',
    action: 'Clear memory',
  },
  all: {
    title: 'Delete all data?',
    copy: 'This permanently deletes every chat, memory, and saved setting on this device and on the server. This cannot be undone.',
    action: 'Delete all data',
  },
};

/**
 * Purge local chat state so deleted chats never resurrect on reload: write
 * an empty workspace snapshot (preserving model/settings), clear thread
 * sync links, and notify any mounted workspace.
 */
function purgeChatsLocal(resetSettings = false): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const snapshot = raw ? parseWorkspace(raw) : null;
    const empty = snapshot
      ? {
          ...snapshot,
          threads: [],
          conversations: {},
          activeId: null,
          ...(resetSettings
            ? {
                modelId: 'kavora',
                settings: { systemInstructions: '', defaultExtendedThinking: false },
              }
            : {}),
        }
      : {
          version: 1 as const,
          threads: [],
          conversations: {},
          activeId: null,
          modelId: 'kavora',
          settings: { systemInstructions: '', defaultExtendedThinking: false },
        };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(empty));
  } catch {
    // Storage unavailable: the server delete already succeeded.
  }
  try {
    const raw = localStorage.getItem(SYNC_LINKS_KEY);
    if (raw) {
      try {
        const links = JSON.parse(raw) as Record<string, unknown>;
        localStorage.setItem(
          SYNC_LINKS_KEY,
          JSON.stringify({ ...links, threads: {} }),
        );
      } catch {
        localStorage.removeItem(SYNC_LINKS_KEY);
      }
    }
  } catch {
    // Ignore storage failures during cleanup.
  }
  try {
    window.dispatchEvent(new Event('kavora:chats-deleted'));
    window.dispatchEvent(new Event('kavora:workspace-sync'));
  } catch {
    // Non-browser runtime: nothing to notify.
  }
}

/** Clear the memory vault locally (empty array, not removed, so built-in defaults stay away). */
function purgeMemoryLocal(): void {
  try {
    localStorage.setItem(MEMORY_STORAGE_KEY, '[]');
  } catch {
    // Storage unavailable: the server delete already succeeded.
  }
  try {
    window.dispatchEvent(new Event('kavora:memory-cleared'));
  } catch {
    // Non-browser runtime: nothing to notify.
  }
}

/** Full local wipe: chats, memory, settings cache, and all sync links. */
function purgeAllLocal(): void {
  purgeChatsLocal(true);
  purgeMemoryLocal();
  try {
    localStorage.removeItem(SETTINGS_CACHE_KEY);
  } catch {
    // Ignore storage failures during cleanup.
  }
  try {
    localStorage.removeItem(SYNC_LINKS_KEY);
  } catch {
    // Ignore storage failures during cleanup.
  }
  try {
    window.dispatchEvent(new Event('kavora:data-deleted'));
  } catch {
    // Non-browser runtime: nothing to notify.
  }
}

function purgeLocalForScope(scope: DeleteScope): void {
  if (scope === 'chats') purgeChatsLocal();
  else if (scope === 'memory') purgeMemoryLocal();
  else purgeAllLocal();
}

export function PrivacySection() {
  const [pendingScope, setPendingScope] = useState<DeleteScope | null>(null);
  const [deleting, setDeleting] = useState(false);
  const deleteGuard = useRef(false);

  const [aiLearningEnabled, setAiLearningEnabled] = useState(false);
  const [loadingPreference, setLoadingPreference] = useState(true);
  const [savingPreference, setSavingPreference] = useState(false);
  const requestSeq = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/privacy/ai-learning', {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) return;
        const body = (await response.json()) as AiLearningResponse;
        if (!controller.signal.aborted && typeof body.preference?.enabled === 'boolean') {
          setAiLearningEnabled(body.preference.enabled);
        }
      })
      .catch(() => {
        // Fail closed to disabled when offline or unavailable.
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoadingPreference(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, []);

  useEffect(() => {
    const handleDataDeleted = () => {
      setAiLearningEnabled(false);
    };
    window.addEventListener('kavora:data-deleted', handleDataDeleted);
    return () => {
      window.removeEventListener('kavora:data-deleted', handleDataDeleted);
    };
  }, []);

  const handleToggleAiLearning = async (next: boolean) => {
    if (savingPreference) return;
    const previous = aiLearningEnabled;
    const seq = ++requestSeq.current;
    setAiLearningEnabled(next);
    setSavingPreference(true);

    try {
      const response = await fetch('/api/privacy/ai-learning', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ enabled: next, consentVersion: 'v1' }),
      });
      if (!response.ok) {
        throw new Error(`HTTP_${response.status}`);
      }
      const body = (await response.json()) as AiLearningResponse;
      if (seq === requestSeq.current && typeof body.preference?.enabled === 'boolean') {
        setAiLearningEnabled(body.preference.enabled);
      }
    } catch {
      if (seq === requestSeq.current) {
        setAiLearningEnabled(previous);
        toast.error('Could not update your AI learning preference. Please try again.');
      }
    } finally {
      if (seq === requestSeq.current) {
        setSavingPreference(false);
      }
    }
  };

  const confirmDelete = async () => {
    const scope = pendingScope;
    if (!scope || deleteGuard.current) return;
    deleteGuard.current = true;
    setDeleting(true);
    try {
      const session = readSupabaseSession();
      const response = await fetch('/api/user/delete-data', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(session ? { Authorization: `Bearer ${session.accessToken}` } : {}),
        },
        credentials: 'include',
        body: JSON.stringify({ scope }),
      });
      if (!response.ok) throw new Error(`Delete failed (${response.status}).`);
      await response.json().catch(() => null);
      // Only purge local state after the server confirmed the delete, so a
      // failed request never leaves the user with data in neither place.
      purgeLocalForScope(scope);
      setPendingScope(null);
      toast.success(
        scope === 'chats'
          ? 'All chats deleted'
          : scope === 'memory'
            ? 'Memory cleared'
            : 'All data deleted',
      );
    } catch {
      toast.error('Could not delete your data. Your data was kept. Please try again.');
    } finally {
      deleteGuard.current = false;
      setDeleting(false);
    }
  };

  const sheet = pendingScope ? SCOPE_COPY[pendingScope] : null;

  return (
    <div className="kv-settings-page">
      <SettingsHeader title="Privacy" backHref="/settings" />
      <div className="kv-settings-cards">
        <SettingsCard label="Your data">
          <p className="kv-settings-copy">
            Chats are stored on this device and may be synchronized to the workspace backend.
            When signed in, settings sync to your account. Use Data controls to export your data,
            or delete it below.
          </p>
        </SettingsCard>
        <SettingsCard label="AI improvement">
          <SettingsRow
            label="Help improve Kavora"
            value={loadingPreference ? 'Loading…' : undefined}
            icon={Sparkles}
            toggle={{
              checked: aiLearningEnabled,
              onChange: (next) => {
                void handleToggleAiLearning(next);
              },
            }}
          />
          <p className="kv-settings-note">
            Off by default. When enabled, completed answers may be checked asynchronously after
            delivery using sanitized claim searches against external web search providers, and
            derived quality candidates require review before any use. Normal chat speed is
            unchanged, and you can turn this off or delete your data at any time.
          </p>
        </SettingsCard>
        <SettingsCard label="Danger zone">
          <SettingsRow
            label="Delete all chats"
            icon={Trash2}
            danger
            onClick={() => {
              if (!deleting) setPendingScope('chats');
            }}
          />
          <SettingsRow
            label="Clear memory"
            icon={Brain}
            danger
            onClick={() => {
              if (!deleting) setPendingScope('memory');
            }}
          />
          <SettingsRow
            label="Delete all data"
            icon={Database}
            danger
            onClick={() => {
              if (!deleting) setPendingScope('all');
            }}
          />
        </SettingsCard>
      </div>
      <BottomSheet
        open={pendingScope !== null}
        onClose={() => setPendingScope(null)}
        title={sheet?.title ?? 'Delete data?'}
      >
        <p className="kv-settings-sheet-copy">{sheet?.copy ?? ''}</p>
        <div className="kv-settings-sheet-actions">
          <button
            type="button"
            className="kv-settings-sheet-button is-danger"
            disabled={deleting}
            onClick={() => void confirmDelete()}
          >
            {deleting ? 'Deleting…' : (sheet?.action ?? 'Delete')}
          </button>
          <button
            type="button"
            className="kv-settings-sheet-button"
            disabled={deleting}
            onClick={() => setPendingScope(null)}
          >
            Cancel
          </button>
        </div>
      </BottomSheet>
    </div>
  );
}
