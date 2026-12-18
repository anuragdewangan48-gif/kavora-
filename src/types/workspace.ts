import type { SearchState } from '@/types/web-search';
import type { ResearchState, VerifiedClaim } from '@/types/deep-research';
import type { AttachmentKind } from '@/features/attachments/contracts';

/**
 * Display metadata for a file sent with a user turn. This is the renderable
 * summary, never the processed payload: original bytes and extracted text stay
 * in the request that already reached the server.
 */
export type MessageAttachment = {
  id: string;
  name: string;
  kind: AttachmentKind;
  size: number;
  mimeType: string;
  /**
   * In-memory thumbnail for images. Either a vision-normalized JPEG from a
   * server-processed upload, or the tray's transient `URL.createObjectURL`
   * preview. Never persisted and never sent to the server.
   */
  previewUrl?: string;
  /**
   * True when a photo was uploaded directly to private Storage and only its
   * opaque reference id travels with the request. Display metadata only.
   */
  storageBacked?: boolean;
};

export type Thread = {
  id: string;
  title: string;
  updatedAt: string;
  group: 'Pinned' | 'Today' | 'Previous 7 Days';
  modelId: string;
};
export type ModelOption = { id: string; name: string; badge: string; description: string };

export type MessageError = {
  code: string;
  message: string;
};

/**
 * The named pre-first-token wait: which phase of it the turn is in, the fixed
 * copy the route authored for it, and how long the route had been waiting when
 * that copy was written.
 */
export type MessageStatusLine = {
  phase: 'waiting' | 'still-waiting' | 'slow';
  message: string;
  elapsedMs: number;
};

/**
 * One connected-plugin tool the turn actually ran. Streamed live as
 * `tool_start` / `tool_result` frames; the label and state are server-supplied,
 * so nothing here is derived from model output or provider payloads.
 */
export type MessageToolActivity = {
  /** Model-visible function name, e.g. `plugin_github_issues_list`. */
  name: string;
  /** Provider id, e.g. `github`. */
  provider: string;
  /** Fixed human label, e.g. `GitHub · list issues`. */
  label: string;
  state: 'running' | 'succeeded' | 'failed' | 'skipped';
  /** Safe, fixed explanation of a failed tool call. */
  reason?: string;
  /** Measured server-side; absent while the tool is still running. */
  durationMs?: number;
};

export type Message = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  thoughts?: string[];
  /** Public progress summary from a turn with Think Longer or Web Search enabled. */
  thought?: string;
  /** Only show summaries received in explicit modes; legacy transcripts stay hidden. */
  showThoughtSummary?: boolean;
  /** Milliseconds the progress-summary phase ran before the final answer began. */
  thoughtMs?: number;
  status?: 'complete' | 'streaming' | 'stopped' | 'error';
  /** Structured error attached when a turn fails. */
  error?: MessageError;
  /** Transient assistant activity shown while Gemini ingests a native PDF. */
  pdfReading?: boolean;
  /**
   * Pre-first-token progress streamed by the route (`status` frame): the named
   * wait, escalated once the plan's first-token target and budget pass. Only
   * rendered while the turn is still streaming with no answer text, and cleared
   * as soon as real output arrives, so it never describes a finished turn.
   */
  statusLine?: MessageStatusLine;
  /** User turns: the Web Search mode the turn was sent with (restored on edit/retry). */
  webSearch?: boolean;
  /** User turns: the Deep Research mode the turn was sent with (restored on edit/retry). */
  deepResearch?: boolean;
  /** User turns: files sent with this turn (thumbnails + chips in the bubble). */
  attachments?: MessageAttachment[];
  /** Assistant turns: web-search progress, retrieved sources, and any failure. */
  search?: SearchState;
  /** Assistant turns: deep-research progress + persisted run summary (badges survive reloads). */
  research?: ResearchState;
  /** Assistant turns: programmatically verified claims with verbatim quotes. */
  verifiedClaims?: VerifiedClaim[];
  /** Assistant turns: connected-plugin tools this turn ran, in order. */
  tools?: MessageToolActivity[];
};

/** User-owned workspace preferences edited through the Settings dialog. */
export type WorkspaceSettings = {
  /** Extra instructions prepended as client context on every live request. */
  systemInstructions: string;
  /** Whether new replies start with extended thinking enabled. */
  defaultExtendedThinking: boolean;
};

/** Real usage reported by the /api/chat `meta` stream event (or the local synthesizer). */
export type StreamTelemetry = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  latencyMs: number;
  mode: 'live' | 'synthesizer';
};

export type WorkspaceSnapshot = {
  version: 1;
  threads: Thread[];
  conversations: Record<string, Message[]>;
  activeId: string | null;
  modelId: string;
  settings: WorkspaceSettings;
};
