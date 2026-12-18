'use client';
import '@/styles/chat.css';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
  GitBranch,
  Globe,
  Loader2,
  Microscope,
  Paperclip,
  Pencil,
  RotateCcw,
} from 'lucide-react';
import { Button } from '@/components/ui';
import { Textarea } from '@/components/ui/textarea';
import { toast } from 'sonner';
import {
  isRetryableSearchError,
  RETRYABLE_SEARCH_ERRORS,
  searchErrorMessage,
} from '@/lib/web-search-client';
import type { WebSearchErrorCode } from '@/types/web-search';
import type { Message } from '@/types/workspace';
import type { SteeringAction } from '@/types/deep-research';
import { MessageResponse } from '@/components/ai-elements/message';
import { Reasoning, ReasoningContent, ReasoningTrigger } from '@/components/ai-elements/reasoning';
import {
  Tool,
  ToolContent,
  ToolHeader,
  ToolInput,
  ToolOutput,
} from '@/components/ai-elements/tool';
import {
  buildElementsParts,
  type ElementsReasoningPart,
  type ElementsTextPart,
  type ElementsToolPart,
} from '@/lib/ai/elements-adapter';
import { runningToolLabel } from './ToolActivity';
import { linkCitations, SearchErrorNotice, SearchStatusLine, SourceList } from './WebSearch';
import { DeepResearchPanel, VerifiedClaims } from './DeepResearch';

const COPY_FEEDBACK_MS = 1600;

type MessageError = { code?: string; message?: string };

function readMessageError(message: Message): MessageError | null {
  const raw = (message as { error?: unknown }).error;
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code : undefined;
  const text = typeof record.message === 'string' ? record.message : undefined;
  if (!code && !text) return null;
  return { code, message: text };
}

function isRetryableCode(code: string | undefined): boolean {
  if (!code) return true;
  if (Object.prototype.hasOwnProperty.call(RETRYABLE_SEARCH_ERRORS, code)) {
    return RETRYABLE_SEARCH_ERRORS[code as WebSearchErrorCode];
  }
  return true;
}

