import { resolveSecureSupabaseUrl } from '@/server/supabase/url-policy';
import { NO_STORE_HEADERS, getDatabaseForRequest, parseThreadQuery } from '@/server/db/repository';
import { withRequestOwner } from '@/server/db/request-owner';
import { getAuthedUser } from '@/server/supabase/user';
import {
  DEFAULT_SETTINGS,
  parseStoredSettings,
  storedSettingsData,
} from '@/features/settings/settings-schema';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/user/export
 *
 * Deterministic, auditable JSON archive of everything the server holds for
 * the request's workspace: chats (threads + ordered messages), memory
 * documents (RAG rows for the owner), and account settings (Supabase Auth
 * user, or defaults for guests). The client merges this with its localStorage
 * copy so guests and signed-in users both get a complete archive.
 *
 * Determinism: threads sort by updatedAt desc then id asc, messages by
 * sequence asc then id asc, and memory by id asc. The payload carries a
 * checksum over its canonical JSON so a downloaded archive can be verified
 * byte-for-byte.
 */

const PAGE_LIMIT = 100;
const EXPORT_VERSION = 1;

function persistenceUnavailableResponse(): Response {
  return Response.json(
    {
      error: { code: 'PERSISTENCE_UNAVAILABLE', message: 'Server persistence is not configured.' },
    },
    { status: 503, headers: NO_STORE_HEADERS },
  );
}

function supabaseConfig(): { url: string; key: string } | null {
  const url = resolveSecureSupabaseUrl(process.env);
  // Server-side persistence requires the service_role key. The anon key must
  // never be used here: direct table access is revoked from anon/authenticated
  // by the migrations (service_role-only grants). Missing credentials fail
  // closed: callers return 503 PERSISTENCE_UNAVAILABLE instead of silently
  // degrading or writing to the wrong role.
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  return url && key ? { url, key } : null;
}

function bearerToken(request: Request): string {
  const header = request.headers.get('authorization') ?? '';
  return header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
}

/** djb2 checksum over the canonical payload (excludes exportedAt/checksum). */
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

interface StoredSettingsRow {
  data?: unknown;
  settings?: unknown;
  version?: unknown;
  updated_at?: unknown;
}

/** Read the signed-in user's settings row (RLS via the user's own token). */
async function readAccountSettings(
  userId: string,
  token: string,
  signal: AbortSignal,
): Promise<{ settings: unknown; source: 'server' | 'defaults'; warning: string | null }> {
  const defaults = {
    appearance: { ...DEFAULT_SETTINGS.appearance },
    chat: { ...DEFAULT_SETTINGS.chat },
  };
  const config = supabaseConfig();
  if (!config || !token) {
    return { settings: defaults, source: 'defaults', warning: null };
  }
  try {
    const response = await fetch(
      `${config.url}/rest/v1/user_settings?user_id=eq.${encodeURIComponent(userId)}&select=data,settings,version,updated_at`,
      {
        headers: { apikey: config.key, Authorization: `Bearer ${token}` },
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        cache: 'no-store',
        redirect: 'error',
      },
    );
    if (!response.ok) throw new Error('Settings read failed');
    const rows = (await response.json()) as StoredSettingsRow[];
    const row = Array.isArray(rows) ? rows[0] : undefined;
    if (!row) return { settings: defaults, source: 'defaults', warning: null };
    return { settings: parseStoredSettings(storedSettingsData(row)), source: 'server', warning: null };
  } catch {
    return {
      settings: defaults,
      source: 'defaults',
      warning: 'Account settings could not be loaded; defaults were exported instead.',
    };
  }
}

interface RagRow {
  id?: unknown;
  title?: unknown;
  content?: unknown;
  tags?: unknown;
  owner_id?: unknown;
}

function unnamespaceId(ownerId: string, namespaced: string): string {
  const prefix = `${ownerId}:`;
  return namespaced.startsWith(prefix) ? namespaced.slice(prefix.length) : namespaced;
}

/**
 * Read the owner's memory documents from Supabase (service_role only table).
 * Best effort: failures surface as a warning, never as a failed export.
 */
