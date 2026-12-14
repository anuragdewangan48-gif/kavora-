import { KAVORA_VOICE_SYSTEM_PROMPT, KAVORA_VOICE_SPOKEN_ONLY } from '@/config/persona';

/**
 * Browser-side Gemini Live protocol surface.
 *
 * Only data shapes and pure helpers live here so the session controller and the
 * UI stay testable without a real WebSocket, microphone, or network.
 */

/** The only states the mic control is allowed to show. */
export type LiveVoiceState = 'idle' | 'listening' | 'speaking';

/** Allowlisted, actionable failures; raw upstream/server messages are never rendered. */
export type LiveVoiceFailureCode =
  | 'permission_denied'
  | 'unavailable'
  | 'tool_failed'
  | 'disabled'
  | 'not_configured'
  | 'rate_limited'
  | 'upstream_error'
  | 'owner_unauthorized'
  | 'identity_unavailable';

/** Who a transcript line came from. */
export type LiveTranscriptRole = 'user' | 'assistant';

export interface LiveTranscript {
  role: LiveTranscriptRole;
  text: string;
}

/** Response of `POST /api/live-token`. The standing API key is never part of it. */
export interface LiveTokenResponse {
  token: string;
  model: string;
  /** Server-built constrained WebSocket URL; the preferred way to connect. */
  websocketUrl?: string;
  apiVersion?: string;
  expiresAt?: string;
  newSessionExpiresAt?: string;
}

/** Last-resort endpoint if a token response omits `websocketUrl`. */
export const LIVE_WEBSOCKET_FALLBACK_ENDPOINT =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained';

/** Browser -> Gemini realtime audio format (16 kHz mono PCM, base64). */
export const LIVE_INPUT_MIME_TYPE = 'audio/pcm;rate=16000';
/** Gemini -> browser audio format (24 kHz mono PCM, base64). */
export const LIVE_OUTPUT_MIME_TYPE = 'audio/pcm;rate=24000';

/** Mirrors `LIVE_WEB_SEARCH_TOOL_NAME` on the server. */
export const LIVE_WEB_SEARCH_TOOL = 'web_search';
/** Server route that runs the search tool for a voice session. */
export const LIVE_TOOL_ROUTE = '/api/live-tool';
/** Server route that mints ephemeral tokens. */
export const LIVE_TOKEN_ROUTE = '/api/live-token';

/** Required spoken footer when the voice session cannot verify anything. */
export const LIVE_VOICE_FAILURE_MESSAGE = "I couldn't find reliable info on that.";
/** Shown when the browser blocks the microphone. */
export const LIVE_VOICE_PERMISSION_MESSAGE =
  'Microphone access is blocked. Allow the microphone in your browser settings, then try again.';
/** Shown when an unclassified startup failure occurs. */
export const LIVE_VOICE_UNAVAILABLE_MESSAGE = 'Voice is not available right now.';
export const LIVE_VOICE_NOT_CONFIGURED_MESSAGE =
  'Voice is not configured on this server. Ask the site owner to configure Gemini Live.';
export const LIVE_VOICE_DISABLED_MESSAGE =
  'Voice is disabled on this server. Ask the site owner to enable it.';
export const LIVE_VOICE_RATE_LIMIT_MESSAGE =
  'Too many voice sessions were started. Wait a moment, then try again.';
export const LIVE_VOICE_UPSTREAM_MESSAGE =
  'Gemini Live could not be reached. Check the server configuration and try again shortly.';
export const LIVE_VOICE_OWNER_MESSAGE =
  'Your voice session could not be verified. Refresh the page and try again.';
export const LIVE_VOICE_IDENTITY_MESSAGE =
  'Voice identity is not configured on this server. Ask the site owner to fix it.';

/** Fixed user-facing copy for each allowlisted failure. */
export function liveVoiceFailureMessage(code: LiveVoiceFailureCode): string {
  switch (code) {
    case 'permission_denied':
      return LIVE_VOICE_PERMISSION_MESSAGE;
    case 'tool_failed':
      return LIVE_VOICE_FAILURE_MESSAGE;
    case 'disabled':
      return LIVE_VOICE_DISABLED_MESSAGE;
    case 'not_configured':
      return LIVE_VOICE_NOT_CONFIGURED_MESSAGE;
    case 'rate_limited':
      return LIVE_VOICE_RATE_LIMIT_MESSAGE;
    case 'upstream_error':
      return LIVE_VOICE_UPSTREAM_MESSAGE;
    case 'owner_unauthorized':
      return LIVE_VOICE_OWNER_MESSAGE;
    case 'identity_unavailable':
      return LIVE_VOICE_IDENTITY_MESSAGE;
    default:
      return LIVE_VOICE_UNAVAILABLE_MESSAGE;
  }
}

export const LIVE_WEB_SEARCH_DECLARATION = {
  name: LIVE_WEB_SEARCH_TOOL,
  description:
    'Search the public web for current, verifiable information before answering. ' +
    'Use it whenever the question depends on recent events, prices, releases, or facts you are unsure about.',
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

/** `live` voice sessions are audio-only; text always comes from transcription. */
export interface LiveSetupMessage {
  setup: {
    model: string;
    generationConfig: {
      responseModalities: string[];
      temperature: number;
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } };
    };
    systemInstruction: { parts: { text: string }[] };
    outputAudioTranscription: Record<string, never>;
    inputAudioTranscription: Record<string, never>;
    tools: { functionDeclarations: unknown[] }[];
  };
}

