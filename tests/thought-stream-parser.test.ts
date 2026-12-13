/**
 * Raw chain-of-thought stream interceptor.
 *
 * `/api/chat` rewrites the engine's SSE frames so the model's `<thought>…</thought>`
 * block streams as `thought_delta` frames (plus one `thought_end`), and answer
 * text that follows a thought block streams as `text_delta`. Turns that never
 * open a thought block must be byte-for-byte unchanged, and the raw tags must
 * never reach either output stream — even when they split across chunks.
 */
import { describe, expect, it } from 'vitest';
import { ThoughtContentSanitizer, ThoughtStreamInterceptor } from '@/lib/ai/thought-stream';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function frames(bytes: Uint8Array): Array<Record<string, unknown>> {
  return decoder
    .decode(bytes)
    .split(/\r?\n\r?\n/)
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice('data: '.length)) as Record<string, unknown>);
}

function delta(content: string): string {
  return `data: ${JSON.stringify({ type: 'delta', content })}\n\n`;
}

function run(chunks: string[], { flush = true }: { flush?: boolean } = {}) {
  const interceptor = new ThoughtStreamInterceptor();
  let out = '';
  for (const chunk of chunks)
    out += decoder.decode(interceptor.push(encoder.encode(chunk)), { stream: true });
  if (flush) out += decoder.decode(interceptor.flush());
  return out;
}

describe('ThoughtContentSanitizer', () => {
  it('passes raw thought tokens through immediately without waiting for a newline', () => {
    const sanitizer = new ThoughtContentSanitizer();

    expect(sanitizer.push('<thought>Reading page one.')).toBe('<thought>Reading page one.');
    expect(sanitizer.push(' Then page two.')).toBe(' Then page two.');
    expect(sanitizer.push('</thought>## Answer')).toBe('</thought>');
    expect(sanitizer.push('', true)).toBe('Answer');
  });

  it('reassembles split protocol tags while keeping thought text raw', () => {
    const sanitizer = new ThoughtContentSanitizer();

    expect(sanitizer.push('<th')).toBe('');
    expect(sanitizer.push('ought>**raw** $x$</th')).toBe('<thought>**raw** $x$');
    expect(sanitizer.push('ought>Done.')).toBe('</thought>');
    expect(sanitizer.push('', true)).toBe('Done.');
  });

  it('flushes content supplied on the final push, including an unfinished tag fragment', () => {
    expect(new ThoughtContentSanitizer().push('Final answer.', true)).toBe('Final answer.');
    expect(new ThoughtContentSanitizer().push('<thought>reason</th', true)).toBe(
      '<thought>reason</th',
    );
  });
});

