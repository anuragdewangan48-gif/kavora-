/**
 * Storage bridge between an opaque-origin interactive preview and the Studio
 * host page.
 *
 * Interactive previews run with `sandbox="allow-scripts"` and no
 * `allow-same-origin`, so the framed app has an opaque origin and its own
 * localStorage throws. Apps that need persistence (for example the To-Do
 * template) therefore ask the host over postMessage, and the host persists
 * each key namespaced by project id in the real origin's localStorage.
 *
 * The guest side lives in the To-Do template's script.js and mirrors the
 * request/response shape below: `{ type: 'kavora-studio-storage', id, op,
 * key, value? }` answered by `{ type: 'kavora-studio-storage-result', id,
 * op, key, value, ok }`. Everything crossing this boundary is validated
 * before it touches storage.
 */

export const STUDIO_STORAGE_REQUEST_TYPE = 'kavora-studio-storage';
export const STUDIO_STORAGE_RESULT_TYPE = 'kavora-studio-storage-result';

export type StudioStorageOp = 'get' | 'set' | 'remove';

export interface StudioStorageRequest {
  type: typeof STUDIO_STORAGE_REQUEST_TYPE;
  id: string;
  op: StudioStorageOp;
  key: string;
  value?: string;
}

export interface StudioStorageResult {
  type: typeof STUDIO_STORAGE_RESULT_TYPE;
  id: string;
  op: StudioStorageOp;
  key: string;
  value: string | null;
  ok: boolean;
}

export const MAX_STUDIO_STORAGE_KEY_LENGTH = 80;
export const MAX_STUDIO_STORAGE_VALUE_LENGTH = 200_000;
const STORAGE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function isValidStudioStorageKey(key: unknown): key is string {
  return (
    typeof key === 'string' &&
    key.length >= 1 &&
    key.length <= MAX_STUDIO_STORAGE_KEY_LENGTH &&
    STORAGE_KEY_PATTERN.test(key)
  );
}

/** Validate an untrusted postMessage payload before it reaches storage. */
export function parseStudioStorageRequest(value: unknown): StudioStorageRequest | null {
  if (!isRecord(value) || value.type !== STUDIO_STORAGE_REQUEST_TYPE) return null;
  if (typeof value.id !== 'string' || value.id.length < 1 || value.id.length > 64) return null;
  if (value.op !== 'get' && value.op !== 'set' && value.op !== 'remove') return null;
  if (!isValidStudioStorageKey(value.key)) return null;
  if (value.op === 'set') {
    if (typeof value.value !== 'string' || value.value.length > MAX_STUDIO_STORAGE_VALUE_LENGTH) {
      return null;
    }
    return {
      type: STUDIO_STORAGE_REQUEST_TYPE,
      id: value.id,
      op: 'set',
      key: value.key,
      value: value.value,
    };
  }
  return { type: STUDIO_STORAGE_REQUEST_TYPE, id: value.id, op: value.op, key: value.key };
}

export function buildStudioStorageResult(
  request: StudioStorageRequest,
  value: string | null,
  ok: boolean,
): StudioStorageResult {
  return {
    type: STUDIO_STORAGE_RESULT_TYPE,
    id: request.id,
    op: request.op,
    key: request.key,
    value: ok ? value : null,
    ok,
  };
}

/** Host-side storage key for one project-namespaced guest key. */
export function studioStorageHostKey(projectId: string, key: string): string {
  return `kavora.studio.storage.${projectId}.${key}`;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * Apply one validated request to a storage backend. Never throws: a blocked
 * or full localStorage reports `ok: false` so the guest can fall back to
 * in-memory storage instead of losing the user's work silently.
 */
export function applyStudioStorageRequest(
  storage: StorageLike,
  projectId: string,
  request: StudioStorageRequest,
): StudioStorageResult {
  const hostKey = studioStorageHostKey(projectId, request.key);
  try {
    if (request.op === 'get') {
      return buildStudioStorageResult(request, storage.getItem(hostKey), true);
    }
    if (request.op === 'set') {
      storage.setItem(hostKey, request.value ?? '');
      return buildStudioStorageResult(request, null, true);
    }
    storage.removeItem(hostKey);
    return buildStudioStorageResult(request, null, true);
  } catch {
    return buildStudioStorageResult(request, null, false);
  }
}
