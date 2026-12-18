/**
 * Splits optional, explicitly requested progress summaries from answers.
 * Ordinary chat drops reasoning frames and provider reasoning envelopes while
 * preserving answer deltas and server-owned progress events.
 */

import { PlainTextSanitizer } from '@/lib/ai/plain-text';

export const THOUGHT_OPEN_TAG = '<thought>';
export const THOUGHT_CLOSE_TAG = '</thought>';

/**
 * Keeps the model's public reasoning transcript lossless and immediate while
 * retaining the existing plain-text cleanup for answer text. The engine's
 * line-oriented sanitizer otherwise holds a tokenless partial line such as
 * `Reading page one.` until a newline or the end of the turn, which leaves the
 * UI on its optimistic skeleton even though Gemini has already answered.
 */
export class ThoughtContentSanitizer {
  private readonly answerSanitizer: PlainTextSanitizer;
  private held = '';
  private inThought = false;

  constructor(options: { preserveMarkdownStructure?: boolean } = {}) {
    this.answerSanitizer = new PlainTextSanitizer(options);
  }

  push(chunk: string, final = false): string {
    const buffer = this.held + chunk;
    this.held = '';
    let out = '';
    let index = 0;

    while (index < buffer.length) {
      if (this.inThought) {
        const close = buffer.indexOf(THOUGHT_CLOSE_TAG, index);
        if (close === -1) {
          const fragment = tailFragment(buffer.slice(index), THOUGHT_CLOSE_TAG);
          const end = buffer.length - fragment.length;
          out += buffer.slice(index, end);
          this.held = fragment;
          break;
        }
        out += buffer.slice(index, close + THOUGHT_CLOSE_TAG.length);
        this.inThought = false;
        index = close + THOUGHT_CLOSE_TAG.length;
        continue;
      }

      const open = buffer.indexOf(THOUGHT_OPEN_TAG, index);
      if (open === -1) {
        const fragment = tailFragment(buffer.slice(index), THOUGHT_OPEN_TAG);
        const end = buffer.length - fragment.length;
        out += this.answerSanitizer.push(buffer.slice(index, end));
        this.held = fragment;
        break;
      }

      // Settle any buffered answer text before emitting the protocol tag so
      // sanitizer buffering can never reorder a preamble behind the thought.
      out += this.answerSanitizer.push(buffer.slice(index, open), true);
      out += THOUGHT_OPEN_TAG;
      this.inThought = true;
      index = open + THOUGHT_OPEN_TAG.length;
    }

    if (final) {
      if (this.held) {
        out += this.inThought
          ? this.held
          : this.answerSanitizer.push(this.held, true);
        this.held = '';
      }
      out += this.answerSanitizer.push('', true);
    }
    return out;
  }
}

/** Request a short user-facing approach summary in Web Search mode. */
export const THOUGHT_PROTOCOL_PROMPT =
  'For this Web Search turn, optionally start with a brief public approach summary inside <thought> and </thought> tags. Mention only what the reader needs to know about the sources or method. Do not include private reasoning or step-by-step deliberation. Write the answer outside those tags.';

/** Request structured answer and progress fields in Think Longer mode. */
export const STRUCTURED_THOUGHT_JSON_PROMPT =
  'Respond strictly as a single valid JSON object with exactly two string keys in this exact order: {"thought": "...", "answer": "..."}. In "thought", write at most two sentences summarizing the approach or checks in public-facing language, or an empty string if there is nothing useful to report. Do not include private reasoning or step-by-step deliberation. Put the complete user-facing response in "answer". Do not wrap the JSON in markdown fences or emit any text outside the JSON object.';

type ContentEventType = 'delta' | 'text_delta' | 'thought_delta';

type Segment =
  | { kind: 'content'; type: ContentEventType; content: string }
  | { kind: 'event'; event: string };

/** Frame types whose arrival must not be reordered behind held-back content. */
const TERMINAL_FRAME_TYPES = new Set(['done', 'error', 'meta']);

