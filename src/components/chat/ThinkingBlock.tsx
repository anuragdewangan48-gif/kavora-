'use client';
/** A neutral waiting indicator, or an expandable public progress summary. */
import { memo, useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';

/** "4 seconds" / "1 second" / "1 minute 5 seconds" — elapsed thinking time. */
export function formatThoughtDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds} second${totalSeconds === 1 ? '' : 's'}`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const minuteLabel = `${minutes} minute${minutes === 1 ? '' : 's'}`;
  return seconds > 0 ? `${minuteLabel} ${seconds} second${seconds === 1 ? '' : 's'}` : minuteLabel;
}

export const ThinkingBlock = memo(function ThinkingBlock({
  text,
  active,
  streaming = false,
}: {
  /** Reasoning transcript delivered so far (`thought_delta` payload). */
  text: string;
  /** True while `thought_delta` frames are still arriving. */
  active: boolean;
  /** True while the turn has no answer yet — owns the active-indicator slot. */
  streaming?: boolean;
}) {
  // Permanently visible and fully expanded. Only a manual click collapses the
  // block; the app never collapses it when the answer streams or the turn ends.
  const [open, setOpen] = useState(true);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  // Scroll immediately after every committed text update, with no animation.
  useEffect(() => {
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text, open]);

  const summary = active ? 'Thinking Process' : 'Thought Process';
  const showSkeleton = active && text.length === 0;

  return (
    <section
      className="kv-msg-thought"
      data-open={open ? 'true' : 'false'}
      data-active={active ? 'true' : 'false'}
      {...(streaming ? { 'data-streaming-indicator': 'true' } : {})}
    >
      {text.length > 0 && (
        <button
          type="button"
          className="kv-msg-thought-toggle"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <ChevronDown aria-hidden="true" className="kv-msg-thought-chevron" />
          <span className="kv-msg-thought-summary">{summary}</span>
        </button>
      )}
      {open && (
        <div
          ref={bodyRef}
          className="kv-msg-thought-body font-mono text-sm text-gray-500 opacity-80"
        >
          {showSkeleton ? (
            <span
              data-thinking-skeleton="true"
              className="kv-msg-thought-skeleton inline-block animate-pulse"
            >
              Thinking...
            </span>
          ) : (
            text
          )}
        </div>
      )}
    </section>
  );
});
