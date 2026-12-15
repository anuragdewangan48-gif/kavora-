'use client';

import { useRef, useState } from 'react';
import { Download, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { SettingsCard } from '@/features/settings/SettingsCard';
import { SettingsHeader } from '@/features/settings/SettingsHeader';
import { SettingsRow } from '@/features/settings/SettingsRow';
import { BottomSheet } from '@/features/settings/BottomSheet';
import {
  SETTINGS_CACHE_KEY,
  parseStoredSettings,
  type KavoraSettings,
} from '@/features/settings/settings-schema';
import { readSupabaseSession } from '@/features/settings/use-settings';
import { MEMORY_STORAGE_KEY, parseMemories, type MemoryItem } from '@/features/memory/memory-store';
import { STORAGE_KEY, parseWorkspace } from '@/lib/workspace-storage';
import type { Message, WorkspaceSettings } from '@/types/workspace';

const SYNC_LINKS_KEY = 'kavora.workspace.api-sync.v1';
const EXPORT_VERSION = 1;

interface LocalChat {
  thread: { id: string; title: string; updatedAt: string; group: string; modelId: string };
  messages: Message[];
}

interface LocalArchive {
  chats: LocalChat[];
  memory: MemoryItem[];
  settings: { account: KavoraSettings; workspace: WorkspaceSettings };
}

interface ServerExport {
  version: number;
  chats: Array<{ thread: { id: string; updatedAt?: string }; messages: unknown[] }>;
  memory: Array<{ id: string }>;
  settings: unknown;
  counts: { chats: number; messages: number; memory: number };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isServerExport(value: unknown): value is ServerExport {
  if (!isRecord(value)) return false;
  if (value.version !== EXPORT_VERSION) return false;
  if (!Array.isArray(value.chats)) return false;
  if (!Array.isArray(value.memory) || !isRecord(value.settings)) return false;
  if (!isRecord(value.counts)) return false;
  return true;
}

/** djb2 checksum over the canonical archive (excludes exportedAt/checksum). */
function checksumFor(canonical: string): string {
  let hash = 5381;
  for (let index = 0; index < canonical.length; index += 1) {
    hash = ((hash << 5) + hash + canonical.charCodeAt(index)) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function exportStamp(exportedAt: string): string {
  return exportedAt.replace(/[:.]/g, '-').replace('T', '-').slice(0, 19);
}

/** Read the local workspace snapshot, memory vault, and settings cache. */
function readLocalArchive(): LocalArchive {
  let chats: LocalChat[] = [];
  let workspaceSettings: WorkspaceSettings = {
    systemInstructions: '',
    defaultExtendedThinking: false,
  };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const snapshot = raw ? parseWorkspace(raw) : null;
    if (snapshot) {
      workspaceSettings = snapshot.settings;
      chats = snapshot.threads.map((thread) => ({
        thread: {
          id: thread.id,
          title: thread.title,
          updatedAt: thread.updatedAt,
          group: thread.group,
          modelId: thread.modelId,
        },
        messages: snapshot.conversations[thread.id] ?? [],
      }));
    }
  } catch {
    chats = [];
  }

  let memory: MemoryItem[] = [];
  try {
    // Parse the raw value (not loadMemories) so built-in defaults are never
    // exported as if they were the user's own memories.
    memory = parseMemories(localStorage.getItem(MEMORY_STORAGE_KEY)) ?? [];
  } catch {
    memory = [];
  }

  let account: KavoraSettings = parseStoredSettings({});
  try {
    const raw = localStorage.getItem(SETTINGS_CACHE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed) && 'data' in parsed) account = parseStoredSettings(parsed.data);
    }
  } catch {
    account = parseStoredSettings({});
  }

  return { chats, memory, settings: { account, workspace: workspaceSettings } };
}

function sortChats<T extends { thread: { updatedAt?: string; id: string } }>(chats: T[]): T[] {
  return [...chats].sort((a, b) => {
    const byTime = (b.thread.updatedAt ?? '').localeCompare(a.thread.updatedAt ?? '');
    return byTime !== 0 ? byTime : a.thread.id.localeCompare(b.thread.id);
  });
}

/**
 * Merge server and local archives into one deterministic payload. Local
 * rows win on id collisions because they reflect the user's current view
 * (including offline edits); server-only rows are appended.
 */
function mergeArchives(local: LocalArchive, server: ServerExport | null) {
  const chatMap = new Map<string, { thread: unknown; messages: unknown[] }>();
  if (server) {
    for (const chat of server.chats) {
      const id = (chat.thread as { id?: unknown }).id;
      if (typeof id === 'string') chatMap.set(id, chat);
    }
  }
  for (const chat of local.chats) chatMap.set(chat.thread.id, chat);
  const chats = sortChats(
    [...chatMap.values()].map((chat) => ({
      thread: chat.thread as { id: string; updatedAt?: string },
      messages: chat.messages,
    })),
  );

  const memoryMap = new Map<string, unknown>();
  if (server) {
    for (const item of server.memory) {
      if (typeof item.id === 'string') memoryMap.set(item.id, item);
    }
  }
  for (const item of local.memory) memoryMap.set(item.id, item);
  const memory = [...memoryMap.values()].sort((a, b) =>
    (a as { id: string }).id.localeCompare((b as { id: string }).id),
  );

  const exportedAt = new Date().toISOString();
  const canonical = {
    version: EXPORT_VERSION,
    exportedAt,
    source: server ? 'server+local' : 'local',
    chats,
    memory,
    settings: {
      server: server?.settings ?? null,
      local: local.settings,
    },
    counts: {
      chats: chats.length,
      messages: chats.reduce((sum, chat) => sum + chat.messages.length, 0),
      memory: memory.length,
    },
  };
  const checksum = checksumFor(JSON.stringify(canonical));
  return {
    ...canonical,
    checksum,
    filename: `kavora-export-${exportStamp(exportedAt)}.json`,
  };
}

/** Trigger a browser download for a JSON payload. */
function downloadJson(filename: string, text: string): void {
  const blob = new Blob([text], { type: 'application/json; charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Revoke after the browser has had a chance to start the download.
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Purge local chat state so deleted chats never resurrect on reload: write
 * an empty workspace snapshot (preserving model/settings), clear thread
 * sync links, and notify any mounted workspace to re-hydrate.
 */
function purgeChatsLocal(): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const snapshot = raw ? parseWorkspace(raw) : null;
    const empty = snapshot
      ? { ...snapshot, threads: [], conversations: {}, activeId: null }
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

export function DataControlsSection() {
  const [exporting, setExporting] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const exportGuard = useRef(false);
  const deleteGuard = useRef(false);

  const handleExport = async () => {
    if (exportGuard.current) return;
    exportGuard.current = true;
    setExporting(true);
    try {
      const local = readLocalArchive();
      const session = readSupabaseSession();
      let server: ServerExport | null = null;
      if (session) {
        try {
          const response = await fetch('/api/user/export', {
            headers: { Authorization: `Bearer ${session.accessToken}` },
            credentials: 'include',
          });
          if (response.ok) {
            const parsed: unknown = await response.json();
            if (isServerExport(parsed)) server = parsed;
          }
        } catch {
          server = null;
        }
      }
      const archive = mergeArchives(local, server);
      const text = JSON.stringify(archive, null, 2);
      // Validate the payload round-trips as JSON before downloading.
      const roundTripped: unknown = JSON.parse(text);
      if (!isRecord(roundTripped) || roundTripped.version !== EXPORT_VERSION) {
        throw new Error('Export payload failed validation.');
      }
      downloadJson(archive.filename, text);
      if (session && !server) {
        toast.warning('Exported local data only — server data could not be loaded.');
      } else {
        toast.success(
          `Exported ${archive.counts.chats} chats and ${archive.counts.memory} memories`,
        );
      }
    } catch {
      toast.error('Could not export your data. Please try again.');
    } finally {
      exportGuard.current = false;
      setExporting(false);
    }
  };

  const confirmDelete = async () => {
    if (deleteGuard.current) return;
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
        body: JSON.stringify({ scope: 'chats' }),
      });
      if (!response.ok) throw new Error(`Delete failed (${response.status}).`);
      const result: unknown = await response.json();
      if (!isRecord(result) || result.ok !== true || result.scope !== 'chats') {
        throw new Error('Chat deletion was not confirmed.');
      }
      purgeChatsLocal();
      setConfirmOpen(false);
      toast.success('All your chats were deleted.');
    } catch {
      toast.error('Could not confirm chat deletion. Please try again.');
    } finally {
      deleteGuard.current = false;
      setDeleting(false);
    }
  };

  return (
    <div className="kv-settings-page">
      <SettingsHeader title="Data controls" backHref="/settings" />
      <div className="kv-settings-cards">
        <SettingsCard label="Data">
          <SettingsRow
            label="Export data as JSON"
            icon={Download}
            value={exporting ? 'Exporting…' : undefined}
            onClick={() => void handleExport()}
          />
          <SettingsRow
            label="Delete all chats"
            icon={Trash2}
            danger
            onClick={() => {
              if (!deleting) setConfirmOpen(true);
            }}
          />
        </SettingsCard>
        <p className="kv-settings-note">
          Export downloads a JSON archive of your chats, memories, and settings.
        </p>
      </div>
      <BottomSheet open={confirmOpen} onClose={() => setConfirmOpen(false)} title="Delete all chats?">
        <p className="kv-settings-sheet-copy">
          Permanently delete all chats? This can’t be undone.
        </p>
        <div className="kv-settings-sheet-actions">
          <button
            type="button"
            className="kv-settings-sheet-button is-danger"
            disabled={deleting}
            onClick={() => void confirmDelete()}
          >
            {deleting ? 'Deleting…' : 'Delete all chats'}
          </button>
          <button
            type="button"
            className="kv-settings-sheet-button"
            disabled={deleting}
            onClick={() => setConfirmOpen(false)}
          >
            Cancel
          </button>
        </div>
      </BottomSheet>
    </div>
  );
}
