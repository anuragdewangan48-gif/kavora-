import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatStream } from '@/lib/ai/engine';
import type { ValidatedChatRequest } from '@/lib/ai/validation';

type Event = { type: string; [key: string]: unknown };

async function answerOffline(
  content: string,
): Promise<{ answer: string; events: Event[]; fetchImpl: ReturnType<typeof vi.fn> }> {
  const request: ValidatedChatRequest = {
    messages: [{ role: 'user', content }],
    modelId: 'kavora',
    extendedThinking: false,
  };
  const fetchImpl = vi.fn<typeof fetch>();
  const stream = createChatStream(request, {
    allowServerProviders: false,
    headers: new Headers({ 'x-kavora-default-live': 'false' }),
    fetchImpl,
  });
  const raw = await new Response(stream).text();
  const events = raw
    .split(/\r?\n\r?\n/)
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice(6)) as Event);
  const answer = events
    .filter((event) => event.type === 'delta')
    .map((event) => String(event.content))
    .join('');
  return { answer, events, fetchImpl };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('offline social replies', () => {
  it('answers a greeting warmly with a light emoji instead of an offline-coverage error', async () => {
    const { answer, events, fetchImpl } = await answerOffline('Hi!');

    expect(answer).toBe('Hey! What can I help with today? 👋');
    expect(events.at(-1)?.type).toBe('done');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('handles a user emoji as a greeting instead of sending it through offline research', async () => {
    const { answer, fetchImpl } = await answerOffline('Hi 😊');

    expect(answer).toBe('Hey! What can I help with today? 👋');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('answers a personal greeting honestly without pretending to have feelings', async () => {
    const { answer, fetchImpl } = await answerOffline('How are you?');

    expect(answer).toBe("I'm here and ready to help—thanks for asking. How are you? 🙂");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('acknowledges thanks with a natural, restrained emoji', async () => {
    const { answer, fetchImpl } = await answerOffline('Thanks a lot!');

    expect(answer).toBe("You're welcome! 😊");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('answers an identity question instead of treating it as a generic greeting', async () => {
    const { answer, fetchImpl } = await answerOffline('Who are you?');

    expect(answer).toContain("I'm Kavora");
    expect(answer).toContain('AI assistant');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
