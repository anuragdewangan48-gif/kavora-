import { resolveSecureSupabaseUrl } from '@/server/supabase/url-policy';
import {
  DEFAULT_SETTINGS,
  SETTINGS_MAX_BODY_BYTES,
  mergeSettings,
  parseStoredSettings,
  settingsPatchSchema,
  storedSettingsData,
} from '@/features/settings/settings-schema';
import {
  createRateLimiter,
  rateLimitResponse,
  withRateLimitHeaders,
  readJsonBody,
} from '@/lib/ai/rate-limit';
import { getAuthedUser } from '@/server/supabase/user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 30 requests per minute per signed-in user. */
const settingsRateLimiter = createRateLimiter({
  prefix: 'settings',
  limit: 30,
  windowMs: 60_000,
});

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const;

function unauthorizedResponse(): Response {
  return Response.json(
    { error: { code: 'UNAUTHORIZED', message: 'Sign in to sync your settings.' } },
    { status: 401, headers: NO_STORE_HEADERS },
  );
}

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
  // This server-only key verifies the Supabase session and identifies the
  // project. Settings reads/writes still forward the user's Bearer token, so
  // the authenticated user_settings grants and owner-scoped RLS policies
  // apply instead of bypassing RLS. Missing credentials fail closed.
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  return url && key ? { url, key } : null;
}

interface StoredRow {
  data?: unknown;
  settings?: unknown;
  version?: unknown;
  updated_at?: unknown;
  field_versions?: unknown;
}

type SettingsOperation = 'select' | 'insert' | 'update';

type SettingsFieldPath =
  | 'appearance.theme'
  | 'appearance.textSize'
  | 'chat.responseStyle'
  | 'chat.defaultExtendedThinking'
  | 'chat.webSearchDefault'
  | 'chat.deepResearchDefault'
  | 'chat.systemInstructions';

type FieldVersions = Partial<Record<SettingsFieldPath, { at: number; id: string }>>;

const SETTINGS_FIELD_PATHS: ReadonlyArray<{
  section: 'appearance' | 'chat';
  key: string;
  path: SettingsFieldPath;
}> = [
  { section: 'appearance', key: 'theme', path: 'appearance.theme' },
  { section: 'appearance', key: 'textSize', path: 'appearance.textSize' },
  { section: 'chat', key: 'responseStyle', path: 'chat.responseStyle' },
  { section: 'chat', key: 'defaultExtendedThinking', path: 'chat.defaultExtendedThinking' },
  { section: 'chat', key: 'webSearchDefault', path: 'chat.webSearchDefault' },
  { section: 'chat', key: 'deepResearchDefault', path: 'chat.deepResearchDefault' },
  { section: 'chat', key: 'systemInstructions', path: 'chat.systemInstructions' },
];

function parseFieldVersions(value: unknown): FieldVersions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const parsed: FieldVersions = {};
  for (const { path } of SETTINGS_FIELD_PATHS) {
    const entry = (value as Record<string, unknown>)[path];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const { at, id } = entry as { at?: unknown; id?: unknown };
    if (
      typeof at === 'number' &&
      Number.isSafeInteger(at) &&
      typeof id === 'string' &&
      /^[A-Za-z0-9._:-]{8,128}$/.test(id)
    ) {
      parsed[path] = { at, id };
    }
  }
  return parsed;
}

/** Keep Supabase diagnostics useful without logging upstream details or secrets. */
async function logSupabaseRejection(
  operation: SettingsOperation,
  response: Response,
): Promise<void> {
  const payload: unknown = await response.json().catch(() => null);
  const error =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as { code?: unknown; message?: unknown })
      : {};
  const code =
    typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : undefined;
  const message = typeof error.message === 'string' ? error.message.toLowerCase() : '';
  const reason =
    code === '42703' || /column .+ does not exist/.test(message)
      ? 'missing_column'
      : /row[- ]level security/.test(message)
        ? 'row_level_security'
        : code === '42501' || /permission denied|insufficient privilege/.test(message)
          ? 'insufficient_privilege'
          : code === '23505' || /duplicate key|unique constraint/.test(message)
            ? 'unique_constraint'
            : code === '23502' || /not-null constraint|not null constraint/.test(message)
              ? 'not_null_constraint'
              : code === '23503' || /foreign key constraint/.test(message)
                ? 'foreign_key_constraint'
                : 'supabase_rejection';

  console.error('[settings] Supabase settings request rejected', {
    operation,
    status: response.status,
    ...(code ? { code } : {}),
    reason,
  });
}

