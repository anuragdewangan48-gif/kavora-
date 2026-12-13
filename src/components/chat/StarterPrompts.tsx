import { useEffect, useId, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import { CalendarRange, ChevronRight, Lightbulb, PenLine, type LucideIcon } from 'lucide-react';
import { ProviderMark } from '@/components/plugins/ProviderMark';
import { Dialog } from '@/components/ui';
import { GitHubStarterForm } from './GitHubStarterForm';

interface StarterCard {
  title: string;
  description: string;
  summary: string;
}

export interface StarterPrompt extends StarterCard {
  kind: 'text';
  prompt: string;
  icon: LucideIcon;
  extended: boolean;
}

interface GitHubStarter extends StarterCard {
  kind: 'github';
}

export const TEXT_STARTER_PROMPTS: readonly StarterPrompt[] = [
  {
    kind: 'text',
    title: 'Research',
    summary: 'Answers, ideas, and comparisons',
    description: 'Explore topics, find answers and compare ideas.',
    prompt: 'Research the topic I provide, explain the key findings clearly, and compare perspectives where useful.',
    icon: Lightbulb,
    extended: true,
  },
  {
    kind: 'text',
    title: 'Write',
    summary: 'Emails, documents, and content',
    description: 'Create emails, documents and polished writing.',
    prompt: 'Help me write or improve the content I describe. Make it clear, polished and appropriate for its intended audience.',
    icon: PenLine,
    extended: true,
  },
  {
    kind: 'text',
    title: 'Analyze',
    summary: 'Files, summaries, and insights',
    description: 'Summarize files and uncover useful insights.',
    prompt: 'Analyze the file or text I provide. Summarize the important information, extract key insights and explain the findings clearly.',
    icon: CalendarRange,
    extended: true,
  },
];

// Intrinsic widths of the original labels at the mobile breakpoint, measured
// before changing the copy. Desktop grid tracks remain untouched.
const MOBILE_BREAKPOINT = 767;
const MOBILE_CHIP_MIN_WIDTHS = [180.6875, 162.71875, 156.09375, 160.203125];

export const STARTER_PROMPTS: readonly (StarterPrompt | GitHubStarter)[] = [
  ...TEXT_STARTER_PROMPTS,
  {
    kind: 'github',
    title: 'Review repo',
    description: 'Inspect GitHub repositories, code and issues without modifying anything.',
    summary: 'Read-only GitHub review',
  },
];

export function StarterPrompts({
  onSelect,
  onGitHubSend,
  disabled = false,
}: {
  onSelect: (starter: StarterPrompt) => void;
  onGitHubSend: (prompt: string, repository: string) => boolean;
  disabled?: boolean;
}) {
  const [active, setActive] = useState<StarterPrompt | GitHubStarter | null>(null);
  const [open, setOpen] = useState(false);
  const summaryId = useId();
  // The chip that opened the chooser — focus returns here on a plain dismiss.
  const chipRef = useRef<HTMLButtonElement | null>(null);
  const [mobile, setMobile] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT}px)`);
    const update = () => setMobile(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  const pickedRef = useRef(false);

  const handleOpen = (
    starter: StarterPrompt | GitHubStarter,
    event: MouseEvent<HTMLButtonElement>,
  ) => {
    if (disabled) return;
    if (starter.kind === 'text') {
      onSelect(starter);
      return;
    }
    chipRef.current = event.currentTarget;
    pickedRef.current = false;
    setActive(starter);
    setOpen(true);
  };

  const handleGitHubSend = (prompt: string, repository: string) => {
    if (disabled || !onGitHubSend(prompt, repository)) return false;
    pickedRef.current = true;
    setOpen(false);
    return true;
  };

  const handleCloseAutoFocus = (event: Event) => {
    // This Dialog wrapper has no DialogTrigger, so radix's own restore is a
    // no-op — own the outcome here and keep FocusScope from racing us.
    event.preventDefault();
    if (pickedRef.current) {
      // A pick hands focus to the composer via draft injection; never bounce
      // it back to the chip once FocusScope's restore window passes.
      pickedRef.current = false;
      return;
    }
    chipRef.current?.focus();
  };

  return (
    <section className="kv-starter-chips" aria-label="Starter prompts">
      <div className="kv-starter-chip-row">
        {STARTER_PROMPTS.map((starter, index) => {
          const Icon = starter.kind === 'text' ? starter.icon : null;
          const descriptionId = `${summaryId}-${index}`;
          return (
            <button
              key={starter.title}
              type="button"
              className="kv-starter-chip"
              style={{ '--i': index, ...(mobile ? { minWidth: MOBILE_CHIP_MIN_WIDTHS[index] } : {}) } as CSSProperties}
              title={starter.description}
              aria-label={starter.title}
              aria-describedby={descriptionId}
              aria-haspopup={starter.kind === 'github' ? 'dialog' : undefined}
              disabled={disabled}
              onClick={(event) => handleOpen(starter, event)}
            >
              {Icon ? (
                <Icon
                  className="kv-starter-icon"
                  size={18}
                  strokeWidth={1.75}
                  aria-hidden="true"
                  focusable="false"
                />
              ) : (
                <span className="kv-starter-icon" aria-hidden="true">
                  <ProviderMark provider="github" />
                </span>
              )}
              <span className="kv-starter-copy">
                <span className="kv-starter-title">{starter.title}</span>
                <span id={descriptionId} className="kv-starter-summary">
                  {starter.summary}
                </span>
              </span>
              <ChevronRight
                className="kv-starter-arrow"
                size={16}
                aria-hidden="true"
                focusable="false"
              />
            </button>
          );
        })}
      </div>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title={active?.title ?? ''}
        contentClassName="kv-starter-sheet"
        onCloseAutoFocus={handleCloseAutoFocus}
      >
        <p className="kv-starter-dialog-desc">{active?.description}</p>
        {active?.kind === 'github' ? (
          open && <GitHubStarterForm disabled={disabled} onSend={handleGitHubSend} />
        ) : null}
      </Dialog>
    </section>
  );
}
