import type { WebSearchErrorCode, WebSource } from '@/types/web-search';
import type { DeepResearchEvent } from '@/types/deep-research';
import type { PreparedAttachment } from '@/features/attachments/contracts';

import { MODELS } from '@/lib/models';

export const MODEL_IDS = [...MODELS.map((model) => model.id), 'kavora', 'kavora-pro', 'kavora-light'] as const;
export type ModelId = (typeof MODEL_IDS)[number];
export type EngineMode = 'live' | 'synthesizer';
export type MessageRole = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: MessageRole;
  content: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  modelId: ModelId;
  extendedThinking: boolean;
  /** When true, the latest user turn is answered from live web-search evidence. */
  webSearch?: boolean;
  /** Server-processed files for this turn (images normalized, documents extracted). */
  attachments?: PreparedAttachment[];
  /**
   * Opaque, owner-scoped ids of photos uploaded directly to private Storage.
   * The route hydrates these into `attachments` before the engine runs; the
   * browser never sends photo bytes to this endpoint.
   */
  imageAttachmentIds?: string[];
  /**
   * Generalized Storage references for every directly uploaded attachment
   * kind (documents, images, audio, video). Preferred over
   * `imageAttachmentIds`, which older clients still send for photos; the
   * route hydrates the union server-side.
   */
  attachmentIds?: string[];
}

export interface ModelProfile {
  id: ModelId;
  name: string;
  description: string;
  maxTokens: number;
  contextWindow: number;
  temperature: number;
}

export interface ValidationIssue {
  path: string;
  code: string;
  message: string;
}

export type ChatStreamEvent =
  | DeepResearchEvent
  /**
   * A step note. `notice: true` marks answer-provenance notes (e.g. a free-tier
   * model swap): they surface even when extended thinking is off, because they
   * describe the answer itself, not chain-of-thought. Additive field; older
   * consumers simply ignore it.
   */
  | { type: 'reasoning'; step: string; notice?: true }
  | { type: 'thought_start' }
  /**
   * Pre-first-token progress from the route, so a silent wait is named instead
   * of implied by a bare sweep: `waiting` is sent with the first frame,
   * `still-waiting` when the plan's first-token target passes, and `slow` when
   * the lane has burned its whole first-token budget. `message` is fixed,
   * server-authored copy (model label only — never prompt or provider text) and
   * the client drops the line the moment real output arrives.
   */
  | {
      type: 'status';
      phase: 'waiting' | 'still-waiting' | 'slow';
      message: string;
      /** Milliseconds since the route accepted the turn. */
      elapsedMs: number;
    }
  | {
      type: 'search';
      status: 'searching' | 'synthesizing' | 'complete' | 'error';
      sources?: WebSource[];
      /** Search results vs. a user-shared URL read directly by Kavora. */
      sourceKind?: 'search' | 'page';
      /** Full page bodies fetched live; remaining listed sources may be snippets only. */
      pagesRead?: number;
      error?: { code: WebSearchErrorCode; message: string };
    }
  | { type: 'delta'; content: string }
  /**
   * Answer text that follows a `<thought>` block. Same payload as `delta`; the
   * rename marks it as the clean post-summary answer stream.
   */
  | { type: 'text_delta'; content: string }
  /**
   * Reasoning transcript from the model's mandatory `<thought>…</thought>`
   * block. Rendered in the always-expanded ThinkingBlock.
   */
  | { type: 'thought_delta'; content: string }
  /** Exactly one per `<thought>` block: the block closed and the answer begins. */
  | { type: 'thought_end' }
  /**
   * A connected plugin tool started running. Carries only the model-visible
   * tool name, a provider id and a fixed human label — never arguments,
   * results, tokens, owner ids or connection ids — so the client can name the
   * work in progress ("Checking GitHub…") instead of freezing.
   */
  | { type: 'tool_start'; name: string; provider: string; label: string }
  /**
   * The matching plugin tool finished. `state` is one of a fixed vocabulary;
   * `durationMs` is measured server-side around the real invocation.
   */
  | {
      type: 'tool_result';
      name: string;
      provider: string;
      state: 'succeeded' | 'failed' | 'skipped';
      /** Fixed, credential-free reason on a failed read. */
      reason?: string;
      durationMs: number;
    }
  | {
      type: 'meta';
      usage: {
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
        latencyMs: number;
        mode: EngineMode;
        /**
         * `provider` only when the live upstream reported both counts; otherwise
         * `estimated` (approximate characters / 4, never a billed figure).
         */
        usageSource: 'provider' | 'estimated';
        /** The provider selected for this turn (e.g. 'openai', 'gemini'). Only set for live mode. */
        provider?: string;
        /** The upstream model selected for this turn. Only set for live mode. */
        model?: string;
      };
    }
  | {
      type: 'error';
      code:
        | 'provider_auth'
        | 'provider_model'
        | 'provider_quota'
        | 'provider_unavailable'
        | 'reasoning_unavailable'
        | 'timeout'
        | 'empty';
      message: string;
    }
  | { type: 'done' };
