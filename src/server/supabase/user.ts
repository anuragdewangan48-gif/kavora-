/**
 * Resolve the signed-in Supabase Auth user for a request.
 *
 * The client sends its Supabase access token as `Authorization: Bearer …`.
 * The token is verified against Supabase Auth (`GET /auth/v1/user`); guests
 * (no Authorization header) are distinct from failed verification.
 */

export interface AuthedUser {
  id: string;
  email: string | null;
  userMetadata: Record<string, unknown>;
}

import { resolveSecureSupabaseUrl } from './url-policy';

function supabaseConfig(): { url: string; key: string } | null {
  // HTTPS is required in production (loopback HTTP only in dev/test) so the
  // service-role key and user bearer token are never sent over plain HTTP.
  const url = resolveSecureSupabaseUrl(process.env);
  // Server-side auth verification requires the service_role key. The anon key
  // must never be used here: direct table access is revoked from
  // anon/authenticated by the migrations (service_role-only grants). Missing
  // credentials fail closed instead of silently using the weaker anon key.
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  return url && key ? { url, key } : null;
}

type RequestAuth =
  | { status: 'guest' | 'invalid' | 'unavailable' }
  | { status: 'authenticated'; user: AuthedUser };

/** For destructive operations, a failed lookup must not look like a guest. */
export async function resolveRequestAuth(request: Request): Promise<RequestAuth> {
  const header = request.headers.get('authorization');
  if (header === null) return { status: 'guest' };
  const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  if (!token) return { status: 'invalid' };
  const config = supabaseConfig();
  if (!config) return { status: 'unavailable' };
  try {
    const response = await fetch(`${config.url}/auth/v1/user`, {
      headers: { apikey: config.key, Authorization: `Bearer ${token}` },
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]),
      cache: 'no-store',
      redirect: 'error',
    });
    if (response.status === 401 || response.status === 403) return { status: 'invalid' };
    if (!response.ok) return { status: 'unavailable' };
    const user = (await response.json()) as {
      id?: unknown;
      email?: unknown;
      user_metadata?: unknown;
    };
    if (typeof user.id !== 'string' || user.id.length === 0) return { status: 'unavailable' };
    const metadata =
      user.user_metadata &&
      typeof user.user_metadata === 'object' &&
      !Array.isArray(user.user_metadata)
        ? (user.user_metadata as Record<string, unknown>)
        : {};
    return {
      status: 'authenticated',
      user: {
        id: user.id,
        email: typeof user.email === 'string' ? user.email : null,
        userMetadata: metadata,
      },
    };
  } catch {
    return { status: 'unavailable' };
  }
}

export async function getAuthedUser(request: Request): Promise<AuthedUser | null> {
  const auth = await resolveRequestAuth(request);
  return auth.status === 'authenticated' ? auth.user : null;
}
