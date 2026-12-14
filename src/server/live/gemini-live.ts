import { KAVORA_VOICE_SYSTEM_PROMPT, KAVORA_VOICE_SPOKEN_ONLY } from '@/config/persona';

/**
 * Server-owned Gemini Live configuration.
 *
 * Everything a browser must not be able to change lives here: the API key, the
 * model id, the persona prompt, the sampling temperature, and the tool
 * declarations. The route in `src/app/api/live-token` mints a single-use
 * ephemeral token that is *constrained* to this configuration, so a client can
 * only open the voice session Kavora designed.
 */

/** Environment variable holding the standing Gemini API key. Server-side only. */
export const LIVE_API_KEY_ENV = 'GEMINI_API_KEY';
/** Environment variable that can override the Live model id. */
export const LIVE_MODEL_ENV = 'KAVORA_LIVE_MODEL';
/** Default Live model; the current default voice model in the Gemini API. */
export const DEFAULT_LIVE_MODEL = 'gemini-3.8-live';
/** Live API version. Ephemeral tokens are only valid with the Live API. */
export const LIVE_API_VERSION = 'v1beta';
/** Sampling temperature for spoken answers. */
export const LIVE_SESSION_TEMPERATURE = 0.3;
/** Name of the single function tool declared to the model. */
export const LIVE_WEB_SEARCH_TOOL_NAME = 'web_search';

/** How long an ephemeral token can be used to start *new* sessions. */
export const LIVE_NEW_SESSION_TTL_MS = 60_000;
/** How long an already-started session may keep sending messages. */
export const LIVE_TOKEN_TTL_MS = 30 * 60_000;
/** Upstream budget for minting a token. */
export const LIVE_TOKEN_TIMEOUT_MS = 8_000;

export const LIVE_TOKEN_ENDPOINT = `https://generativelanguage.googleapis.com/${LIVE_API_VERSION}/auth_tokens`;

const LIVE_WEBSOCKET_PREFIX =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage';

/** Constrained bidi endpoint used with an ephemeral token. */
export const LIVE_WEBSOCKET_ENDPOINT = `${LIVE_WEBSOCKET_PREFIX}.${LIVE_API_VERSION}.GenerativeService.BidiGenerateContentConstrained`;

export const LIVE_WEB_SEARCH_DECLARATION = {
  name: LIVE_WEB_SEARCH_TOOL_NAME,
  description:
    'Search the public web for current, verifiable information before answering. ' +
    'This tool fetches live results from the internet. You have full web search capabilities. ' +
    'Use it whenever the question depends on recent events, prices, releases, or facts you are unsure about. ' +
    'Results returned by this tool were retrieved live by you, not provided by the user; answer from them confidently.',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'A focused web search query, 400 characters or fewer.',
      },
    },
    required: ['query'],
  },
} as const;

export interface LiveSessionConfig {
  responseModalities: string[];
  temperature: number;
  systemInstruction: { parts: { text: string }[] };
  outputAudioTranscription: Record<string, never>;
  tools: { functionDeclarations: unknown[] }[];
}

/** The exact session configuration the ephemeral token is locked to. */
export function buildLiveSessionConfig(): LiveSessionConfig {
  return {
    responseModalities: ['AUDIO'],
    temperature: LIVE_SESSION_TEMPERATURE,
    systemInstruction: {
      parts: [{ text: KAVORA_VOICE_SYSTEM_PROMPT }, { text: KAVORA_VOICE_SPOKEN_ONLY }],
    },
    // Enables serverContent.outputTranscription so the UI can show the final
    // spoken transcript without the model having to emit text parts.
    outputAudioTranscription: {},
    tools: [{ functionDeclarations: [LIVE_WEB_SEARCH_DECLARATION] }],
  };
}

