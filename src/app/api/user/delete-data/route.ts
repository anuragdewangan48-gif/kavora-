import { z } from 'zod';
import { RepositoryError } from '@/server/db/repository';
import { withRequestOwner } from '@/server/db/request-owner';
import { resolveRequestAuth } from '@/server/supabase/user';
import { isSupabaseConfigured, supabaseRpc } from '@/server/supabase/client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const scopeSchema = z.object({ scope: z.enum(['chats', 'memory', 'all']).optional() }).strict();
type Scope = 'chats' | 'memory' | 'all';
/**
 * The database RPC still reports how many legacy artifact rows it detached or
 * removed. Those counts are tolerated on the wire but not surfaced, because the
 * Artifact feature is no longer part of the product.
 */
type DeleteCounts = {
  threads: number; messages: number;
  artifacts?: number; artifactsDetached?: number;
  memoryDocuments: number; settings: boolean;
};

function invalidScopeResponse(message = 'scope must be one of: chats, memory, all.'): Response {
  return Response.json({ error: { code: 'VALIDATION_ERROR', message } }, {
    status: 400, headers: { 'Cache-Control': 'no-store' },
  });
}

async function deleteOwnerData(
  ownerId: string,
  scope: Scope,
  settingsUserId: string | null,
  signal: AbortSignal,
): Promise<DeleteCounts> {
  if (!isSupabaseConfigured()) {
    throw new RepositoryError(503, 'PERSISTENCE_UNAVAILABLE', 'Durable deletion is unavailable.');
  }
  const result = await supabaseRpc<DeleteCounts>('kavora_delete_owner_data', {
    p_owner_id: ownerId,
    p_scope: scope,
    p_settings_user_id: settingsUserId,
  }, { signal });
  const data = result.ok ? result.data : null;
  if (!data || ['threads', 'messages', 'memoryDocuments'].some(
    (key) => !Number.isSafeInteger(data[key as keyof DeleteCounts]) || Number(data[key as keyof DeleteCounts]) < 0,
  ) || typeof data.settings !== 'boolean') {
    throw new RepositoryError(503, 'PERSISTENCE_UNAVAILABLE', 'Atomic owner-data deletion failed.');
  }
  return data;
}

async function handleDelete(request: Request, scope: Scope): Promise<Response> {
  return withRequestOwner(request, async (ownerId) => {
    // Settings are keyed by Supabase Auth user, which is distinct from the
    // signed anonymous workspace cookie. Never infer one identity from the other.
    let settingsUserId: string | null = null;
    if (scope === 'all') {
      const auth = await resolveRequestAuth(request);
      if (auth.status === 'invalid') {
        return Response.json(
          { error: { code: 'AUTH_REQUIRED', message: 'Sign in again to delete all data.' } },
          { status: 401, headers: { 'Cache-Control': 'no-store' } },
        );
      }
      if (auth.status === 'unavailable') {
        throw new RepositoryError(503, 'AUTH_UNAVAILABLE', 'Could not verify account identity.');
      }
      if (auth.status === 'authenticated') settingsUserId = auth.user.id;
    }
    const counts = await deleteOwnerData(ownerId, scope, settingsUserId, request.signal);
    return Response.json({ ok: true, scope, deleted: counts, deletedAt: new Date().toISOString() });
  }, { operation: 'write' });
}

/** POST /api/user/delete-data — optional JSON `{ scope?: 'chats' | 'memory' | 'all' }`. */
export async function POST(request: Request): Promise<Response> {
  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > 4096) return Response.json({ error: 'Payload too large' }, { status: 413 });
  let body: unknown = {};
  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > 4096) {
      return Response.json({ error: 'Payload too large' }, { status: 413 });
    }
    if (raw.trim()) body = JSON.parse(raw);
  } catch {
    return invalidScopeResponse('Request body must contain valid JSON.');
  }
  const parsed = scopeSchema.safeParse(body);
  if (!parsed.success) return invalidScopeResponse();
  return handleDelete(request, parsed.data.scope ?? 'all');
}

/** DELETE /api/user/delete-data — optional `?scope=`, defaulting to a full wipe. */
export async function DELETE(request: Request): Promise<Response> {
  const scope = new URL(request.url).searchParams.get('scope') ?? 'all';
  const parsed = z.enum(['chats', 'memory', 'all']).safeParse(scope);
  if (!parsed.success) return invalidScopeResponse();
  return handleDelete(request, parsed.data);
}
