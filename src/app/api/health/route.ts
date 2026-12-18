import { MODELS } from '@/lib/models';
import { getEngineMode, resolveProviderConnection } from '@/lib/ai/engine';
import { isBuiltInLiveEnabled, providers, type Provider } from '@/lib/ai/provider-client';
import {
  checkRateLimit,
  checkRateLimitAsync,
  getClientKey,
  isServerProvidersEnabled,
  withRateLimitHeaders,
  type RateLimitResult,
} from '@/lib/ai/rate-limit';
import { evaluateProductionReadiness } from '@/server/config/prod-env-check';

async function buildProbeResponse(): Promise<Response> {
  const connection = resolveProviderConnection('kavora');
  const configuredPrimary = process.env.KAVORA_PRIMARY_PROVIDER?.trim();
  const fallbackProvider: Provider =
    configuredPrimary && Object.hasOwn(providers, configuredPrimary)
      ? (configuredPrimary as Provider)
      : process.env.NVIDIA_API_KEY?.trim()
        ? 'nvidia'
        : process.env.GEMINI_API_KEY?.trim()
          ? 'gemini'
          : ((Object.keys(providers) as Provider[]).find((candidate) =>
              Boolean(process.env[providers[candidate].env]?.trim()),
            ) ?? 'gemini');
  const provider = connection?.provider ?? fallbackProvider;
  const model = connection?.model ?? providers[provider].models[0];
  let status: 'ok' | 'auth' | 'model_not_found' | 'quota' | 'network' = 'network';

  if (connection) {
    try {
      const headers: Record<string, string> =
        provider === 'gemini'
          ? { 'x-goog-api-key': connection.apiKey }
          : provider === 'anthropic'
            ? { 'x-api-key': connection.apiKey, 'anthropic-version': '2023-06-01' }
            : { Authorization: `Bearer ${connection.apiKey}` };
      const response = await fetch(
        `${providers[connection.provider].base}/models/${encodeURIComponent(connection.model)}`,
        {
          method: 'GET',
          headers,
          cache: 'no-store',
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        },
      );
      status = response.ok
        ? 'ok'
        : response.status === 401 || response.status === 403
          ? 'auth'
          : response.status === 404
            ? 'model_not_found'
            : response.status === 429
              ? 'quota'
              : 'network';
      await response.body?.cancel();
    } catch {
      status = 'network';
    }
  }

  return Response.json(
    { provider, model, keyPresent: Boolean(connection), status },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

function isAuthorizedProbe(request: Request): boolean {
  if (new URL(request.url).searchParams.get('probe') !== '1') return false;
  const expected = process.env.KAVORA_OWNER_SECRET;
  const supplied = request.headers.get('x-kavora-owner');
  return Boolean(expected && supplied && supplied === expected);
}

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function buildRateLimitedResponse(rate: RateLimitResult): Response {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'Retry-After': String(Math.max(1, Math.ceil(rate.retryAfterMs / 1000))),
  });
  withRateLimitHeaders(headers, rate);
  return Response.json(
    {
      status: 'rate_limited',
      ready: false,
      error: {
        code: 'RATE_LIMITED',
        message:
          'Too many health check requests. Please try again after the rate-limit window resets.',
      },
    },
    { status: 429, headers },
  );
}

function buildHealthResponse(rate: RateLimitResult): Response {
  const readiness = evaluateProductionReadiness(process.env);
  const httpStatus = readiness.ready ? 200 : 503;
  const headers = new Headers({
    'Cache-Control': 'no-store',
  });
  withRateLimitHeaders(headers, rate);
  // Opt-in debug aid: booleans only, never key values or key text.
  const lanes =
    process.env.KAVORA_DEBUG_HEALTH === 'on'
      ? {
          nvidia: Boolean(process.env.NVIDIA_API_KEY?.trim()),
          gemini: Boolean(process.env.GEMINI_API_KEY?.trim()),
          groq: Boolean(process.env.GROQ_API_KEY?.trim()),
          openai: Boolean(process.env.OPENAI_API_KEY?.trim()),
          anthropic: Boolean(process.env.ANTHROPIC_API_KEY?.trim()),
          openrouter: Boolean(process.env.OPENROUTER_API_KEY?.trim()),
          tavily:
            Boolean(process.env.TAVILY_SEARCH_API_KEY?.trim()) ||
            Boolean(process.env.TAVILY_API_KEY?.trim()),
          builtIn: isBuiltInLiveEnabled(),
          serverProviders: isServerProvidersEnabled(),
        }
      : null;

  return Response.json(
    {
      status: readiness.ready ? 'ok' : 'unavailable',
      ready: readiness.ready,
      environment: readiness.environment,
      subsystems: {
        ownerIdentity: Boolean(readiness.subsystems.ownerIdentity),
        persistence: Boolean(readiness.subsystems.persistence),
        verifiedAccounts: Boolean(readiness.subsystems.verifiedAccounts),
        distributedRateLimit: Boolean(readiness.subsystems.distributedRateLimit),
        ragServerSync: Boolean(readiness.subsystems.ragServerSync),
        secretHygiene: Boolean(readiness.subsystems.secretHygiene),
      },
      issues: readiness.issues,
      warnings: readiness.warnings,
      mode: getEngineMode(),
      models: MODELS,
      ...(lanes ? { lanes } : {}),
    },
    { status: httpStatus, headers },
  );
}

function buildFallbackErrorResponse(): Response {
  return Response.json(
    {
      status: 'unavailable',
      ready: false,
      issues: ['HEALTH_CHECK_ERROR'],
    },
    {
      status: 503,
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}

export function GET(): Response;
export function GET(request: Request): Promise<Response>;
export function GET(request?: Request): Response | Promise<Response> {
  if (!request) {
    try {
      const rate = checkRateLimit('health:anonymous');
      if (!rate.allowed) return buildRateLimitedResponse(rate);
      return buildHealthResponse(rate);
    } catch {
      return buildFallbackErrorResponse();
    }
  }

  return (async (): Promise<Response> => {
    try {
      const clientIp = getClientKey(request);
      const rate = await checkRateLimitAsync(`health:${clientIp}`);
      if (!rate.allowed) return buildRateLimitedResponse(rate);
      if (isAuthorizedProbe(request)) return await buildProbeResponse();
      return buildHealthResponse(rate);
    } catch {
      return buildFallbackErrorResponse();
    }
  })();
}
