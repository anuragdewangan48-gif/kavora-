import { resolveSecureSupabaseUrl } from './url-policy';

/** Server-side PostgREST access. Fail closed when unconfigured or unavailable. */
function config() {
  // Server-side persistence requires the service_role key. The anon key must
  // never be used here: direct table access is revoked from anon/authenticated
  // by the migrations (service_role-only grants). Missing credentials fail
  // closed (isSupabaseConfigured() returns false). In production, callers that
  // reach getDatabaseForRequest() receive 503 PERSISTENCE_UNAVAILABLE instead
  // of degrading to in-memory storage. In development, they fall back to the
  // in-memory database.
  // HTTPS is required in production (loopback HTTP only in dev/test) so the
  // service-role key is never sent over plain HTTP.
  const url = resolveSecureSupabaseUrl(process.env);
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  return url && key ? { url, key } : null;
}

export function isSupabaseConfigured(): boolean {
  return !!config();
}

function requestSignal(parent?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(10_000);
  return parent ? AbortSignal.any([parent, deadline]) : deadline;
}

export async function supabaseUpsert(
  table: string,
  rows: Record<string, unknown>[],
): Promise<boolean> {
  const settings = config();
  if (!settings || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) return false;
  if (!rows.length) return true;
  try {
    const response = await fetch(`${settings.url}/rest/v1/${table}`, {
      method: 'POST',
      headers: {
        apikey: settings.key,
        Authorization: `Bearer ${settings.key}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal',
      },
      body: JSON.stringify(rows),
      cache: 'no-store',
      redirect: 'error',
      signal: requestSignal(),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export type SupabaseSelectResult<T> = { ok: true; data: T[] } | { ok: false; error: Error };

/** Read rows without conflating an empty table with an unavailable database. */
export async function supabaseSelectResult<T>(
  table: string,
  query = '',
): Promise<SupabaseSelectResult<T>> {
  const settings = config();
  if (!settings) return { ok: false, error: new Error('Supabase is not configured.') };
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table))
    return { ok: false, error: new Error('Invalid Supabase table name.') };
  try {
    const response = await fetch(
      `${settings.url}/rest/v1/${table}${query ? `?${query.replace(/^\?/, '')}` : ''}`,
      {
        headers: { apikey: settings.key, Authorization: `Bearer ${settings.key}` },
        cache: 'no-store',
        redirect: 'error',
        signal: requestSignal(),
      },
    );
    if (!response.ok)
      return { ok: false, error: new Error(`Supabase read failed (HTTP ${response.status}).`) };
    const data: unknown = await response.json();
    if (!Array.isArray(data))
      return { ok: false, error: new Error('Supabase returned a malformed read response.') };
    return { ok: true, data: data as T[] };
  } catch {
    return { ok: false, error: new Error('Supabase read failed.') };
  }
}

/** Backward-compatible best-effort helper for callers that historically expected [] on errors.
 * @deprecated For callers that need to distinguish empty data from database unavailability,
 * use {@link supabaseSelectResult} instead. This function returns [] on error — it cannot
 * distinguish an empty table from a database outage.
 */
export async function supabaseSelect<T>(table: string, query = ''): Promise<T[]> {
  const result = await supabaseSelectResult<T>(table, query);
  return result.ok ? result.data : [];
}

export type SupabaseRpcResult<T> = { ok: true; data: T } | { ok: false; error: Error };

export type AllowlistedSupabaseRpc =
  | 'kavora_replace_rag_documents'
  | 'kavora_delete_rag_documents'
  | 'kavora_delete_owner_data'
  | 'kavora_kcie_get_preference'
  | 'kavora_kcie_set_preference'
  | 'kavora_kcie_enqueue_pending_evaluations'
  | 'kavora_kcie_get_evaluation_input'
  | 'kavora_kcie_save_evaluation_result'
  | 'kavora_kcie_fail_evaluation';

/** Call an allowlisted Postgres function without exposing backend details. */
export async function supabaseRpc<T>(
  fn: AllowlistedSupabaseRpc,
  args: Record<string, unknown>,
  options: { signal?: AbortSignal } = {},
): Promise<SupabaseRpcResult<T>> {
  const settings = config();
  if (!settings) return { ok: false, error: new Error('Supabase is not configured.') };
  try {
    const response = await fetch(`${settings.url}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: {
        apikey: settings.key,
        Authorization: `Bearer ${settings.key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
      cache: 'no-store',
      redirect: 'error',
      signal: requestSignal(options.signal),
    });
    if (!response.ok) {
      return { ok: false, error: new Error(`Supabase RPC failed (HTTP ${response.status}).`) };
    }
    return { ok: true, data: (await response.json()) as T };
  } catch {
    return { ok: false, error: new Error('Supabase RPC failed.') };
  }
}

export async function supabaseDelete(
  table: string,
  id: string,
  ownerId?: string,
): Promise<boolean> {
  const settings = config();
  if (!settings || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) return false;
  try {
    const query =
      ownerId !== undefined
        ? `id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(ownerId)}`
        : `id=eq.${encodeURIComponent(id)}`;
    const response = await fetch(`${settings.url}/rest/v1/${table}?${query}`, {
      method: 'DELETE',
      headers: { apikey: settings.key, Authorization: `Bearer ${settings.key}` },
      cache: 'no-store',
      redirect: 'error',
      signal: requestSignal(),
    });
    return response.ok;
  } catch {
    return false;
  }
}
