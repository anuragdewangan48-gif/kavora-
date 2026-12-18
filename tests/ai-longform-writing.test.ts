/**
 * Deep-answer writing engine evaluation.
 *
 * MOCK EVALUATION: the upstream provider is a scripted fake. These cases
 * measure what Kavora SENDS to the provider for everyday versus deep turns:
 * when the professional long-form writing contract is attached, when it is
 * deliberately withheld (so simple answers stay short), and that the contract
 * itself carries the researched quality rules (answer-first, anti-slop
 * blocklist, shared Markdown structure, honesty). They do not measure model
 * intelligence against a real provider; that needs a live keyed evaluation.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  KAVORA_LONGFORM_WRITING_RULES,
  KAVORA_RESPONSE_FORMATTING,
  KAVORA_SYSTEM_PROMPT,
  KAVORA_VOICE_SYSTEM_PROMPT,
} from '@/config/persona';
import { createChatStream, systemPromptFor } from '@/lib/ai/engine';
import { MODELS } from '@/lib/models';
import { detectAnswerDepth, latestUserContent } from '@/lib/ai/longform-intent';
import type { ValidatedChatRequest } from '@/lib/ai/validation';

const OPENAI_KEY = 'sk-longform-eval-key-0001';
const CONTRACT_MARKER = 'Deep-answer writing contract';

const sse = (frames: unknown[]) =>
  new Response(
    frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );

async function drain(stream: ReadableStream<Uint8Array>): Promise<void> {
  await new Response(stream).text();
}

type Json = Record<string, unknown>;

/** The first upstream call that carries a chat-completions body. */
function chatBody(upstream: ReturnType<typeof vi.fn>): Json {
  for (const call of upstream.mock.calls) {
    const init = call[1] as RequestInit | undefined;
    if (typeof init?.body === 'string') {
      const body = JSON.parse(init.body) as Json;
      if (Array.isArray(body.messages)) return body;
    }
  }
  return {};
}

function systemPromptOf(body: Json): string {
  const messages = (body.messages as Array<{ role: string; content: string }>) ?? [];
  return messages.find((message) => message.role === 'system')?.content ?? '';
}

async function runByok(
  upstream: ReturnType<typeof vi.fn>,
  messages: ValidatedChatRequest['messages'],
  extra: Partial<ValidatedChatRequest> = {},
): Promise<void> {
  const request: ValidatedChatRequest = {
    messages,
    modelId: 'kavora',
    extendedThinking: false,
    providerConfig: { provider: 'openai', apiKey: OPENAI_KEY },
    ...extra,
  };
  vi.stubGlobal('fetch', upstream);
  try {
    await drain(createChatStream(request));
  } finally {
    vi.unstubAllGlobals();
  }
}

const user = (content: string): ValidatedChatRequest['messages'] => [{ role: 'user', content }];