/**
 * Read the user's settings row through PostgREST, forwarding the user's own
 * access token so Row Level Security applies as that user.
 */
async function readStoredRow(
  userId: string,
  token: string,
  signal: AbortSignal,
): Promise<{
  data: unknown;
  version: number;
  updatedAt: string | null;
  fieldVersions: Record<string, { at: number; id: string }>;
} | null> {
  const config = supabaseConfig();
  if (!config) return null;
  try {
    const response = await fetch(
      `${config.url}/rest/v1/user_settings?user_id=eq.${encodeURIComponent(userId)}&select=data,settings,version,updated_at,field_versions`,
      {
        headers: { apikey: config.key, Authorization: `Bearer ${token}` },
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        cache: 'no-store',
        redirect: 'error',
      },
    );
    if (!response.ok) {
      await logSupabaseRejection('select', response);
      throw new Error('Settings read failed');
    }
    const rows = (await response.json()) as StoredRow[];
    const row = Array.isArray(rows) ? rows[0] : undefined;
    if (!row) return null;
    return {
      data: storedSettingsData(row),
      version: typeof row.version === 'number' ? row.version : 1,
      updatedAt: typeof row.updated_at === 'string' ? row.updated_at : null,
      fieldVersions: parseFieldVersions(row.field_versions),
    };
  } catch {
    throw new Error('Settings read failed');
  }
}

type SettingsWriteResult =
  | { status: 'saved'; updatedAt: string | null }
  | { status: 'conflict' }
  | { status: 'unavailable' };

/** Compare-and-swap the settings row; never overwrite a newer version. */
async function writeStoredRow(
  userId: string,
  token: string,
  data: unknown,
  version: number,
  expectedVersion: number | null,
  fieldVersions: FieldVersions,
  signal: AbortSignal,
): Promise<SettingsWriteResult> {
  const config = supabaseConfig();
  if (!config) return { status: 'unavailable' };
  try {
    const existing = expectedVersion !== null;
    const query = existing
      ? `?user_id=eq.${encodeURIComponent(userId)}&version=eq.${expectedVersion}`
      : '';
    const response = await fetch(`${config.url}/rest/v1/user_settings${query}`, {
      method: existing ? 'PATCH' : 'POST',
      headers: {
        apikey: config.key,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Prefer: existing
          ? 'return=representation'
          : 'resolution=ignore-duplicates,return=representation',
      },
      body: JSON.stringify(
        existing
          ? {
              user_id: userId,
              owner_id: userId,
              data,
              settings: data,
              version,
              field_versions: fieldVersions,
            }
          : [
              {
                user_id: userId,
                owner_id: userId,
                data,
                settings: data,
                version,
                field_versions: fieldVersions,
              },
            ],
      ),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      cache: 'no-store',
      redirect: 'error',
    });
    if (response.status === 409) return { status: 'conflict' };
    if (!response.ok) {
      await logSupabaseRejection(existing ? 'update' : 'insert', response);
      return { status: 'unavailable' };
    }
    const rows = (await response.json()) as StoredRow[];
    const row = Array.isArray(rows) ? rows[0] : undefined;
    // Conditional updates and ignore-duplicates inserts both return zero rows
    // when another writer won the race.
    if (!row) return { status: 'conflict' };
    return {
      status: 'saved',
      updatedAt: typeof row.updated_at === 'string' ? row.updated_at : null,
    };
  } catch {
    console.error('[settings] Supabase settings request failed', {
      operation: expectedVersion === null ? 'insert' : 'update',
      reason: 'transport_failure',
    });
    return { status: 'unavailable' };
  }
}

function versionConflictResponse(headers: Headers, currentVersion?: number): Response {
  return Response.json(
    {
      error: {
        code: 'VERSION_CONFLICT',
        message: 'Settings changed in another session. Reload them before saving again.',
        ...(currentVersion === undefined ? {} : { currentVersion }),
      },
    },
    { status: 409, headers },
  );
}

function bearerToken(request: Request): string {
  const header = request.headers.get('authorization') ?? '';
  return header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
}