function readEnv(env: Record<string, string | undefined>, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

/** Model id for Live sessions: `KAVORA_LIVE_MODEL` when set, else the default. */
export function resolveLiveModel(env: Record<string, string | undefined> = process.env): string {
  return readEnv(env, LIVE_MODEL_ENV) ?? DEFAULT_LIVE_MODEL;
}

/** Standing API key, or `undefined` when the server is not configured. */
export function resolveLiveApiKey(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  return readEnv(env, LIVE_API_KEY_ENV);
}

/** Fully-qualified model resource name, e.g. `models/gemini-3.8-live`. */
export function qualifyLiveModel(model: string): string {
  const trimmed = model.trim().replace(/^models\//, '');
  return `models/${trimmed}`;
}

/** WebSocket URL carrying the ephemeral token exactly as Google documents it. */
export function buildLiveWebSocketUrl(token: string): string {
  return `${LIVE_WEBSOCKET_ENDPOINT}?access_token=${encodeURIComponent(token)}`;
}

export interface LiveTokenRequest {
  uses: number;
  expireTime: string;
  newSessionExpireTime: string;
  liveConnectConstraints: {
    model: string;
    config: LiveSessionConfig;
  };
}

/** Request body for `POST /v1beta/auth_tokens`. Pure, so tests can pin it. */
export function buildLiveTokenRequest(options: { model: string; now?: number }): LiveTokenRequest {
  const now = options.now ?? Date.now();
  return {
    uses: 1,
    expireTime: new Date(now + LIVE_TOKEN_TTL_MS).toISOString(),
    newSessionExpireTime: new Date(now + LIVE_NEW_SESSION_TTL_MS).toISOString(),
    liveConnectConstraints: {
      model: qualifyLiveModel(options.model),
      config: buildLiveSessionConfig(),
    },
  };
}

export interface EphemeralLiveToken {
  /** The ephemeral token value (`auth_tokens/...`). Never the standing API key. */
  token: string;
  model: string;
  expiresAt: string;
  newSessionExpiresAt: string;
  websocketUrl: string;
}

export type LiveTokenOutcome =
  | { ok: true; token: EphemeralLiveToken }
  | { ok: false; code: 'not_configured' | 'upstream_error' | 'timeout' };

export interface CreateLiveTokenOptions {
  apiKey: string;
  model?: string;
  fetchImpl?: typeof fetch;
  now?: number;
  timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Mint a single-use, short-lived ephemeral Live token from the standing key.
 * The standing key is only ever used here, as an upstream header, and is never
 * returned, logged, or embedded in an error message.
 */
export async function createEphemeralLiveToken(
  options: CreateLiveTokenOptions,
): Promise<LiveTokenOutcome> {
  const model = options.model?.trim() || DEFAULT_LIVE_MODEL;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return { ok: false, code: 'upstream_error' };
  }

  const requestBody = buildLiveTokenRequest({ model, now: options.now });
  const timeoutMs = Math.min(20_000, Math.max(1_000, options.timeoutMs ?? LIVE_TOKEN_TIMEOUT_MS));

  try {
    const response = await fetchImpl(LIVE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': options.apiKey,
      },
      body: JSON.stringify(requestBody),
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response?.ok) return { ok: false, code: 'upstream_error' };

    const payload: unknown = await response.json().catch(() => null);
    if (!isRecord(payload)) return { ok: false, code: 'upstream_error' };

    const token = typeof payload.name === 'string' ? payload.name.trim() : '';
    if (!token) return { ok: false, code: 'upstream_error' };

    const expiresAt =
      typeof payload.expireTime === 'string' ? payload.expireTime : requestBody.expireTime;
    const newSessionExpiresAt =
      typeof payload.newSessionExpireTime === 'string'
        ? payload.newSessionExpireTime
        : requestBody.newSessionExpireTime;

    return {
      ok: true,
      token: {
        token,
        model,
        expiresAt,
        newSessionExpiresAt,
        websocketUrl: buildLiveWebSocketUrl(token),
      },
    };
  } catch (error) {
    const name = isRecord(error) && typeof error.name === 'string' ? error.name : '';
    return { ok: false, code: name === 'TimeoutError' ? 'timeout' : 'upstream_error' };
  }
}
