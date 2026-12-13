import { useId, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import { CalendarRange, ChevronRight, Lightbulb, PenLine, type LucideIcon } from 'lucide-react';
import { ProviderMark } from '@/components/plugins/ProviderMark';
import { Dialog } from '@/components/ui';
import { GitHubStarterForm } from './GitHubStarterForm';

export interface StarterChoice {
  /** Short plain-language label shown in the chooser. */
  label: string;
  /** The full prompt handed to the composer when this choice is picked. */
  prompt: string;
}

interface StarterCard {
  /** Chip label — plain language, never internal jargon. */
  title: string;
  /** One line on what the category is for (chooser subhead + full hint). */
  description: string;
  /** Concise visible outcome that makes the welcome list scannable. */
  summary: string;
}

export interface StarterPrompt extends StarterCard {
  kind: 'text';
  /** The default draft; always `choices[0].prompt`, filled by `defineStarter`. */
  prompt: string;
  /** The choose step: every prompt the user can launch from this category. */
  choices: readonly StarterChoice[];
  icon: LucideIcon;
  extended: boolean;
}

interface GitHubStarter extends StarterCard {
  kind: 'github';
}

/** Author the choices once; the category default is simply its first choice. */
function defineStarter(starter: Omit<StarterPrompt, 'kind' | 'prompt'>): StarterPrompt {
  return { ...starter, kind: 'text', prompt: starter.choices[0].prompt };
}

export const TEXT_STARTER_PROMPTS: readonly StarterPrompt[] = [
  defineStarter({
    title: 'Understand a topic',
    description: 'Turn any confusing topic into one clear mental model.',
    summary: 'Plain-language explanations',
    icon: Lightbulb,
    extended: true,
    choices: [
      {
        label: 'How solar panels turn sunlight into electricity',
        prompt:
          'Explain how solar panels turn sunlight into electricity, starting from the one idea that makes the rest click, then build up step by step with a concrete example I can picture.',
      },
      {
        label: 'What actually happens when you get a vaccine',
        prompt:
          'Explain what happens in your body after a vaccine shot, from the first immune response through lasting protection, in plain language with one analogy that makes it stick.',
      },
      {
        label: 'How compound interest grows savings over time',
        prompt:
          'Explain how compound interest grows savings over time with a concrete number example I can reuse, and show where the usual double-your-money rule of thumb breaks down.',
      },
    ],
  }),
  defineStarter({
    title: 'Draft a message',
    description: 'Draft an email, message, or post that sounds like me.',
    summary: 'Emails, notes, and replies',
    icon: PenLine,
    extended: true,
    choices: [
      {
        label: 'A polite email declining an invitation',
        prompt:
          'Write a polite email declining a social invitation: warm and brief, with an honest reason that does not sound evasive, and a suggestion to catch up another time.',
      },
      {
        label: 'A message to my landlord about a repair',
        prompt:
          'Write a short message to my landlord about a repair that has been waiting three weeks, referencing what was promised before and asking for a specific date it will be done.',
      },
      {
        label: 'A thank-you note after a job interview',
        prompt:
          'Write a concise thank-you note after a job interview that mentions one specific thing we discussed, restates my interest, and does not sound like a generic template.',
      },
    ],
  }),
  defineStarter({
    title: 'Plan next steps',
    description: 'Break a goal into practical steps and a workable schedule.',
    summary: 'Checklists and schedules',
    icon: CalendarRange,
    extended: true,
    choices: [
      {
        label: 'A weekend trip on a tight budget',
        prompt:
          'Plan a two-day weekend trip on a tight budget: a realistic itinerary with costs, travel time, one thing to book early, and a cheaper alternative for each major expense.',
      },
      {
        label: 'My study schedule for next month',
        prompt:
          'Plan a study schedule for the next month around my existing commitments: weekly chunks, daily sessions that fit my energy, and review days before each deadline.',
      },
      {
        label: 'Moving to a new city, step by step',
        prompt:
          'Plan a move to a new city step by step, starting six weeks out: documents, budget, what to pack first, and the three things people most often forget until it is too late.',
      },
    ],
  }),
];

export const STARTER_PROMPTS: readonly (StarterPrompt | GitHubStarter)[] = [
  ...TEXT_STARTER_PROMPTS,
  {
    kind: 'github',
    title: 'Review my repo',
    description: 'Review a connected GitHub repository for practical improvements.',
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
  const firstChoiceRef = useRef<HTMLButtonElement | null>(null);
  const pickedRef = useRef(false);

  const handleOpen = (
    starter: StarterPrompt | GitHubStarter,
    event: MouseEvent<HTMLButtonElement>,
  ) => {
    chipRef.current = event.currentTarget;
    pickedRef.current = false;
    setActive(starter);
    setOpen(true);
  };

  const handlePick = (choice: StarterChoice) => {
    if (active?.kind !== 'text' || disabled) return;
    pickedRef.current = true;
    onSelect({ ...active, prompt: choice.prompt });
    setOpen(false);
  };

  const handleGitHubSend = (prompt: string, repository: string) => {
    if (disabled || !onGitHubSend(prompt, repository)) return false;
    pickedRef.current = true;
    setOpen(false);
    return true;
  };

  const handleOpenAutoFocus = (event: Event) => {
    if (active?.kind !== 'text') return;
    // Land on the first choice, not the close button: this dialog exists to
    // pick one of the listed prompts.
    event.preventDefault();
    firstChoiceRef.current?.focus();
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
              style={{ '--i': index } as CSSProperties}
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
        title={active?.title ?? ''}
        contentClassName="kv-starter-sheet"
        onOpenAutoFocus={handleOpenAutoFocus}
        onCloseAutoFocus={handleCloseAutoFocus}
      >
        <p className="kv-starter-dialog-desc">{active?.description}</p>
        {active?.kind === 'github' ? (
          open && <GitHubStarterForm disabled={disabled} onSend={handleGitHubSend} />
        ) : active?.kind === 'text' ? (
          <ul className="kv-starter-choices">
            {active.choices.map((choice, index) => (
              <li key={choice.label}>
                <button
                  ref={index === 0 ? firstChoiceRef : undefined}
                  type="button"
                  className="kv-starter-choice"
                  onClick={() => handlePick(choice)}
                >
                  <span>{choice.label}</span>
                  <ChevronRight aria-hidden="true" size={15} />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </Dialog>
    </section>
  );
}
