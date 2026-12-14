// @vitest-environment node
/**
 * Spec-driven TDD tests for Task 1: Server-side Groq Whisper LPU transcription
 * multiplexed onto `POST /api/tools` (`action: 'voice.transcribe'`) in strict
 * compliance with AGENTS.md Rule 1 (Zero New Routes) and Rule 4 (Zero Secret Leakage).
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as postTools, resetToolsGuards } from '@/app/api/tools/route';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';

const SITE = 'https://kavora.example.com';
const GROQ_SECRET = 'gsk_secret_whisper_key_9988776655';

function makeWavBytes(sampleCount = 320): Uint8Array<ArrayBuffer> {
  const buffer = new ArrayBuffer(44 + sampleCount * 2);
  const view = new DataView(buffer);
  const write = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) view.setUint8(offset + i, str.charCodeAt(i));
  };
  write(0, 'RIFF');
  view.setUint32(4, 36 + sampleCount * 2, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, sampleCount * 2, true);
  return new Uint8Array(buffer);
}

function multipartTranscribeRequest(
  audioBytes: Uint8Array<ArrayBuffer>,
  options: {
    origin?: string;
    language?: string;
    prompt?: string;
    mimeType?: string;
    ip?: string;
  } = {},
): Request {
  const form = new FormData();
  form.set('action', 'voice.transcribe');
  const blob = new Blob([audioBytes], { type: options.mimeType ?? 'audio/wav' });
  form.set('audio', blob, 'speech.wav');
  if (options.language) form.set('language', options.language);
  if (options.prompt) form.set('prompt', options.prompt);

  return new Request(`${SITE}/api/tools`, {
    method: 'POST',
    headers: {
      origin: options.origin ?? SITE,
      'x-real-ip': options.ip ?? '203.0.113.44',
    },
    body: form,
  });
}

beforeEach(() => {
  resetRateLimitStore();
  resetToolsGuards();
  vi.stubEnv('GROQ_API_KEY', GROQ_SECRET);
  vi.stubEnv('KAVORA_SERVER_PROVIDERS', 'on');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetRateLimitStore();
  resetToolsGuards();
});

describe('POST /api/tools voice.transcribe (Groq Whisper LPU)', () => {
  it('adds zero new route directories under src/app/api/**', () => {
    const apiDirs = readdirSync(join(process.cwd(), 'src/app/api')).sort();
    expect(apiDirs).toEqual([
      'attachments',
      'chat',
      'favicon',
      'health',
      'internal',
      'live-token',
      'live-tool',
      'privacy',
      'rag',
      'research',
      'settings',
      'telemetry',
      'threads',
      'tools',
      'user',
      'visuals',
      'workspace',
    ]);
  });

  it('transcribes multipart audio via Groq whisper-large-v3-turbo without exposing GROQ_API_KEY', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${GROQ_SECRET}`);
      const upstreamForm = init?.body as FormData;
      expect(upstreamForm).toBeInstanceOf(FormData);
      expect(upstreamForm.get('model')).toBe('whisper-large-v3-turbo');
      expect(upstreamForm.get('response_format')).toBe('json');
      expect(upstreamForm.get('language')).toBe('en');
      expect(upstreamForm.get('prompt')).toBe('Kavora, refraction');
      const file = upstreamForm.get('file');
      expect(file).toBeInstanceOf(Blob);
      return Response.json({ text: 'What is refraction?' });
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await postTools(
      multipartTranscribeRequest(makeWavBytes(), {
        language: 'en-IN',
        prompt: 'Kavora, refraction',
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const raw = await response.text();
    expect(raw).not.toContain(GROQ_SECRET);
    const body = JSON.parse(raw) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      action: 'voice.transcribe',
      text: 'What is refraction?',
      model: 'whisper-large-v3-turbo',
    });
    expect(typeof body.durationMs).toBe('number');
  });

  it('rejects cross-origin multipart transcription requests with 403 before calling Groq', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);

    const response = await postTools(
      multipartTranscribeRequest(makeWavBytes(), { origin: 'https://evil.example' }),
    );
    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns 503 when GROQ_API_KEY is unconfigured or KAVORA_SERVER_PROVIDERS=off', async () => {
    vi.stubEnv('GROQ_API_KEY', '');
    const missingKeyRes = await postTools(multipartTranscribeRequest(makeWavBytes()));
    expect(missingKeyRes.status).toBe(503);
    await expect(missingKeyRes.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'TRANSCRIPTION_UNAVAILABLE' },
    });

    vi.stubEnv('GROQ_API_KEY', GROQ_SECRET);
    vi.stubEnv('KAVORA_SERVER_PROVIDERS', 'off');
    const disabledRes = await postTools(multipartTranscribeRequest(makeWavBytes()));
    expect(disabledRes.status).toBe(503);
  });

  it('sanitizes upstream Groq errors and never leaks secret keys or upstream error bodies', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => {
        return new Response(`Invalid token ${GROQ_SECRET}: upstream internal stack`, {
          status: 502,
        });
      }),
    );

    const response = await postTools(multipartTranscribeRequest(makeWavBytes()));
    expect(response.status).toBe(502);
    const raw = await response.text();
    expect(raw).not.toContain(GROQ_SECRET);
    expect(raw).not.toContain('upstream internal stack');
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(GROQ_SECRET);
  });

  it('rejects unsupported MIME types or empty audio payloads with 400', async () => {
    const badMime = await postTools(
      multipartTranscribeRequest(makeWavBytes(), { mimeType: 'application/pdf' }),
    );
    expect(badMime.status).toBe(400);

    const emptyAudio = await postTools(multipartTranscribeRequest(new Uint8Array(0)));
    expect(emptyAudio.status).toBe(400);
  });
});
