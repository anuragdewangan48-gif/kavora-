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
  question: string;
  example: string;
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
    question: 'What do you want to research?',
    example: 'Compare the costs of heat pumps and gas furnaces.',
    summary: 'Answers, ideas, and comparisons',
    description: 'Explore topics, find answers and compare ideas.',
    prompt: 'Research the topic I provide, explain the key findings clearly, and compare perspectives where useful.',
    icon: Lightbulb,
    extended: true,
  },
  {
    kind: 'text',
    title: 'Write',
    question: 'What do you want to write?',
    example: 'Draft a friendly follow-up email after an interview.',
    summary: 'Emails, documents, and content',
    description: 'Create emails, documents and polished writing.',
    prompt: 'Help me write or improve the content I describe. Make it clear, polished and appropriate for its intended audience.',
    icon: PenLine,
    extended: true,
  },
  {
    kind: 'text',
    title: 'Analyze',
    question: 'What do you want to analyze?',
    example: 'Paste your data or text and describe what to look for.',
    summary: 'Data, patterns, and insights',
    description: 'Find useful patterns in pasted data or text.',
    prompt: 'Analyze the text or data I provide. Highlight key findings and distinguish evidence from assumptions.',
    icon: CalendarRange,
    extended: true,
  },
  {
    kind: 'text',
    title: 'Summarize',
    question: 'What do you want to summarize?',
    example: 'Paste meeting notes, an article, or a transcript.',
    summary: 'Key points and takeaways',
    description: 'Turn longer text into a clear, useful summary.',
    prompt: 'Summarize the material I provide. Preserve key facts and decisions, and list action items only when present.',
    icon: CalendarRange,
    extended: true,
  },
];

// Intrinsic widths of the original labels at the mobile breakpoint, measured
// before changing the copy. Desktop grid tracks remain untouched.
const MOBILE_BREAKPOINT = 767;
const MOBILE_CHIP_MIN_WIDTHS = [180.6875, 162.71875, 156.09375, 170, 160.203125];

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
  onTextSend,
  onGitHubSend,
  disabled = false,
}: {
  onTextSend: (starter: StarterPrompt, prompt: string) => boolean;
  onGitHubSend: (prompt: string, repository: string) => boolean;
  disabled?: boolean;
}) {
  const [active, setActive] = useState<StarterPrompt | GitHubStarter | null>(null);
  const [open, setOpen] = useState(false);
  const summaryId = useId();
  const [input, setInput] = useState('');
  const [sendFailed, setSendFailed] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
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
    setInput('');
    setSendFailed(false);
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
      // An accepted send can remove the empty-state launcher.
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
              aria-haspopup="dialog"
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
        title={active?.kind === 'text' ? active.question : (active?.title ?? '')}
        onOpenAutoFocus={(event) => {
          if (!inputRef.current) return;
          event.preventDefault();
          inputRef.current.focus();
        }}
        contentClassName="kv-starter-sheet"
        onCloseAutoFocus={handleCloseAutoFocus}
      >
        <p className="kv-starter-dialog-desc">{active?.description}</p>
        {active?.kind === 'github' ? (
          open && <GitHubStarterForm disabled={disabled} onSend={handleGitHubSend} />
        ) : active?.kind === 'text' ? (
          <form
            className="kv-github-starter"
            onSubmit={(event) => {
              event.preventDefault();
              const details = input.trim();
              if (disabled || !details) return;
              if (!onTextSend(active, active.prompt + '\n\nUser input:\n' + details)) {
                setSendFailed(true);
                return;
              }
              pickedRef.current = true;
              setOpen(false);
            }}
          >
            <label htmlFor={summaryId + '-input'}>Your input</label>
            <textarea
              ref={inputRef}
              id={summaryId + '-input'}
              className="input min-h-32 w-full resize-y"
              rows={5}
              placeholder={active.example}
              value={input}
              onChange={(event) => {
                setInput(event.target.value);
                setSendFailed(false);
              }}
              required
            />
            {sendFailed && <p role="status">Couldn’t send. Your input is still here — try again.</p>}
            <button className="action primary kv-dialog-primary" disabled={disabled || !input.trim()}>
              Send to Kavora
            </button>
          </form>
        ) : null}
      </Dialog>
    </section>
  );
}