describe('ThoughtStreamInterceptor', () => {
  it('drops split provider reasoning and keeps tool progress and the answer in ordinary chat', () => {
    const parser = new ThoughtStreamInterceptor(false);
    const push = (value: string) => frames(parser.push(encoder.encode(value)));

    expect(push(delta('<thi'))).toEqual([]);
    expect(push(delta('nk>private content</thi'))).toEqual([]);
    expect(push('data: {"type":"tool_start","label":"Checking GitHub"}\n\n')).toEqual([
      { type: 'tool_start', label: 'Checking GitHub' },
    ]);
    expect(push(delta('nk>Answer.'))).toEqual([{ type: 'text_delta', content: 'Answer.' }]);
    expect(push('data: {"type":"thought_delta","content":"private frame"}\n\n')).toEqual([]);
    expect(frames(parser.flush())).toEqual([]);
  });

  it('does not flush an unfinished private block on an ordinary turn', () => {
    const parser = new ThoughtStreamInterceptor(false);
    expect(frames(parser.push(encoder.encode(delta('<thought>unfinished</tho'))))).toEqual([]);
    expect(frames(parser.flush())).toEqual([]);
  });

  it('emits available summary text immediately while holding only an ambiguous tag suffix', () => {
    const interceptor = new ThoughtStreamInterceptor();
    const first = interceptor.push(encoder.encode(delta('<thought>Public summary</tho')));
    expect(frames(first)).toEqual([{ type: 'thought_delta', content: 'Public summary' }]);
    const second = interceptor.push(encoder.encode(delta('ught>Answer')));
    expect(frames(second)).toEqual([
      { type: 'thought_end' },
      { type: 'text_delta', content: 'Answer' },
    ]);
  });

  it('passes a turn without thought tags through unchanged', () => {
    const input =
      ': ready\n\n' +
      delta('Hello **world**') +
      'data: {"type":"meta","usage":{"promptTokens":1,"completionTokens":2,"totalTokens":3,"latencyMs":5,"mode":"live"}}\n\n' +
      'data: {"type":"done"}\n\n';
    expect(run([input])).toBe(input);
  });

  it('emits thought_delta for the block, thought_end on close, text_delta after it', () => {
    const out = run([
      delta('Plan: ') +
        delta(
          '<thought>First I should check the edge cases.\nThen decide.</thought>The answer is 42.',
        ),
    ]);
    const events = frames(encoder.encode(out));
    expect(events).toEqual([
      { type: 'delta', content: 'Plan: ' },
      { type: 'thought_delta', content: 'First I should check the edge cases.\nThen decide.' },
      { type: 'thought_end' },
      { type: 'text_delta', content: 'The answer is 42.' },
    ]);
  });

  it('never leaks the raw tags into thought or answer text', () => {
    const out = run([
      delta('<thinking>nope</thinking>'),
      delta('<thought>inside</thought>outside'),
    ]);
    const events = frames(encoder.encode(out));
    const texts = events.map((event) => event.content).filter(Boolean);
    expect(texts.join('')).toBe('<thinking>nope</thinking>insideoutside');
    expect(events.some((event) => event.content === 'inside')).toBe(true);
  });

  it('reassembles open and close tags split across chunk boundaries', () => {
    const out = run([delta('a<th'), delta('ought>think hard</th'), delta('ought>answer')]);
    const events = frames(encoder.encode(out));
    expect(events).toEqual([
      { type: 'delta', content: 'a' },
      { type: 'thought_delta', content: 'think hard' },
      { type: 'thought_end' },
      { type: 'text_delta', content: 'answer' },
    ]);
  });

  it('reassembles a tag split across network chunks of one push', () => {
    const interceptor = new ThoughtStreamInterceptor();
    const first = interceptor.push(
      encoder.encode('data: {"type":"delta","content":"go <tho"}\n\n'),
    );
    const second = interceptor.push(
      encoder.encode('data: {"type":"delta","content":"ught>deep</thought>done"}\n\n'),
    );
    const out =
      decoder.decode(first, { stream: true }) +
      decoder.decode(second, { stream: true }) +
      decoder.decode(interceptor.flush());
    expect(frames(encoder.encode(out))).toEqual([
      { type: 'delta', content: 'go ' },
      { type: 'thought_delta', content: 'deep' },
      { type: 'thought_end' },
      { type: 'text_delta', content: 'done' },
    ]);
  });

  it('renders a tag fragment the stream never completes as literal text', () => {
    const out = run([delta('trailing <tho')]);
    const events = frames(encoder.encode(out));
    expect(events).toEqual([
      { type: 'delta', content: 'trailing ' },
      { type: 'delta', content: '<tho' },
    ]);
  });

  it('closes an open thought block at stream end', () => {
    const out = run([delta('<thought>never closed')]);
    const events = frames(encoder.encode(out));
    expect(events).toEqual([
      { type: 'thought_delta', content: 'never closed' },
      { type: 'thought_end' },
    ]);
  });

  it('handles multiple thought blocks in one turn', () => {
    const out = run([delta('<thought>one</thought>mid<thought>two</thought>tail')]);
    expect(frames(encoder.encode(out))).toEqual([
      { type: 'thought_delta', content: 'one' },
      { type: 'thought_end' },
      { type: 'text_delta', content: 'mid' },
      { type: 'thought_delta', content: 'two' },
      { type: 'thought_end' },
      { type: 'text_delta', content: 'tail' },
    ]);
  });

  it('passes non-delta frames through without rewriting them', () => {
    const input =
      'data: {"type":"tool_start","name":"plugin_github_issues_list","provider":"github","label":"GitHub · list"}\n\n' +
      delta('<thought>use the tool</thought>done') +
      'data: {"type":"done"}\n\n';
    const out = run([input]);
    expect(out).toContain(
      'data: {"type":"tool_start","name":"plugin_github_issues_list","provider":"github","label":"GitHub · list"}\n\n',
    );
    expect(out).toContain('data: {"type":"done"}\n\n');
  });

  it('keeps a tag intact across interleaved non-delta frames', () => {
    const out = run([
      delta('<thought>working'),
      'data: {"type":"tool_start","name":"t","provider":"p","label":"l"}\n\n',
      delta(' still</thought>ok'),
    ]);
    expect(frames(encoder.encode(out))).toEqual([
      { type: 'thought_delta', content: 'working' },
      { type: 'tool_start', name: 't', provider: 'p', label: 'l' },
      { type: 'thought_delta', content: ' still' },
      { type: 'thought_end' },
      { type: 'text_delta', content: 'ok' },
    ]);
  });

  it('drops empty frames but never drops content', () => {
    const out = run([delta('<thought></thought><thought>x</thought>')]);
    expect(frames(encoder.encode(out))).toEqual([
      { type: 'thought_end' },
      { type: 'thought_delta', content: 'x' },
      { type: 'thought_end' },
    ]);
  });
});