function settingsWriteOrder(
  request: Request,
): { clientUpdatedAt: number; clientWriteId: string } | null {
  const rawAt = request.headers.get('x-settings-write-at');
  const rawId = request.headers.get('x-settings-write-id');
  // Older clients and internal callers remain compatible; they are ordered by
  // server arrival time and cannot supply an unvalidated conflict key.
  if (rawAt === null && rawId === null) {
    return { clientUpdatedAt: Date.now(), clientWriteId: `server-${crypto.randomUUID()}` };
  }
  if (
    rawAt === null ||
    rawId === null ||
    !/^\d{1,16}$/.test(rawAt) ||
    !/^[A-Za-z0-9._:-]{8,128}$/.test(rawId)
  ) {
    return null;
  }
  const clientUpdatedAt = Number(rawAt);
  const now = Date.now();
  if (
    !Number.isSafeInteger(clientUpdatedAt) ||
    clientUpdatedAt < 0 ||
    clientUpdatedAt > now + 5 * 60_000
  ) {
    return null;
  }
  return { clientUpdatedAt, clientWriteId: rawId };
}

function countSettingsFields(patch: ReturnType<typeof settingsPatchSchema.parse>): number {
  const sections = patch as Record<string, Record<string, unknown> | undefined>;
  return SETTINGS_FIELD_PATHS.reduce(
    (count, { section, key }) =>
      count + Number(Boolean(sections[section] && Object.hasOwn(sections[section]!, key))),
    0,
  );
}

function acceptNewerFields(
  patch: ReturnType<typeof settingsPatchSchema.parse>,
  currentVersions: FieldVersions,
  incoming: { clientUpdatedAt: number; clientWriteId: string },
): { patch: ReturnType<typeof settingsPatchSchema.parse>; fieldVersions: FieldVersions } {
  const accepted: ReturnType<typeof settingsPatchSchema.parse> = {};
  const fieldVersions: FieldVersions = { ...currentVersions };
  const acceptedSections = accepted as Record<string, Record<string, unknown>>;
  const patchSections = patch as Record<string, Record<string, unknown> | undefined>;

  for (const { section, key, path } of SETTINGS_FIELD_PATHS) {
    const sectionPatch = patchSections[section];
    if (!sectionPatch || !Object.hasOwn(sectionPatch, key)) continue;
    const previous = currentVersions[path];
    const isOlder = previous
      ? incoming.clientUpdatedAt < previous.at ||
        (incoming.clientUpdatedAt === previous.at && incoming.clientWriteId <= previous.id)
      : false;
    if (isOlder) continue;
    acceptedSections[section] ??= {};
    acceptedSections[section][key] = sectionPatch[key];
    fieldVersions[path] = { at: incoming.clientUpdatedAt, id: incoming.clientWriteId };
  }
  return { patch: accepted, fieldVersions };
}

/**
 * GET /api/settings
 *
 * Returns the server defaults merged with the signed-in user's saved data.
 * Guests receive 401; the client falls back to its local cache.
 */
export async function GET(request: Request): Promise<Response> {
  const user = await getAuthedUser(request);
  if (!user) return unauthorizedResponse();
  if (!supabaseConfig()) return persistenceUnavailableResponse();

  const rateLimit = await settingsRateLimiter.checkAsync(user.id);
  const headers = new Headers(NO_STORE_HEADERS);
  withRateLimitHeaders(headers, rateLimit);
  if (!rateLimit.allowed) {
    const response = rateLimitResponse(
      rateLimit,
      'Too many settings requests. Please try again after the rate-limit window resets.',
    );
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }

  let stored: Awaited<ReturnType<typeof readStoredRow>>;
  try {
    stored = await readStoredRow(user.id, bearerToken(request), request.signal);
  } catch {
    return Response.json(
      { error: { code: 'STORAGE_UNAVAILABLE', message: 'Settings could not be loaded.' } },
      { status: 503, headers },
    );
  }
  const data = stored
    ? parseStoredSettings(stored.data)
    : {
        ...DEFAULT_SETTINGS,
        appearance: { ...DEFAULT_SETTINGS.appearance },
        chat: { ...DEFAULT_SETTINGS.chat },
      };
  const version = stored?.version ?? 1;
  headers.set('ETag', `"${version}"`);
  return Response.json({ data, version, updatedAt: stored?.updatedAt ?? null }, { headers });
}