const JSON_THOUGHT_DETECT_LIMIT = 48;
const JSON_THOUGHT_HEADER_RE = /^\s*\{\s*"thought"\s*:\s*"/;

/**
 * Could `text` still grow into `^\s*\{\s*"thought"\s*:\s*"` as more bytes arrive?
 */
function couldStillBecomeJsonThought(text: string): boolean {
  if (text.length > JSON_THOUGHT_DETECT_LIMIT) return false;
  const trimmed = text.trimStart();
  if (!trimmed) return true;
  if (!trimmed.startsWith('{')) return false;
  const afterBrace = trimmed.slice(1).trimStart();
  if (!afterBrace) return true;
  const targetKey = '"thought"';
  if (afterBrace.length < targetKey.length) {
    return targetKey.startsWith(afterBrace);
  }
  if (!afterBrace.startsWith(targetKey)) return false;
  const afterKey = afterBrace.slice(targetKey.length).trimStart();
  if (!afterKey) return true;
  if (!afterKey.startsWith(':')) return false;
  const afterColon = afterKey.slice(1).trimStart();
  if (!afterColon) return true;
  return afterColon.startsWith('"');
}

type JsonParsePhase =
  | 'thought_str'
  | 'seek_answer_key'
  | 'seek_answer_colon'
  | 'seek_answer_quote'
  | 'answer_str'
  | 'done';

class StreamingJsonThoughtUnwrapper {
  private phase: JsonParsePhase = 'thought_str';
  private escapeMode: 'none' | 'slash' | 'unicode' = 'none';
  private unicodeBuf = '';
  private keyBuf = '';
  private inKeyQuote = false;
  private keyEscape = false;
  private thoughtClosed = false;

  consume(chunk: string): Segment[] {
    const segments: Segment[] = [];
    const pushContent = (type: ContentEventType, text: string) => {
      if (!text) return;
      const last = segments.at(-1);
      if (last && last.kind === 'content' && last.type === type) last.content += text;
      else segments.push({ kind: 'content', type, content: text });
    };

    for (let i = 0; i < chunk.length; i += 1) {
      const ch = chunk[i]!;
      if (this.phase === 'thought_str' || this.phase === 'answer_str') {
        const targetType: ContentEventType =
          this.phase === 'thought_str' ? 'thought_delta' : 'text_delta';
        if (this.escapeMode === 'unicode') {
          this.unicodeBuf += ch;
          if (this.unicodeBuf.length === 4) {
            const code = Number.parseInt(this.unicodeBuf, 16);
            pushContent(
              targetType,
              Number.isFinite(code) ? String.fromCharCode(code) : `\\u${this.unicodeBuf}`,
            );
            this.unicodeBuf = '';
            this.escapeMode = 'none';
          }
          continue;
        }
        if (this.escapeMode === 'slash') {
          this.escapeMode = 'none';
          if (ch === 'u') {
            this.escapeMode = 'unicode';
            this.unicodeBuf = '';
            continue;
          }
          const decoded =
            ch === 'n'
              ? '\n'
              : ch === 'r'
                ? '\r'
                : ch === 't'
                  ? '\t'
                  : ch === 'b'
                    ? '\b'
                    : ch === 'f'
                      ? '\f'
                      : ch;
          pushContent(targetType, decoded);
          continue;
        }
        if (ch === '\\') {
          this.escapeMode = 'slash';
          continue;
        }
        if (ch === '"') {
          if (this.phase === 'thought_str') {
            if (!this.thoughtClosed) {
              this.thoughtClosed = true;
              segments.push({ kind: 'event', event: 'thought_end' });
            }
            this.phase = 'seek_answer_key';
          } else {
            this.phase = 'done';
          }
          continue;
        }
        pushContent(targetType, ch);
        continue;
      }

      if (this.phase === 'seek_answer_key') {
        if (!this.inKeyQuote) {
          if (ch === '"') {
            this.inKeyQuote = true;
            this.keyBuf = '';
          }
          continue;
        }
        if (this.keyEscape) {
          this.keyEscape = false;
          this.keyBuf += ch;
          continue;
        }
        if (ch === '\\') {
          this.keyEscape = true;
          continue;
        }
        if (ch === '"') {
          this.inKeyQuote = false;
          if (this.keyBuf === 'answer' || this.keyBuf === 'response' || this.keyBuf === 'final') {
            this.phase = 'seek_answer_colon';
          }
          continue;
        }
        this.keyBuf += ch;
        continue;
      }

      if (this.phase === 'seek_answer_colon') {
        if (ch === ':') this.phase = 'seek_answer_quote';
        continue;
      }

      if (this.phase === 'seek_answer_quote') {
        if (ch === '"') {
          this.phase = 'answer_str';
          this.escapeMode = 'none';
        }
        continue;
      }
    }

    return segments;
  }

  finalize(): Segment[] {
    if (!this.thoughtClosed) {
      this.thoughtClosed = true;
      return [{ kind: 'event', event: 'thought_end' }];
    }
    return [];
  }
}

/**
 * Longest suffix of `text` that is a proper prefix of `tag` — the fragment
 * that might still grow into the tag and must be held back.
 */
function tailFragment(text: string, tag: string): string {
  const max = Math.min(tag.length - 1, text.length);
  for (let size = max; size > 0; size -= 1) {
    if (text.endsWith(tag.slice(0, size))) return text.slice(text.length - size);
  }
  return '';
}

export class ThoughtStreamInterceptor {
  private decoder = new TextDecoder();
  private encoder = new TextEncoder();
  /** Incomplete SSE frame text carried across pushes. */
  private frameBuffer = '';
  /** Undecided trailing tag fragment (`<tho`, `</th`, …) awaiting more content. */
  private held = '';
  private mode: 'text' | 'thought' = 'text';
  private closeTag = THOUGHT_CLOSE_TAG;
  private sawThought = false;
  /** Initial detection state for `{"thought":"...","answer":"..."}` JSON streams. */
  private jsonDetectState: 'undecided' | 'disabled' | 'active' = 'undecided';
  private jsonDetectBuffer = '';
  private jsonUnwrapper: StreamingJsonThoughtUnwrapper | null = null;

  constructor(private readonly showSummary = true) {}

  push(chunk: Uint8Array): Uint8Array {
    this.frameBuffer += this.decoder.decode(chunk, { stream: true });
    return this.encoder.encode(this.drain(false));
  }

  flush(): Uint8Array {
    this.frameBuffer += this.decoder.decode();
    let out = this.drain(true);
    out += this.settleAllPending();
    return this.encoder.encode(out);
  }

  private settleAllPending(): string {
    let out = '';
    if (this.jsonDetectState === 'undecided' && this.jsonDetectBuffer) {
      const buffered = this.jsonDetectBuffer;
      this.jsonDetectBuffer = '';
      this.jsonDetectState = 'disabled';
      out += this.processXmlContent(buffered);
    }
    if (this.jsonDetectState === 'active' && this.jsonUnwrapper) {
      out += renderSegments(this.jsonUnwrapper.finalize(), this.showSummary);
      return out;
    }
    out += this.flushPending();
    if (this.mode === 'thought') {
      if (this.showSummary && this.closeTag === THOUGHT_CLOSE_TAG) {
        out += frameText({ type: 'thought_end' });
      }
      this.mode = 'text';
    }
    return out;
  }

  private drain(final: boolean): string {
    this.frameBuffer = this.frameBuffer.replace(/\r\n/g, '\n');
    let out = '';
    let separator = this.frameBuffer.indexOf('\n\n');
    while (separator >= 0) {
      const frame = this.frameBuffer.slice(0, separator);
      this.frameBuffer = this.frameBuffer.slice(separator + 2);
      if (frame.trim()) out += this.transformFrame(frame);
      separator = this.frameBuffer.indexOf('\n\n');
    }
    if (final && this.frameBuffer.trim()) {
      out += this.transformFrame(this.frameBuffer);
      this.frameBuffer = '';
    }
    return out;
  }

  private transformFrame(frame: string): string {
    const dataLines = frame
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).replace(/^ /, ''));
    if (dataLines.length === 0) return `${frame}\n\n`;
    let event: unknown;
    try {
      event = JSON.parse(dataLines.join('\n'));
    } catch {
      return `${frame}\n\n`;
    }
    const record = event && typeof event === 'object' ? (event as Record<string, unknown>) : null;
    if (
      record &&
      (record.type === 'delta' || record.type === 'text_delta') &&
      typeof record.content === 'string'
    ) {
      return this.handleDeltaFrame(frame, record.content);
    }
    if (
      !this.showSummary &&
      record &&
      ['thought_start', 'thought_delta', 'thought_end'].includes(String(record.type))
    ) {
      return '';
    }
    let settle = '';
    if (record && TERMINAL_FRAME_TYPES.has(String(record.type))) {
      settle = this.settleAllPending();
    }
    return settle + `${frame}\n\n`;
  }

  private handleDeltaFrame(rawFrame: string, content: string): string {
    if (this.jsonDetectState === 'active' && this.jsonUnwrapper) {
      return renderSegments(this.jsonUnwrapper.consume(content), this.showSummary);
    }

    if (this.jsonDetectState === 'undecided') {
      const combined = this.jsonDetectBuffer + content;
      const headerMatch = JSON_THOUGHT_HEADER_RE.exec(combined);
      if (headerMatch) {
        this.jsonDetectState = 'active';
        this.jsonDetectBuffer = '';
        this.sawThought = true;
        this.jsonUnwrapper = new StreamingJsonThoughtUnwrapper();
        return renderSegments(
          this.jsonUnwrapper.consume(combined.slice(headerMatch[0].length)),
          this.showSummary,
        );
      }
      if (couldStillBecomeJsonThought(combined)) {
        this.jsonDetectBuffer = combined;
        return '';
      }
      // Definitely not a JSON `{"thought":...}` stream.
      this.jsonDetectState = 'disabled';
      if (!this.jsonDetectBuffer && this.canPassThrough(content)) {
        return `${rawFrame}\n\n`;
      }
      this.jsonDetectBuffer = '';
      return this.processXmlContent(combined);
    }

    if (this.canPassThrough(content)) return `${rawFrame}\n\n`;
    return this.processXmlContent(content);
  }

  /** A delta that needs no rewriting: no pending state, no tags, no rename. */
  private canPassThrough(content: string): boolean {
    return this.mode === 'text' && !this.sawThought && !this.held && !content.includes('<');
  }

  private textType(): ContentEventType {
    return this.sawThought ? 'text_delta' : 'delta';
  }

  private currentContentType(): ContentEventType {
    return this.mode === 'thought' ? 'thought_delta' : this.textType();
  }

  /** Settle only the undecided tag fragment as literal content. */
  private flushPending(): string {
    const content = this.held;
    this.held = '';
    if (this.mode === 'thought' && this.closeTag !== THOUGHT_CLOSE_TAG) return '';
    return content && (this.mode !== 'thought' || this.showSummary)
      ? frameText({ type: this.currentContentType(), content })
      : '';
  }

  private processXmlContent(content: string): string {
    const buf = this.held + content;
    this.held = '';
    const segments: Segment[] = [];
    const pushContent = (type: ContentEventType, text: string) => {
      if (!text) return;
      const last = segments.at(-1);
      if (last && last.kind === 'content' && last.type === type) last.content += text;
      else segments.push({ kind: 'content', type, content: text });
    };

    let index = 0;
    while (index < buf.length) {
      if (this.mode === 'thought') {
        const close = buf.indexOf(this.closeTag, index);
        const publicSummary = this.closeTag === THOUGHT_CLOSE_TAG;
        if (close === -1) {
          const fragment = tailFragment(buf.slice(index), this.closeTag);
          if (publicSummary) {
            pushContent('thought_delta', buf.slice(index, buf.length - fragment.length));
          }
          this.held = fragment;
          break;
        }
        if (publicSummary) {
          pushContent('thought_delta', buf.slice(index, close));
          segments.push({ kind: 'event', event: 'thought_end' });
        }
        this.mode = 'text';
        index = close + this.closeTag.length;
      } else {
        const opening = /<thought>|<think>/.exec(buf.slice(index));
        if (!opening) {
          const tail = buf.slice(index);
          const thoughtTail = tailFragment(tail, THOUGHT_OPEN_TAG);
          const thinkTail = tailFragment(tail, '<think>');
          const fragment = thoughtTail.length > thinkTail.length ? thoughtTail : thinkTail;
          pushContent(this.textType(), buf.slice(index, buf.length - fragment.length));
          this.held = fragment;
          break;
        }
        const open = index + opening.index;
        pushContent(this.textType(), buf.slice(index, open));
        this.mode = 'thought';
        this.closeTag = opening[0] === THOUGHT_OPEN_TAG ? THOUGHT_CLOSE_TAG : '</think>';
        this.sawThought = true;
        index = open + opening[0].length;
      }
    }

    return renderSegments(segments, this.showSummary);
  }
}

function renderSegments(segments: Segment[], showSummary: boolean): string {
  return segments
    .map((segment) => {
      if (segment.kind === 'content') {
        if (!showSummary && segment.type === 'thought_delta') return '';
        return frameText({ type: segment.type, content: segment.content });
      }
      if (!showSummary && segment.event === 'thought_end') return '';
      return frameText({ type: segment.event });
    })
    .join('');
}

function frameText(event: Record<string, unknown>): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

/** Inspect the same answer channel the client sees, excluding public/private thought envelopes. */
export function extractVisibleAnswer(content: string): string {
  const interceptor = new ThoughtStreamInterceptor(false);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const frame = `data: ${JSON.stringify({ type: 'delta', content })}\n\n`;
  const visible = decoder.decode(interceptor.push(encoder.encode(frame))) + decoder.decode(interceptor.flush());
  return visible.split(/\r?\n\r?\n/).flatMap(frame => {
    if (!frame.startsWith('data: ')) return [];
    try {
      const event = JSON.parse(frame.slice(6)) as { type?: string; content?: string };
      return (event.type === 'delta' || event.type === 'text_delta') && typeof event.content === 'string' ? [event.content] : [];
    } catch { return []; }
  }).join('');
}