/** Copy plain text, with an honest failure message when the clipboard is blocked. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    toast.error('Copy unavailable. Select the text and copy it manually.');
    return false;
  }
}

export const MessageTurn = memo(function MessageTurn({
  message,
  busy,
  isActiveStream = true,
  isLatest = false,
  onRevise,
  onBranch,
  onSteerResearch,
}: {
  message: Message;
  busy: boolean;
  isActiveStream?: boolean;
  isLatest?: boolean;
  onRevise: (id: string, text?: string) => void;
  onBranch: (id: string) => void;
  /** Queues a mid-flight steering action for a deep-research run owned by the requester. */
  onSteerResearch?: (runId: string, action: SteeringAction) => void | Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.content);
  const [copied, setCopied] = useState(false);
  const copyResetRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copyResetRef.current) clearTimeout(copyResetRef.current);
    },
    [],
  );

  const handleCopyResponse = async () => {
    if (!(await copyText(message.content))) return;
    setCopied(true);
    if (copyResetRef.current) clearTimeout(copyResetRef.current);
    copyResetRef.current = setTimeout(() => setCopied(false), COPY_FEEDBACK_MS);
  };

  const search = message.search;
  const research = message.research;
  const sources = search?.sources ?? research?.sources ?? [];
  const steer = (action: SteeringAction) => {
    const runId = research?.runId;
    if (runId && onSteerResearch) void onSteerResearch(runId, action);
  };

  const markdown = useMemo(() => {
    if (message.role !== 'assistant') return message.content;
    return linkCitations(message.content, message.id, sources.length);
  }, [message.role, message.content, message.id, sources.length]);

  if (message.role === 'user')
    return (
      <article
        className="message-turn user-turn flex flex-col items-end"
        id={`turn-${message.id}`}
        aria-label="Your message"
      >
        {editing ? (
          <form
            className="edit-message"
            data-ux-action="prompt-retry"
            onSubmit={(e) => {
              e.preventDefault();
              if (draft.trim()) {
                onRevise(message.id, draft.trim());
                setEditing(false);
              }
            }}
          >
            <Textarea
              aria-label="Edit message"
              autoFocus
              maxLength={20000}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
            <div className="edit-actions">
              <Button className="text-action" onClick={() => setEditing(false)}>
                Cancel
              </Button>
              <Button
                type="submit"
                className="text-action primary"
                disabled={!draft.trim() || busy}
              >
                Resubmit
              </Button>
            </div>
          </form>
        ) : (
          <div className="user-row flex w-full min-w-0 items-start justify-end gap-2">
            <Button
              className="icon edit-trigger kv-msg-edit-trigger"
              aria-label="Edit and resubmit message"
              title="Edit and resubmit"
              disabled={busy}
              onClick={() => {
                setDraft(message.content);
                setEditing(true);
              }}
            >
              <Pencil aria-hidden="true" />
            </Button>
            <div className="kv-msg-user-stack">
              {message.attachments?.length ? (
                <ul className="kv-msg-attachments" aria-label="Attached files">
                  {message.attachments.map((file) => (
                    <li key={file.id} className="kv-msg-attachment">
                      {file.previewUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={file.previewUrl}
                          alt={file.name}
                          className="kv-msg-attachment-thumb"
                          loading="lazy"
                          decoding="async"
                        />
                      ) : (
                        <span className="kv-msg-attachment-chip">
                          <Paperclip aria-hidden="true" />
                          <span className="kv-msg-attachment-name">{file.name}</span>
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              ) : null}
              {/* w-fit keeps a short prompt ("Hii bro") on one line; the
                  percentage cap resolves against the full-width turn, so a
                  long prompt wraps only at 85% of the reading column. */}
              <p className="user-prompt kv-msg-user-bubble inline-block w-fit max-w-[85%] rounded-2xl bg-[var(--elevated)] px-4 py-2.5 text-[var(--text)]">
                {message.content}
              </p>
            </div>
          </div>
        )}
      </article>
    );

  const streaming = message.status === 'streaming' && isActiveStream;
  const pdfReading = streaming && message.pdfReading === true;
  const hasContent = message.content.trim().length > 0;
  const activeSearch =
    search?.status === 'searching' || search?.status === 'synthesizing' ? search.status : null;
  const researchInFlight =
    research?.status === 'planning' ||
    research?.status === 'running' ||
    research?.status === 'verifying' ||
    research?.status === 'synthesizing';
  const showResearchPanel = Boolean(
    research &&
    (researchInFlight ||
      research.status === 'complete' ||
      research.status === 'partial' ||
      research.status === 'error'),
  );
  const showSearchIndicator = Boolean(activeSearch) && !research;
  // A connected plugin that is really running owns the activity slot: naming the
  // work ("Checking GitHub…") explains the wait the sweep could only imply.
  const runningTool = streaming
    ? (message.tools ?? []).findLast((activity) => activity.state === 'running')
    : undefined;
  const showToolActivity = Boolean(runningTool) && !showSearchIndicator && !researchInFlight;
  const showProseStreaming = streaming && hasContent && !pdfReading;
  // Kavora's per-message state as an ordered AI Elements parts array:
  // reasoning → tools → text (see src/lib/ai/elements-adapter.ts). Derived
  // each render like the flags around it: the array is tiny and allocation
  // is cheaper than the memo bookkeeping. The status-area conflicts go along
  // so the optimistic thinking placeholder only appears when nothing else
  // (PDF, search, research, plugin) owns the slot.
  // The route names a silent wait (`status` frames) and escalates it once the
  // plan's first-token target and budget pass. It owns the status slot while it
  // is live — before any answer text and before any other indicator — so the
  // turn never shows a bare skeleton and a named wait at the same time.
  const statusLine =
    streaming && !hasContent && !pdfReading && !showSearchIndicator && !researchInFlight
      ? message.statusLine
      : undefined;
  const parts = buildElementsParts(message, {
    streaming,
    suppressOptimisticThinking:
      Boolean(statusLine) ||
      pdfReading ||
      showSearchIndicator ||
      researchInFlight ||
      showToolActivity,
  });
  const reasoningPart = parts.find(
    (part): part is ElementsReasoningPart => part.type === 'reasoning',
  );
  const toolParts = parts.filter((part): part is ElementsToolPart => part.type === 'tool');
  const textPart = parts.find((part): part is ElementsTextPart => part.type === 'text');
  // Exactly one active indicator per turn: while the answer has not started,
  // the reasoning part owns the slot instead of the tool line or the prose.
  const reasoningOwnsIndicator =
    Boolean(reasoningPart) &&
    streaming &&
    !showSearchIndicator &&
    !researchInFlight &&
    !showToolActivity &&
    !showProseStreaming;
  const hasThoughtSteps = (message.thoughts?.length ?? 0) > 0;
  const messageError = readMessageError(message);
  const showMessageError = Boolean(messageError && !search?.error && !research?.error);
  const showResponseActions = hasContent || (!messageError && !search?.error && !research?.error);
  const isSearchTurn = sources.length > 0 && !activeSearch && !streaming && !research;
  // A partial brief keeps its warning panel; it must not be captioned as completed research.
  const isDeepResearchTurn =
    Boolean(research) && !researchInFlight && !streaming && research?.status === 'complete';

  return (
    <article
      className="message-turn assistant-turn w-full border-0 bg-transparent text-left"
      id={`turn-${message.id}`}
      aria-label="Kavora response"
      data-status={message.status}
    >
      {showSearchIndicator && activeSearch && (
        <div data-streaming-indicator="true">
          <SearchStatusLine
            status={activeSearch}
            sourceCount={sources.length}
            sourceKind={search?.sourceKind}
            pagesRead={search?.pagesRead}
          />
        </div>
      )}
      {showResearchPanel && research && (
        <div data-streaming-indicator={researchInFlight ? 'true' : undefined}>
          <DeepResearchPanel
            research={research}
            busy={researchInFlight && busy}
            onBanDomain={(domain) => steer({ action: 'banDomain', domain })}
            onAddHint={(hint) => steer({ action: 'addHint', hint })}
            onSkipBranch={(subQueryId) => steer({ action: 'skipBranch', subQueryId })}
            onStopEarly={() => steer({ action: 'stopEarly' })}
            onRetry={() => onRevise(message.id)}
          />
        </div>
      )}
      {pdfReading && (
        <div className="kv-pdf-reading" data-streaming-indicator="true">
          <Loader2
            className="kv-pdf-reading-spinner animate-spin"
            aria-hidden="true"
            focusable="false"
          />
          <span>Gemini is reading the PDF... this may take a minute.</span>
        </div>
      )}
      {statusLine && (
        <div
          className="kv-status-line"
          data-status-line={statusLine.phase}
          data-streaming-indicator="true"
        >
          <Loader2
            className="kv-status-line-spinner animate-spin"
            aria-hidden="true"
            focusable="false"
          />
          <span>{statusLine.message}</span>
        </div>
      )}
      {/* AI Elements presentation layer: reasoning → tools → text, in the
          order the adapter produced them. Kavora keeps its own message
          header, layout and one-indicator contract around these parts. */}
      {reasoningPart && (
        <Reasoning
          isStreaming={reasoningPart.isStreaming}
          data-streaming-indicator={reasoningOwnsIndicator ? 'true' : undefined}
        >
          <ReasoningTrigger />
          <ReasoningContent>{reasoningPart.text}</ReasoningContent>
        </Reasoning>
      )}
      {hasThoughtSteps && (
        <details className="thought-process kv-msg-reasoning">
          <summary className="kv-msg-reasoning-toggle">
            Show progress <ChevronDown aria-hidden="true" />
          </summary>
          <div className="reasoning-trace kv-msg-reasoning-body">
            <ol>
              {message.thoughts?.map((step, index) => (
                <li key={`${index}-${step}`}>{step}</li>
              ))}
            </ol>
          </div>
        </details>
      )}
      {toolParts.map((part) => {
        const activity = (message.tools ?? []).findLast((item) => item.name === part.name);
        // Keep Kavora's human copy on the header: the running line reads
        // "Checking GitHub…", settled calls show the frame's own label —
        // never the raw tool name.
        const title =
          activity && part.state === 'input-available'
            ? runningToolLabel(activity)
            : activity?.label;
        return (
          <Tool
            key={part.name}
            defaultOpen={false}
            data-tool={part.name}
            data-streaming-indicator={
              showToolActivity && runningTool?.name === part.name ? 'true' : undefined
            }
          >
            <ToolHeader type={`tool-${part.name}`} state={part.state} title={title} />
            <ToolContent>
              {part.input !== undefined && <ToolInput input={part.input} />}
              {(part.output !== undefined || part.errorText) && (
                <ToolOutput output={part.output} errorText={part.errorText} />
              )}
            </ToolContent>
          </Tool>
        );
      })}
      {textPart && (
        // The prose classes live on this wrapper: Streamdown's root always
        // carries its own `space-y-4`, and the chat's typography contract
        // keeps spacing utilities off the `.kv-markdown` element itself.
        <div className="editorial-prose kv-msg-prose kv-markdown text-left">
          <MessageResponse
            isAnimating={showProseStreaming}
            data-streaming-indicator={showProseStreaming ? 'true' : undefined}
          >
            {markdown}
          </MessageResponse>
        </div>
      )}
      {search?.status === 'error' && search.error && (
        <SearchErrorNotice
          error={{
            code: search.error.code,
            message: searchErrorMessage(search.error.code, search.error.message),
          }}
          busy={busy}
          onRetry={
            isRetryableSearchError(search.error.code) ? () => onRevise(message.id) : undefined
          }
        />
      )}
      {showMessageError && messageError && (
        <SearchErrorNotice
          error={{
            code: messageError.code ?? 'provider_error',
            message: messageError.message ?? 'Something went wrong.',
          }}
          showCode
          busy={busy}
          onRetry={isRetryableCode(messageError.code) ? () => onRevise(message.id) : undefined}
        />
      )}
      {message.verifiedClaims && message.verifiedClaims.length > 0 && (
        <VerifiedClaims claims={message.verifiedClaims} />
      )}
      {message.status === 'stopped' && (
        <p className="response-status">Response stopped. Regenerate to try again.</p>
      )}
      {(isSearchTurn || isDeepResearchTurn || sources.length > 0) && (
        <div className="kv-msg-meta">
          {isSearchTurn && (
            <p className="kv-msg-searched">
              <Globe aria-hidden="true" />
              <span>
                {search?.sourceKind === 'page'
                  ? `Read ${search.pagesRead ?? sources.length} web ${search.pagesRead === 1 ? 'page' : 'pages'}`
                  : search?.pagesRead && search.pagesRead > 0
                    ? `Searched the web · read ${search.pagesRead} ${search.pagesRead === 1 ? 'page' : 'pages'}`
                    : 'Searched the web'}
              </span>
            </p>
          )}
          {isDeepResearchTurn && (
            <p className="kv-msg-searched">
              <Microscope aria-hidden="true" />
              <span>Researched with Multi-Hop Deep Research</span>
            </p>
          )}
          {sources.length > 0 && (
            <SourceList
              messageId={message.id}
              sources={sources}
              sourceKind={research ? 'page' : search?.sourceKind}
              pagesRead={research ? sources.length : search?.pagesRead}
            />
          )}
        </div>
      )}
      {showResponseActions && (
        <div className={`response-actions kv-msg-actions gap-2${isLatest ? ' is-latest' : ''}`}>
          <Button
            className="icon kv-msg-action-btn"
            aria-label="Copy response"
            title="Copy response"
            onClick={() => void handleCopyResponse()}
          >
            {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
          </Button>
          <Button
            className="icon kv-msg-action-btn"
            aria-label="Regenerate response"
            title="Regenerate response"
            data-ux-action="prompt-retry"
            disabled={busy}
            onClick={() => onRevise(message.id)}
          >
            <RotateCcw aria-hidden="true" />
          </Button>
          <Button
            className="icon kv-msg-action-btn"
            aria-label="Branch conversation"
            title="Branch conversation"
            disabled={busy}
            onClick={() => onBranch(message.id)}
          >
            <GitBranch aria-hidden="true" />
          </Button>
        </div>
      )}
    </article>
  );
});