/**
 * PATCH /api/settings
 *
 * Accepts a partial settings object, validates it against the strict schema
 * (unknown keys rejected), merges it over the stored data, and persists it.
 * Bodies over 8KB are rejected before parsing.
 */
export async function PATCH(request: Request): Promise<Response> {
  const user = await getAuthedUser(request);
  if (!user) return unauthorizedResponse();
  if (!supabaseConfig()) return persistenceUnavailableResponse();

  const rateLimit = await settingsRateLimiter.checkAsync(user.id);
  const headers = new Headers(NO_STORE_HEADERS);
  withRateLimitHeaders(headers, rateLimit);
  if (!rateLimit.allowed) {
    const response = rateLimitResponse(
      rateLimit,
      'Too many settings requests. Please try again after the rate-limit window resets.',
    );
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }

  const body = await readJsonBody(request, SETTINGS_MAX_BODY_BYTES);
  if (!body.ok) {
    return Response.json(
      {
        error: {
          code: body.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'VALIDATION_ERROR',
          message: body.message,
        },
      },
      { status: body.status, headers },
    );
  }

  const parsed = settingsPatchSchema.safeParse(body.value);
  if (!parsed.success) {
    return Response.json(
      {
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid settings payload.',
          details: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            code: issue.code,
            message: issue.message,
          })),
        },
      },
      { status: 400, headers },
    );
  }

  const writeOrder = settingsWriteOrder(request);
  if (!writeOrder) {
    return Response.json(
      { error: { code: 'VALIDATION_ERROR', message: 'Invalid settings mutation order.' } },
      { status: 400, headers },
    );
  }

  let stored: Awaited<ReturnType<typeof readStoredRow>>;
  try {
    stored = await readStoredRow(user.id, bearerToken(request), request.signal);
  } catch {
    return Response.json(
      { error: { code: 'STORAGE_UNAVAILABLE', message: 'Settings could not be loaded.' } },
      { status: 503, headers },
    );
  }

  const rawIfMatch = request.headers.get('if-match');
  let clientVersion: number | null = null;
  if (rawIfMatch !== null) {
    const match = rawIfMatch.trim().match(/^(?:W\/)?(?:"(\d+)"|(\d+))$/);
    const version = match ? Number(match[1] ?? match[2]) : Number.NaN;
    if (!Number.isSafeInteger(version) || version < 1) {
      return Response.json(
        { error: { code: 'VALIDATION_ERROR', message: 'Invalid If-Match version.' } },
        { status: 400, headers },
      );
    }
    clientVersion = version;
  }
  const currentVersion = stored?.version ?? 1;
  if (clientVersion !== null && clientVersion !== currentVersion) {
    return versionConflictResponse(headers, currentVersion);
  }

  const current = stored ? parseStoredSettings(stored.data) : DEFAULT_SETTINGS;
  const { patch: acceptedPatch, fieldVersions } = acceptNewerFields(
    parsed.data,
    stored?.fieldVersions ?? {},
    writeOrder,
  );
  if (!acceptedPatch.appearance && !acceptedPatch.chat) {
    headers.set('ETag', `"${currentVersion}"`);
    return Response.json(
      {
        data: current,
        version: currentVersion,
        updatedAt: stored?.updatedAt ?? null,
        accepted: false,
      },
      { headers },
    );
  }

  const merged = mergeSettings(current, acceptedPatch);
  const version = currentVersion + 1;
  const saved = await writeStoredRow(
    user.id,
    bearerToken(request),
    merged,
    version,
    stored?.version ?? null,
    fieldVersions,
    request.signal,
  );
  if (saved.status === 'conflict') return versionConflictResponse(headers);
  if (saved.status === 'unavailable') {
    return Response.json(
      { error: { code: 'STORAGE_UNAVAILABLE', message: 'Settings could not be saved right now.' } },
      { status: 503, headers },
    );
  }
  headers.set('ETag', `"${version}"`);
  return Response.json(
    {
      data: merged,
      version,
      updatedAt: saved.updatedAt ?? new Date().toISOString(),
      accepted: countSettingsFields(acceptedPatch) === countSettingsFields(parsed.data),
    },
    { headers },
  );
}