async function readMemoryDocuments(
  ownerId: string,
  signal: AbortSignal,
): Promise<{ documents: unknown[]; warning: string | null }> {
  const config = supabaseConfig();
  if (!config) return { documents: [], warning: null };
  const documents: Array<{ id: string; title: string; category: string | null; content: string }> =
    [];
  try {
    for (let offset = 0; offset < 200; offset += 1000) {
      const response = await fetch(
        `${config.url}/rest/v1/kavora_rag_documents?select=id,title,content,tags,owner_id&owner_id=eq.${encodeURIComponent(ownerId)}&order=id.asc&limit=1000&offset=${offset}`,
        {
          headers: { apikey: config.key, Authorization: `Bearer ${config.key}` },
          signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
          cache: 'no-store',
          redirect: 'error',
        },
      );
      if (!response.ok) throw new Error('Memory read failed');
      const page = (await response.json()) as RagRow[];
      if (!Array.isArray(page)) throw new Error('Memory read failed');
      for (const row of page) {
        if (
          typeof row?.id !== 'string' ||
          typeof row.title !== 'string' ||
          typeof row.content !== 'string'
        ) {
          continue;
        }
        if (row.owner_id !== ownerId) continue;
        const tags = Array.isArray(row.tags) ? row.tags : [];
        documents.push({
          id: unnamespaceId(ownerId, row.id),
          title: row.title,
          category: typeof tags[0] === 'string' ? tags[0] : null,
          content: row.content,
        });
      }
      if (documents.length > 200) throw new Error('Memory export quota exceeded');
      if (page.length < 1000) break;
    }
    documents.sort((a, b) => a.id.localeCompare(b.id));
    return { documents, warning: null };
  } catch {
    return {
      documents,
      warning: 'Server memory documents could not be loaded; the archive may be incomplete.',
    };
  }
}

export async function GET(request: Request): Promise<Response> {
  if (!supabaseConfig()) return persistenceUnavailableResponse();
  return withRequestOwner(
    request,
    async (ownerId) => {
      const warnings: string[] = [];
      const database = await getDatabaseForRequest(ownerId, { signal: request.signal });

      // Chats: every thread with its ordered messages, paginated deterministically.
      const chats: Array<{ thread: unknown; messages: unknown[] }> = [];
      let threadCursor: string | null = null;
      for (;;) {
        const params = new URLSearchParams(`limit=${PAGE_LIMIT}`);
        if (threadCursor) params.set('cursor', threadCursor);
        const parsed = parseThreadQuery(params);
        if (!parsed.ok) {
          return Response.json(
            { error: { code: 'VALIDATION_ERROR', message: 'Invalid thread query.' } },
            { status: 400, headers: NO_STORE_HEADERS },
          );
        }
        const page = database.listThreads(ownerId, parsed.value);
        for (const summary of page.items) {
          const detail = database.getThreadDetail(ownerId, summary.id);
          const messages = [...detail.messages].sort(
            (a, b) => a.sequence - b.sequence || a.id.localeCompare(b.id),
          );
          chats.push({ thread: detail.thread, messages });
        }
        threadCursor = page.nextCursor;
        if (!threadCursor) break;
      }
      chats.sort((a, b) => {
        const threadA = a.thread as { updatedAt: string; id: string };
        const threadB = b.thread as { updatedAt: string; id: string };
        return (
          threadB.updatedAt.localeCompare(threadA.updatedAt) || threadA.id.localeCompare(threadB.id)
        );
      });

      // Memory documents for this owner (best effort, audited via warnings).
      const memory = await readMemoryDocuments(ownerId, request.signal);
      if (memory.warning) warnings.push(memory.warning);

      // Account settings for signed-in users; defaults for guests.
      const user = await getAuthedUser(request);
      const account = await readAccountSettings(
        user?.id ?? '',
        bearerToken(request),
        request.signal,
      );
      if (account.warning) warnings.push(account.warning);

      const exportedAt = new Date().toISOString();
      const messageCount = chats.reduce((sum, chat) => sum + chat.messages.length, 0);
      const canonical = {
        version: EXPORT_VERSION,
        exportedAt,
        source: 'server',
        ownerId,
        userId: user?.id ?? null,
        chats,
        memory: memory.documents,
        settings: { account: account.settings, source: account.source },
        counts: {
          chats: chats.length,
          messages: messageCount,
          memory: memory.documents.length,
        },
        warnings,
      };
      // Checksum covers the data only (never the export timestamp), so two
      // exports of identical data produce identical checksums.
      const { exportedAt: _exportedAt, ...checksumInput } = canonical;
      void _exportedAt;
      const checksum = checksumFor(JSON.stringify(checksumInput));
      const payload = { ...canonical, checksum };
      const filename = `kavora-export-${exportStamp(exportedAt)}.json`;
      const headers = new Headers(NO_STORE_HEADERS);
      headers.set('Content-Type', 'application/json; charset=utf-8');
      headers.set('Content-Disposition', `attachment; filename="${filename}"`);
      return new Response(JSON.stringify(payload, null, 2), { status: 200, headers });
    },
    { operation: 'read' },
  );
}