describe('detectAnswerDepth (src/lib/ai/longform-intent.ts)', () => {
  it('treats explicit depth requests as deep', () => {
    for (const text of [
      'Write a comprehensive report on the history of civil aviation.',
      'Give me a detailed analysis of the 2008 financial crisis.',
      'Explain in depth how jet engines work.',
      'I need an essay about renewable energy.',
      'Do a deep dive into Rust ownership.',
      'Give me a complete guide to sourdough baking.',
      'Tell me everything about the Roman Empire.',
      'Make it detailed.',
      'Compare and contrast SQL and NoSQL databases.',
      'Write me a professional roadmap for migrating to Kubernetes.',
    ]) {
      expect(detectAnswerDepth(text), text).toBe('deep');
    }
  });

  it('keeps everyday questions, greetings, and code requests concise', () => {
    for (const text of [
      'What is the capital of France?',
      'thanks',
      'hi',
      'write a function to reverse a string',
      'fix this bug: undefined is not a function',
      'What is 2 + 2?',
      'ok',
      '',
    ]) {
      expect(detectAnswerDepth(text), text).toBe('everyday');
    }
  });

  it('does not over-trigger on bare topic words', () => {
    // "guide me", "analysis", "trade-offs", "nuance" alone must not force
    // report structure on short conversational turns.
    expect(detectAnswerDepth('guide me through this stack trace')).toBe('everyday');
    expect(detectAnswerDepth('what is the nuance here?')).toBe('everyday');
    expect(detectAnswerDepth('any trade-offs I should know?')).toBe('everyday');
  });

  it('treats multi-part questions in substantial messages as deep', () => {
    const multi =
      'I am choosing a database for a new analytics product. What are the trade-offs between columnar and row stores? How does each behave under heavy write load? And which one is easier to operate at small scale?';
    expect(detectAnswerDepth(multi)).toBe('deep');
  });

  it('honors Think mode and the Detailed response style as flags', () => {
    expect(detectAnswerDepth('what is X?', { extendedThinking: true })).toBe('deep');
    expect(detectAnswerDepth('what is X?', { responseStyle: 'detailed' })).toBe('deep');
    // A standing Concise preference suppresses heuristic triggers but never an
    // explicit in-message depth request.
    expect(
      detectAnswerDepth(
        'I have three questions about onboarding: what does the trial include? How long is support? And can I export my data?',
        { responseStyle: 'concise' },
      ),
    ).toBe('everyday');
    expect(detectAnswerDepth('write a comprehensive report', { responseStyle: 'concise' })).toBe(
      'deep',
    );
    expect(detectAnswerDepth('what is X?')).toBe('everyday');
  });

  it('extracts the latest user content from a transcript', () => {
    expect(
      latestUserContent([
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'reply' },
        { role: 'user', content: 'last question' },
      ]),
    ).toBe('last question');
    expect(latestUserContent([])).toBe('');
  });
});

describe('deep-answer writing contract content', () => {
  it('leads with the answer and develops in a professional order', () => {
    expect(KAVORA_LONGFORM_WRITING_RULES).toContain('Lead with the answer');
    expect(KAVORA_LONGFORM_WRITING_RULES).toContain('No preamble');
    expect(KAVORA_LONGFORM_WRITING_RULES).toContain('trade-offs with a clear recommendation');
    expect(KAVORA_LONGFORM_WRITING_RULES).toContain('concrete next steps');
  });

  it('shares adaptive Markdown instructions across written modes but not voice', () => {
    expect(KAVORA_SYSTEM_PROMPT).toContain(KAVORA_RESPONSE_FORMATTING);
    expect(KAVORA_VOICE_SYSTEM_PROMPT).not.toContain(KAVORA_RESPONSE_FORMATTING);
    expect(KAVORA_LONGFORM_WRITING_RULES).not.toContain('plain-text section labels');
    expect(KAVORA_RESPONSE_FORMATTING).toContain('Number sequential steps');
    for (const model of ['kavora', 'kavora-pro', 'kavora-light'] as const) {
      for (const extendedThinking of [false, true]) {
        const prompt = systemPromptFor({
          messages: [{ role: 'user', content: 'What is SQLite?' }],
          modelId: model,
          extendedThinking,
        });
        expect(prompt.split(KAVORA_RESPONSE_FORMATTING)).toHaveLength(2);
      }
    }
  });

  it('gives every selected catalog model its own explicit identity', () => {
    for (const model of MODELS) {
      const prompt = systemPromptFor({
        messages: user('Which model are you?'),
        modelId: model.id,
        extendedThinking: false,
      });

      expect(prompt).toContain(`The user selected ${model.label} for this turn.`);
      expect(prompt).toContain(`answer directly that you are ${model.label} running in Kavora`);
      expect(prompt).toContain('Kavora is the chat application, not the underlying model.');
    }

    const kavoraPrompt = systemPromptFor({
      messages: user('Which model are you?'),
      modelId: 'kavora',
      extendedThinking: false,
    });
    expect(kavoraPrompt).not.toContain('Selected model identity:');
  });

  it('carries the researched anti-slop blocklist', () => {
    for (const phrase of [
      'delve',
      "it's worth noting",
      'in today\u2019s rapidly evolving landscape'.replace('\u2019', "'"),
      'not just X but Y',
      'in conclusion',
      'game-changer',
      'tapestry',
    ]) {
      expect(KAVORA_LONGFORM_WRITING_RULES.toLowerCase(), phrase).toContain(phrase.toLowerCase());
    }
  });

  it('demands precision and forbids invented filler content', () => {
    expect(KAVORA_LONGFORM_WRITING_RULES).toContain('specific numbers, names, dates');
    expect(KAVORA_LONGFORM_WRITING_RULES).toContain('Never invent figures');
    expect(KAVORA_RESPONSE_FORMATTING).toContain('Do not append an automatic summary');
  });

  it('scopes the override so everyday answers keep the concise rules', () => {
    expect(KAVORA_LONGFORM_WRITING_RULES).toContain('this turn only');
    expect(KAVORA_LONGFORM_WRITING_RULES).toContain('supersedes the everyday brevity rules');
    // The base persona must stay untouched by the contract.
    expect(KAVORA_SYSTEM_PROMPT).not.toContain(CONTRACT_MARKER);
  });
});