/** Default voice for the Kavora persona. */
export const LIVE_VOICE_NAME = 'Kore';
/** Same temperature the server locks into the ephemeral token. */
export const LIVE_TEMPERATURE = 0.3;

/**
 * First message after the socket opens. The ephemeral token already constrains
 * the session configuration server-side; sending it again keeps a session that
 * is opened with a plain key (local development) behaving identically.
 */
export function buildLiveSetupMessage(model: string): LiveSetupMessage {
  const qualified = model.startsWith('models/') ? model : `models/${model}`;
  return {
    setup: {
      model: qualified,
      generationConfig: {
        responseModalities: ['AUDIO'],
        temperature: LIVE_TEMPERATURE,
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: LIVE_VOICE_NAME } },
        },
      },
      systemInstruction: {
        parts: [{ text: KAVORA_VOICE_SYSTEM_PROMPT }, { text: KAVORA_VOICE_SPOKEN_ONLY }],
      },
      // Asked for by product: spoken answers plus a text transcript of them.
      outputAudioTranscription: {},
      inputAudioTranscription: {},
      tools: [{ functionDeclarations: [LIVE_WEB_SEARCH_DECLARATION] }],
    },
  };
}

/** Connect URL: prefer the server-built one, otherwise rebuild from the token. */
export function buildLiveSocketUrl(token: string, websocketUrl?: string): string {
  if (websocketUrl && websocketUrl.startsWith('wss://')) return websocketUrl;
  return `${LIVE_WEBSOCKET_FALLBACK_ENDPOINT}?access_token=${encodeURIComponent(token)}`;
}

export interface LiveInlineData {
  mimeType?: string;
  data?: string;
}

export interface LivePart {
  text?: string;
  inlineData?: LiveInlineData;
  /** Gemini reasoning parts. These must never reach the UI. */
  thought?: boolean;
}

export interface LiveBlob {
  mimeType?: string;
  data?: string;
}

export interface LiveServerMessage {
  setupComplete?: Record<string, unknown>;
  serverContent?: {
    modelTurn?: { parts?: LivePart[] };
    outputTranscription?: { text?: string };
    inputTranscription?: { text?: string };
    turnComplete?: boolean;
    interrupted?: boolean;
    generationComplete?: boolean;
  };
  toolCall?: {
    functionCalls?: {
      id?: string;
      name?: string;
      args?: Record<string, unknown>;
    }[];
  };
  toolCallCancellation?: { ids?: string[] };
  goAway?: { timeLeft?: string };
}

/** Parse a socket frame, tolerating malformed text without throwing. */
export function parseLiveServerMessage(raw: string): LiveServerMessage | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as LiveServerMessage;
  } catch {
    return null;
  }
}

/**
 * Drop every thought part. Reasoning tokens are internal: they are never spoken,
 * never transcribed into the chat, and never rendered as status.
 */
export function dropThoughtParts(parts: readonly LivePart[] | undefined): LivePart[] {
  if (!parts) return [];
  return parts.filter((part) => part?.thought !== true);
}

/** Base64 PCM chunks to play back for one model turn. */
export function extractAudioChunks(message: LiveServerMessage): string[] {
  const parts = dropThoughtParts(message.serverContent?.modelTurn?.parts);
  const chunks: string[] = [];
  for (const part of parts) {
    const data = part.inlineData?.data;
    const mimeType = part.inlineData?.mimeType ?? '';
    if (typeof data === 'string' && data.length > 0 && mimeType.startsWith('audio/pcm')) {
      chunks.push(data);
    }
  }
  return chunks;
}

/**
 * Text worth showing the user: only the official output transcription.
 * Model text parts are ignored (they can carry reasoning), so thought content
 * can never reach the chat.
 */
export function extractTranscription(message: LiveServerMessage): string {
  const text = message.serverContent?.outputTranscription?.text;
  return typeof text === 'string' ? text : '';
}

/** True when the message closes the current spoken turn. */
export function isTurnComplete(message: LiveServerMessage): boolean {
  return message.serverContent?.turnComplete === true;
}

export interface LiveFunctionCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** Function calls requested by the model, with unknown shapes discarded. */
export function extractFunctionCalls(message: LiveServerMessage): LiveFunctionCall[] {
  const calls = message.toolCall?.functionCalls ?? [];
  const result: LiveFunctionCall[] = [];
  for (const call of calls) {
    if (!call || typeof call.name !== 'string' || !call.name) continue;
    result.push({
      id: typeof call.id === 'string' && call.id ? call.id : call.name,
      name: call.name,
      args: call.args && typeof call.args === 'object' ? call.args : {},
    });
  }
  return result;
}

/** `sendToolResponse` frame for one completed tool execution. */
export function buildToolResponseMessage(
  responses: { id: string; name: string; response: unknown }[],
): { toolResponse: { functionResponses: { id: string; name: string; response: unknown }[] } } {
  return { toolResponse: { functionResponses: responses } };
}

/** True when a tool result carries no usable sources. */
export function isLiveToolResultEmpty(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null) return true;
  const record = payload as Record<string, unknown>;
  const sources = Array.isArray(record.sources) ? record.sources : [];
  return record.ok !== true || sources.length === 0;
}

/** Distinguish a blocked microphone from every other startup failure. */
export function isPermissionDeniedError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  const message = (error as { message?: unknown }).message;
  if (name === 'NotAllowedError' || name === 'SecurityError') return true;
  return typeof message === 'string' && /permission|denied|not allowed/i.test(message);
}
