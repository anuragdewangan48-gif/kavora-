/**
 * AI Elements presentation adapter.
 *
 * Converts Kavora's existing per-message state (the thought stream, the
 * `tool_start` / `tool_result` frames already folded into `message.tools`,
 * and the answer text) into the ordered parts array the AI Elements
 * renderer consumes. Pure presentation mapping: it never reads or writes
 * stream, persistence, search, or plugin state, and it never invents
 * arguments or outputs a frame did not carry.
 */

import type { Message, MessageToolActivity } from '@/types/workspace';

/** Tool state vocabulary used by the AI Elements `Tool` component. */
export type ElementsToolState =
  'input-streaming' | 'input-available' | 'output-available' | 'output-error';

export type ElementsReasoningPart = {
  type: 'reasoning';
  text: string;
  isStreaming: boolean;
};

export type ElementsToolPart = {
  type: 'tool';
  name: string;
  state: ElementsToolState;
  /** Present only when the source event actually carried arguments. */
  input?: unknown;
  /** Present only when the source event actually carried a result. */
  output?: unknown;
  /** Credential-free failure reason from the server frame; never invented. */
  errorText?: string;
};

export type ElementsTextPart = {
  type: 'text';
  text: string;
};

export type ElementsPart = ElementsReasoningPart | ElementsToolPart | ElementsTextPart;

/**
 * Frame phase → AI Elements tool state:
 *
 *   start    → 'input-streaming'   tool_start just landed, input still settling
 *   running  → 'input-available'   call is executing with its input available
 *   ok       → 'output-available'  tool_result settled successfully
 *   failed   → 'output-error'      tool_result settled with a failure
 *
 * Kavora folds the momentary `start` phase into one stored `running` state
 * (the `tool_start` frame creates the activity and it stays `running` until
 * `tool_result` settles it), so an in-flight activity maps to
 * `input-available` — the call is already executing.
 */
export const TOOL_PHASE_TO_STATE = {
  start: 'input-streaming',
  running: 'input-available',
  ok: 'output-available',
  failed: 'output-error',
} as const satisfies Record<'start' | 'running' | 'ok' | 'failed', ElementsToolState>;

/** Map one stored tool activity onto the AI Elements tool state vocabulary. */
export function toolStateFromActivity(state: MessageToolActivity['state']): ElementsToolState {
  switch (state) {
    case 'running':
      return TOOL_PHASE_TO_STATE.running;
    case 'failed':
      return TOOL_PHASE_TO_STATE.failed;
    case 'succeeded':
      // A skipped call settled without running; it produced no failure, so it
      // reports as settled rather than as an error.
      return TOOL_PHASE_TO_STATE.ok;
    case 'skipped':
      return TOOL_PHASE_TO_STATE.ok;
  }
}

/** One `tool_start` / `tool_result` activity → a `tool` part. */
export function toolPartFromActivity(activity: MessageToolActivity): ElementsToolPart {
  const state = toolStateFromActivity(activity.state);
  // Kavora's tool frames carry only the model-visible name, provider, fixed
  // label, state, duration and a credential-free failure reason — never
  // arguments or results. `input` / `output` are therefore only forwarded
  // when a source actually provides them; `errorText` comes from the
  // server-supplied reason on a failed call.
  const errorText =
    state === 'output-error' && typeof activity.reason === 'string' && activity.reason
      ? activity.reason
      : undefined;
  return {
    type: 'tool',
    name: activity.name,
    state,
    ...(errorText ? { errorText } : {}),
  };
}

export type BuildElementsPartsOptions = {
  /**
   * Whether this turn is the live stream (Kavora's `streaming` flag:
   * `status === 'streaming'` and the active stream for the list).
   */
  streaming?: boolean;
  /**
   * Conflicts that keep the optimistic thinking placeholder from rendering:
   * a PDF read, the search status line, the research panel, or a running
   * plugin already own the turn's status area (mirrors MessageTurn's
   * exclusivity flags — the caller computes them once and passes them in).
   */
  suppressOptimisticThinking?: boolean;
};

/**
 * Build the ordered parts array for one message:
 *
 *   1. reasoning — the public thought-stream summary, only for turns where
 *      Think / Web Search summaries were explicitly requested
 *      (`showThoughtSummary`); Think-off and legacy turns get no reasoning
 *      part at all.
 *   2. tools — every `tool_start` / `tool_result` activity, in arrival order.
 *   3. text — the answer.
 */
export function buildElementsParts(
  message: Message,
  options: BuildElementsPartsOptions = {},
): ElementsPart[] {
  const streaming = options.streaming ?? message.status === 'streaming';

  if (message.role !== 'assistant') {
    return [{ type: 'text', text: message.content }];
  }

  const parts: ElementsPart[] = [];

  const thought = message.thought ?? '';
  // Think toggle gate: `showThoughtSummary` is only ever set on turns the
  // server ran with explicit summaries (Think longer or Web Search), so a
  // Think-off or legacy turn never shows a thought summary.
  const gatedThought = message.showThoughtSummary === true && thought.length > 0;
  // Optimistic placeholder — the pre-first-token "thinking…" state. It is
  // not gated on the Think toggle: any live reply with nothing on screen yet
  // needs a visible indicator, and it disappears the moment content or a
  // gated summary arrives (mirrors MessageTurn's old `showOptimisticThought`).
  const optimisticThinking =
    streaming &&
    message.content.trim().length === 0 &&
    !gatedThought &&
    !(options.suppressOptimisticThinking ?? false);
  if (gatedThought || optimisticThinking) {
    parts.push({
      type: 'reasoning',
      text: gatedThought ? thought : '',
      // Live until the `<thought>` block is sealed (`thought_end` stamps
      // `thoughtMs`) or the stream ends — that flip is what auto-collapses
      // the block once the answer starts.
      isStreaming: streaming && message.thoughtMs === undefined,
    });
  }

  for (const activity of message.tools ?? []) {
    parts.push(toolPartFromActivity(activity));
  }

  parts.push({ type: 'text', text: message.content });

  return parts;
}