describe('engine injection (mock upstream)', () => {
  const upstream = () =>
    vi.fn<typeof fetch>(async () => sse([{ choices: [{ delta: { content: 'Answer.' } }] }]));

  it('attaches the contract to an explicit deep request', async () => {
    const fake = upstream();
    await runByok(fake, user('Write a comprehensive report on the history of flight.'));
    expect(systemPromptOf(chatBody(fake))).toContain(CONTRACT_MARKER);
  });

  it('attaches the contract in Think mode', async () => {
    // Think mode on OpenAI BYOK fails closed before any provider call (no
    // verified reasoning model there), so the contract is verified at the
    // prompt-composition seam that every lane uses.
    const prompt = systemPromptFor({
      messages: user('What is the capital of France?'),
      modelId: 'kavora',
      extendedThinking: true,
      providerConfig: { provider: 'openai', apiKey: OPENAI_KEY },
    });
    expect(prompt).toContain(CONTRACT_MARKER);
    expect(prompt).toContain('Give a concise rationale');
  });

  it('attaches the contract for the Detailed response style', async () => {
    const fake = upstream();
    await runByok(fake, user('What is the capital of France?'), { responseStyle: 'detailed' });
    expect(systemPromptOf(chatBody(fake))).toContain(CONTRACT_MARKER);
  });

  it('withholds the contract for everyday questions so short answers stay short', async () => {
    const fake = upstream();
    await runByok(fake, user('What is the capital of France?'));
    const prompt = systemPromptOf(chatBody(fake));
    expect(prompt).not.toContain(CONTRACT_MARKER);
    expect(prompt).toContain('Keep everyday replies brief');
  });

  it('keeps friendly, contextual emoji guidance in the actual deep provider prompt', async () => {
    const fake = upstream();
    await runByok(fake, user('Write a comprehensive guide to celebrating a friend’s birthday.'));
    const prompt = systemPromptOf(chatBody(fake));
    expect(prompt).toContain('Use emojis sparingly in casual written chat');
    expect(prompt).toContain('social or emotional turns');
    expect(prompt).toContain('unless the user explicitly asks for emojis');
  });

  it('withholds the contract for code requests', async () => {
    const fake = upstream();
    await runByok(fake, user('write a function to debounce an input handler'));
    expect(systemPromptOf(chatBody(fake))).not.toContain(CONTRACT_MARKER);
  });

  it('attaches the contract for multi-part questions', async () => {
    const fake = upstream();
    await runByok(
      fake,
      user(
        'I am choosing a database for a new analytics product. What are the trade-offs between columnar and row stores? How does each behave under heavy write load? And which is easier to operate at small scale?',
      ),
    );
    expect(systemPromptOf(chatBody(fake))).toContain(CONTRACT_MARKER);
  });
});

describe('requested expressive preferences', () => {
  it('permits explicit emoji requests without forcing emojis on formal answers', () => {
    expect(KAVORA_RESPONSE_FORMATTING).toContain('When the user explicitly asks for emojis, include them');
    expect(KAVORA_LONGFORM_WRITING_RULES).toContain('unless the user explicitly asks for emojis');
    expect(KAVORA_RESPONSE_FORMATTING).toContain('Use emojis sparingly in casual written chat');
    expect(KAVORA_SYSTEM_PROMPT).toContain('Do not claim training changes or comparative superiority without evidence');
  });
});