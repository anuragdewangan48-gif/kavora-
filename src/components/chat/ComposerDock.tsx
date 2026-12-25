'use client';
import '@/styles/composer.css';
import '@/lib/ai/model-picker.css';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  Check,
  ChevronDown,
  Globe,
  Lightbulb,
  Microscope,
  Paperclip,
  Plug,
  Plus,
  Search,
  Square,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { DropdownMenu, MenuItem } from '@/components/ui';
import { AttachmentTray } from './AttachmentTray';
import { AnimatedComposerTextarea } from './AnimatedPromptPlaceholder';
import type { ProcessedAttachment } from '@/features/attachments/contracts';
import { models } from '@/config/models';
import {
  isAutomaticModelId,
  MODELS,
  MODEL_CATEGORIES,
  normalizeModelSelectionId,
} from '@/lib/models';
import { VoiceButton } from './VoiceButton';
import { DictationButton } from './DictationButton';
import { DictationBar } from './DictationBar';
import { PluginTurnPicker } from '@/components/plugins/PluginTurnPicker';
import type { LiveTranscript } from '@/features/voice/live-protocol';
import type { ComposerColorMode } from './ComposerColorToolbar';
import { useDictation } from '@/features/voice/dictation/use-dictation';
import {
  DICTATION_LANGUAGE_OPTIONS,
  LOW_CONFIDENCE_THRESHOLD,
  resolveDictationLanguage,
} from '@/features/voice/dictation/dictation-settings';

const DICTATION_ERROR_MESSAGES: Record<string, string> = {
  permission:
    'Microphone permission denied. Allow mic access in your browser settings, then try again.',
  microphone: 'No microphone detected. Connect a mic and try again.',
  network: 'Dictation service unreachable. Check your connection and try again.',
  language:
    'This recognition language is not supported on this device. Pick another language in Voice settings.',
  'silent-session': 'Dictation went quiet. Press the mic button to restart the session.',
  'start-failed': 'Could not start dictation. Try again.',
  unsupported: 'Voice dictation is not supported in this browser.',
};

const MAX_DRAFT_LENGTH = 10000;
const MAX_TOTAL_SEND_LENGTH = 20000;
const DESKTOP_TEXTAREA_MAX_HEIGHT = 192;
const MOBILE_TEXTAREA_MAX_HEIGHT = 120;
const MOBILE_BREAKPOINT = 768;
const VOICE_ENABLED = process.env.NEXT_PUBLIC_KAVORA_VOICE === 'on';
const PROVIDER_LABELS: Record<string, string> = {
  google: 'Google',
  groq: 'Groq',
  openrouter: 'OpenRouter',
};

/** Compact, factual context-window label (1M / 262K / 131K). */
function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M context`;
  }
  return `${Math.round(tokens / 1_000)}K context`;
}

/**
 * Narrow-screen form of a model name: the version and the variant, which is
 * how the catalogue's longer labels are actually spoken ("3.5 Flash-Lite").
 * Only used on the narrowest screens, only when the tail still identifies the
 * model, and never as the accessible name — the full label stays everywhere
 * else.
 */
export function compactModelName(label: string): string {
  const words = label.trim().split(/\s+/);
  if (words.length < 3) return label;
  const tail = words.slice(-2).join(' ');
  return /\d/.test(tail) ? tail : label;
}

const WEB_SEARCH_HINT_ID = 'composer-web-search-hint';
const DEEP_RESEARCH_HINT_ID = 'composer-deep-research-hint';

function isMobileInputContext(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (document.documentElement.dataset.mobileViewport === 'true') return true;
  const coarse =
    typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  return coarse && window.innerWidth < MOBILE_BREAKPOINT;
}

const CommandMenu = memo(function CommandMenu({
  extended,
  webSearch,
  deepResearch,
  disabled,
  onAttach,
  onToggleExtended,
  onToggleWebSearch,
  onToggleDeepResearch,
  onPlugins,
}: {
  extended: boolean;
  webSearch: boolean;
  deepResearch: boolean;
  disabled: boolean;
  onAttach: () => void;
  onToggleExtended: () => void;
  onToggleWebSearch: () => void;
  onToggleDeepResearch: () => void;
  onPlugins: () => void;
}) {
  return (
    <div
      role="menu"
      aria-label="Composer options"
      data-testid="command-popover"
      className="kv-composer-menu kv-plugins-command-menu"
    >
      <button
        type="button"
        role="menuitem"
        data-testid="popover-attach"
        disabled={disabled}
        onClick={onAttach}
        className="kv-composer-menu-item"
      >
        <Paperclip
          className="h-4 w-4 shrink-0 text-[var(--text-muted)]"
          aria-hidden="true"
          focusable="false"
        />
        <span>Attach file</span>
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="popover-plugins"
        disabled={disabled}
        onClick={onPlugins}
        className="kv-composer-menu-item"
      >
        <Plug
          className="h-4 w-4 shrink-0 text-[var(--text-muted)]"
          aria-hidden="true"
          focusable="false"
        />
        <span>Plugins</span>
      </button>
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={webSearch}
        data-testid="popover-web-search"
        disabled={disabled}
        onClick={onToggleWebSearch}
        className="kv-composer-menu-item kv-composer-overflow-tool"
      >
        <Globe
          className="h-4 w-4 shrink-0 text-[var(--text-muted)]"
          aria-hidden="true"
          focusable="false"
        />
        <span>Web Search</span>
        <Check
          className={`kv-composer-menu-check h-4 w-4${webSearch ? '' : ' kv-composer-menu-check-off'}`}
          aria-hidden="true"
          focusable="false"
        />
      </button>
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={deepResearch}
        data-testid="popover-deep-research"
        disabled={disabled}
        onClick={onToggleDeepResearch}
        className="kv-composer-menu-item kv-composer-overflow-tool"
      >
        <Microscope
          className="h-4 w-4 shrink-0 text-[var(--text-muted)]"
          aria-hidden="true"
          focusable="false"
        />
        <span>Deep Research</span>
        <Check
          className={`kv-composer-menu-check h-4 w-4${deepResearch ? '' : ' kv-composer-menu-check-off'}`}
          aria-hidden="true"
          focusable="false"
        />
      </button>
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={extended}
        data-testid="popover-think"
        disabled={disabled}
        onClick={onToggleExtended}
        className="kv-composer-menu-item"
      >
        <Lightbulb
          className="h-4 w-4 shrink-0 text-[var(--text-muted)]"
          aria-hidden="true"
          focusable="false"
        />
        <span>Think longer</span>
        <Check
          className={`kv-composer-menu-check h-4 w-4${extended ? '' : ' kv-composer-menu-check-off'}`}
          aria-hidden="true"
          focusable="false"
        />
      </button>
    </div>
  );
});

export const ComposerDock = memo(function ComposerDock({
  streaming,
  onSend,
  onStop,
  initialDraft = '',
  draftInjection = null,
  extended,
  onExtendedChange,
  webSearch = false,
  onWebSearchChange,
  deepResearch = false,
  onDeepResearchChange,
  modelId = 'kavora',
  onSelectModel,
  onVoiceTranscript,
  onDraftChange,
  showPromptSuggestions = true,
  privateMode = false,
}: {
  streaming: boolean;
  onSend: (
    text: string,
    extended: boolean,
    webSearch: boolean,
    deepResearch: boolean,
    attachments: ProcessedAttachment[],
  ) => boolean;
  onStop: () => void;
  initialDraft?: string;
  /**
   * Shell-driven draft hand-off (e.g. a starter chip): adopts the text as the
   * draft and focuses the input. `nonce` bumps per fill so re-selecting the
   * same prompt re-applies it.
   */
  draftInjection?: { text: string; nonce: number } | null;
  extended: boolean;
  onExtendedChange: (extended: boolean) => void;
  webSearch?: boolean;
  onWebSearchChange?: (webSearch: boolean) => void;
  /** Multi-Hop Deep Research mode — mutually exclusive with Web Search. */
  deepResearch?: boolean;
  onDeepResearchChange?: (deepResearch: boolean) => void;
  modelId?: string;
  onSelectModel?: (id: string) => void;
  /**
   * Receives the final transcript of every finished voice turn. The workspace
   * shell can append it to the active thread.
   */
  onVoiceTranscript?: (text: string) => void;
  /**
   * Observes every draft change (keystrokes and the reset after send) so the
   * workspace shell can run speculative pre-execution while the user types.
   * Purely observational: it never alters the draft or the send flow.
   */
  onDraftChange?: (draft: string) => void;
  /** Show rotating example prompts only on the welcome screen. */
  showPromptSuggestions?: boolean;
  /** Private sessions are text-only: never mount upload/drop/paste handlers. */
  privateMode?: boolean;
}) {
  const [draft, setDraft] = useState(initialDraft);
  const [isComposing, setIsComposing] = useState(false);
  const [attachments, setAttachments] = useState<ProcessedAttachment[]>([]);
  const [attachmentsBusy, setAttachmentsBusy] = useState(false);
  /**
   * True while a required attachment failed or is still incomplete. Sending is
   * disabled rather than silently dropping the file from the turn.
   */
  const [attachmentsBlocked, setAttachmentsBlocked] = useState(false);
  const [attachmentReset, setAttachmentReset] = useState(0);
  const [attachSignal, setAttachSignal] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pluginPickerOpen, setPluginPickerOpen] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLSpanElement>(null);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const isComposingRef = useRef(false);

  const draftRef = useRef(draft);
  const attachmentsRef = useRef(attachments);
  const attachmentsBusyRef = useRef(attachmentsBusy);
  const attachmentsBlockedRef = useRef(attachmentsBlocked);
  const extendedRef = useRef(extended);
  const webSearchRef = useRef(webSearch);
  const deepResearchRef = useRef(deepResearch);
  const streamingRef = useRef(streaming);
  const onSendRef = useRef(onSend);
  const onExtendedChangeRef = useRef(onExtendedChange);
  const onWebSearchChangeRef = useRef(onWebSearchChange);
  const onDeepResearchChangeRef = useRef(onDeepResearchChange);
  const onSelectModelRef = useRef(onSelectModel);
  const onVoiceTranscriptRef = useRef(onVoiceTranscript);
  const onDraftChangeRef = useRef(onDraftChange);

  useEffect(() => {
    draftRef.current = draft;
    attachmentsRef.current = attachments;
    attachmentsBusyRef.current = attachmentsBusy;
    attachmentsBlockedRef.current = attachmentsBlocked;
    extendedRef.current = extended;
    webSearchRef.current = webSearch;
    deepResearchRef.current = deepResearch;
    streamingRef.current = streaming;
    onSendRef.current = onSend;
    onExtendedChangeRef.current = onExtendedChange;
    onWebSearchChangeRef.current = onWebSearchChange;
    onDeepResearchChangeRef.current = onDeepResearchChange;
    onSelectModelRef.current = onSelectModel;
    onVoiceTranscriptRef.current = onVoiceTranscript;
    onDraftChangeRef.current = onDraftChange;
  });

  // Browsers without field-sizing: content grow the textarea from scrollHeight.
  const syncTextareaHeight = useCallback(() => {
    const el = textarea.current;
    if (!el) return;
    if (typeof CSS !== 'undefined' && CSS.supports('field-sizing', 'content')) return;
    const maxHeight =
      typeof window !== 'undefined' && window.innerWidth < MOBILE_BREAKPOINT
        ? MOBILE_TEXTAREA_MAX_HEIGHT
        : DESKTOP_TEXTAREA_MAX_HEIGHT;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
  }, []);

  useEffect(() => {
    syncTextareaHeight();
  }, [draft, syncTextareaHeight]);

  const closeMenu = useCallback((returnFocus = false) => {
    setMenuOpen(false);
    setPluginPickerOpen(false);
    if (returnFocus) {
      requestAnimationFrame(() => moreTriggerRef.current?.focus());
    }
  }, []);

  useEffect(() => {
    if (!menuOpen && !pluginPickerOpen) return;
    const onOutsidePress = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && menuRef.current && !menuRef.current.contains(target)) {
        closeMenu();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeMenu(true);
      }
    };
    document.addEventListener('pointerdown', onOutsidePress);
    document.addEventListener('mousedown', onOutsidePress);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onOutsidePress);
      document.removeEventListener('mousedown', onOutsidePress);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen, pluginPickerOpen, closeMenu]);

  /* ---------------------------- dictation session --------------------------- */
  // One session for the whole composer: the button, the live bar, and the
  // draft all read from this single useDictation instance.
  const draftBufferRef = useRef(draft);
  useEffect(() => {
    draftBufferRef.current = draft;
  }, [draft]);

  const mutateDictationDraft = useCallback((updater: (current: string) => string) => {
    const next = updater(draftBufferRef.current).slice(0, MAX_DRAFT_LENGTH);
    draftBufferRef.current = next;
    draftRef.current = next;
    setDraft(next);
    onDraftChangeRef.current?.(next);
  }, []);

  const handleDictationAutoSend = useCallback((fullDraft: string) => {
    if (streamingRef.current || attachmentsBusyRef.current) return;
    const text = fullDraft.trim();
    if (!text) return;
    if (text.length > MAX_TOTAL_SEND_LENGTH) {
      toast.error('Shorten the message before sending.');
      return;
    }
    const active = attachmentsRef.current;
    if (
      onSendRef.current(
        text,
        extendedRef.current,
        webSearchRef.current,
        deepResearchRef.current,
        active,
      )
    ) {
      draftBufferRef.current = '';
      draftRef.current = '';
      setDraft('');
      onDraftChangeRef.current?.('');
      setAttachments([]);
      setAttachmentReset((value) => value + 1);
      if (!isMobileInputContext()) {
        textarea.current?.focus();
      }
    }
  }, []);

  const dictation = useDictation({
    mutateDraft: mutateDictationDraft,
    readDraft: () => draftBufferRef.current,
    onAutoSend: handleDictationAutoSend,
    onCommit: () => {
      // Commits already mutated the draft; nothing else to do per segment.
    },
  });

  const dictationLanguageLabel = (() => {
    if (typeof navigator === 'undefined') return 'English';
    const languages =
      Array.isArray(navigator.languages) && navigator.languages.length > 0
        ? navigator.languages
        : navigator.language
          ? [navigator.language]
          : [];
    const resolved = resolveDictationLanguage(dictation.preferences, languages);
    return (
      DICTATION_LANGUAGE_OPTIONS.find((option) => option.value === resolved)?.label ?? resolved
    );
  })();

  const dictationLowConfidence =
    dictation.preferences.confidenceAlerts &&
    dictation.minConfidence !== null &&
    dictation.minConfidence < LOW_CONFIDENCE_THRESHOLD;

  // Surface recognition failures once per occurrence.
  const lastDictationErrorRef = useRef<string | null>(null);
  useEffect(() => {
    const code = dictation.errorCode;
    if (code && code !== lastDictationErrorRef.current) {
      lastDictationErrorRef.current = code;
      toast.error(DICTATION_ERROR_MESSAGES[code] ?? 'Voice dictation failed.');
    }
    if (!code) lastDictationErrorRef.current = null;
  }, [dictation.errorCode]);

  const normalizedModelId = normalizeModelSelectionId(modelId) ?? modelId;
  const selectedModel = models.find((model) => model.id === normalizedModelId);
  // Automatic routing stays the silent default: it is not a picker entry and
  // therefore has no "unavailable" warning of its own.
  const automaticDefault = isAutomaticModelId(normalizedModelId);
  const modelUnavailable = !selectedModel && !automaticDefault;

  const canSend =
    !modelUnavailable &&
    !attachmentsBusy &&
    !attachmentsBlocked &&
    (draft.trim().length > 0 || attachments.length > 0);

  // Mode priority: deep research > web > think > chat. The shell enforces
  // mutual exclusivity between web and deep research.
  const mode: ComposerColorMode = deepResearch
    ? 'research'
    : webSearch
      ? 'web'
      : extended
        ? 'deep'
        : 'chat';

  const updateDraft = useCallback((next: string) => {
    setDraft(next);
    onDraftChangeRef.current?.(next);
  }, []);

  useEffect(() => {
    if (!draftInjection) return;
    updateDraft(draftInjection.text);
    textarea.current?.focus();
  }, [draftInjection, updateDraft]);

  const send = useCallback(() => {
    if (attachmentsBusyRef.current || attachmentsBlockedRef.current) return;
    const active = attachmentsRef.current;
    const text =
      draftRef.current.trim() || (active.length > 0 ? 'Analyze the attached files.' : '');
    if (text.length > MAX_TOTAL_SEND_LENGTH) {
      toast.error('Shorten the message before sending.');
      return;
    }
    if (
      text &&
      onSendRef.current(
        text,
        extendedRef.current,
        webSearchRef.current,
        deepResearchRef.current,
        active,
      )
    ) {
      updateDraft('');
      setAttachments([]);
      setAttachmentReset((value) => value + 1);
      if (!isMobileInputContext()) {
        textarea.current?.focus();
      }
    }
  }, [updateDraft]);

  const handleToggleExtended = useCallback(() => {
    onExtendedChangeRef.current(!extendedRef.current);
  }, []);

  const handleToggleWebSearch = useCallback(() => {
    const next = !webSearchRef.current;
    onWebSearchChangeRef.current?.(next);
    if (next && deepResearchRef.current) onDeepResearchChangeRef.current?.(false);
  }, []);

  const handleToggleDeepResearch = useCallback(() => {
    const next = !deepResearchRef.current;
    onDeepResearchChangeRef.current?.(next);
    if (next && webSearchRef.current) onWebSearchChangeRef.current?.(false);
  }, []);

  const requestAttach = useCallback(() => {
    setMenuOpen(false);
    setAttachSignal((value) => value + 1);
  }, []);

  const handleSelectModel = useCallback((id: string) => {
    try {
      localStorage.setItem('kavora.selected-model.v1', id);
    } catch {
      /* workspace storage remains authoritative */
    }
    setModelSearch('');
    onSelectModelRef.current?.(id);
  }, []);

  // A finished voice turn surfaces its final transcript to the host workspace.
  const handleVoiceTranscript = useCallback((transcript: LiveTranscript) => {
    const text = transcript.text.trim();
    if (!text) return;
    onVoiceTranscriptRef.current?.(text);
  }, []);

  // The welcome ring stays while drafting and disappears when a turn is sent.
  const welcomeEffects = showPromptSuggestions && !privateMode && !streaming;
  // Suggestions are independent: never animate over focused or nonempty input.
  const suggestionsAllowed =
    welcomeEffects &&
    !inputFocused &&
    !menuOpen &&
    !pluginPickerOpen &&
    draft.length === 0 &&
    !isComposing &&
    attachments.length === 0 &&
    dictation.status !== 'listening' &&
    dictation.status !== 'transcribing';

  const [modelSearch, setModelSearch] = useState('');
  const activeModelName =
    selectedModel?.name ?? (automaticDefault ? 'Kavora' : `${modelId} (unavailable)`);
  const compactActiveModelName = compactModelName(activeModelName);
  const modelQuery = modelSearch.trim().toLowerCase();
  const filteredModels = MODELS.filter((model) =>
    `${model.label} ${model.badge} ${model.provider} ${model.category}`
      .toLowerCase()
      .includes(modelQuery),
  );
  const activeCatalogModel = MODELS.find((model) => model.id === normalizedModelId);
  const activeModelLogo = activeCatalogModel?.logo ?? 'kavora';

  return (
    <div
      ref={wrapRef}
      className="kv-composer-root"
      data-welcome-effects={welcomeEffects ? 'true' : 'false'}
    >
      {(dictation.status === 'listening' || dictation.status === 'transcribing') && (
        <DictationBar
          interim={dictation.interim}
          level={dictation.level}
          lowConfidence={dictationLowConfidence}
          languageLabel={dictationLanguageLabel}
          transcribing={dictation.status === 'transcribing'}
          onStop={dictation.stop}
        />
      )}
      <form
        className="kv-composer-box"
        data-composer-mode={mode}
        data-streaming={streaming ? 'true' : 'false'}
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <label className="sr-only" htmlFor="composer-message">
          Message Kavora
        </label>
        {(webSearch || deepResearch || extended) && (
          <div className="kv-composer-active-modes" aria-label="Active modes">
            {webSearch && (
              <button
                type="button"
                className="kv-composer-context-chip"
                aria-label="Turn off Web Search"
                disabled={streaming}
                onClick={handleToggleWebSearch}
              >
                <Globe aria-hidden="true" />
                <span>Search</span>
                <X className="kv-composer-context-chip-close" aria-hidden="true" />
              </button>
            )}
            {deepResearch && (
              <button
                type="button"
                className="kv-composer-context-chip"
                aria-label="Turn off Deep Research"
                disabled={streaming}
                onClick={handleToggleDeepResearch}
              >
                <Microscope aria-hidden="true" />
                <span>Deep Research</span>
                <X className="kv-composer-context-chip-close" aria-hidden="true" />
              </button>
            )}
            {extended && (
              <button
                type="button"
                className="kv-composer-context-chip"
                aria-label="Turn off Think"
                disabled={streaming}
                onClick={handleToggleExtended}
              >
                <Lightbulb aria-hidden="true" />
                <span>Think</span>
                <X className="kv-composer-context-chip-close" aria-hidden="true" />
              </button>
            )}
          </div>
        )}
        <div className="kv-composer-input-wrap">
          <AnimatedComposerTextarea
            animatePlaceholder={
              suggestionsAllowed &&
              !isComposing &&
              dictation.status !== 'listening' &&
              dictation.status !== 'transcribing'
            }
            isPrivateMode={privateMode}
            ref={textarea}
            id="composer-message"
            className="kv-composer-input border-0 bg-transparent p-0 min-h-12 resize-none rounded-none outline-none text-base leading-6 placeholder:text-[var(--text-faint)] focus-visible:border-transparent md:text-base"
            placeholder="Message Kavora…"
            maxLength={MAX_DRAFT_LENGTH}
            value={draft}
            onFocus={() => setInputFocused(true)}
            onBlur={() => setInputFocused(false)}
            onChange={(e) => updateDraft(e.target.value)}
            onCompositionStart={() => {
              isComposingRef.current = true;
              setIsComposing(true);
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
              setIsComposing(false);
            }}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing &&
                !isComposingRef.current &&
                e.keyCode !== 229
              ) {
                if (isMobileInputContext()) {
                  return;
                }
                e.preventDefault();
                if (!streamingRef.current) send();
              }
            }}
          />
        </div>
        {!privateMode && (
          <div className="kv-composer-attachments">
            <AttachmentTray
              attachments={attachments}
              onChange={setAttachments}
              onBusyChange={setAttachmentsBusy}
              onBlockedChange={setAttachmentsBlocked}
              resetSignal={attachmentReset}
              openSignal={attachSignal}
              disabled={streaming}
            />
          </div>
        )}
        <div className="kv-composer-rail" data-testid="composer-rail">
          <div className="kv-composer-rail-group">
            <span ref={menuRef} className="kv-composer-more">
              <button
                ref={moreTriggerRef}
                type="button"
                aria-label="More options"
                title="More options"
                aria-expanded={menuOpen || pluginPickerOpen}
                aria-haspopup="menu"
                data-testid="command-menu-trigger"
                disabled={streaming || privateMode}
                onClick={() => {
                  setPluginPickerOpen(false);
                  setMenuOpen((open) => !open);
                }}
                className="kv-composer-icon-btn"
              >
                <Plus strokeWidth={1.75} aria-hidden="true" focusable="false" />
              </button>
              {menuOpen && (
                <CommandMenu
                  extended={extended}
                  webSearch={webSearch}
                  deepResearch={deepResearch}
                  disabled={streaming}
                  onAttach={requestAttach}
                  onToggleExtended={() => {
                    handleToggleExtended();
                    closeMenu(true);
                  }}
                  onToggleWebSearch={() => {
                    handleToggleWebSearch();
                    closeMenu(true);
                  }}
                  onToggleDeepResearch={() => {
                    handleToggleDeepResearch();
                    closeMenu(true);
                  }}
                  onPlugins={() => {
                    setMenuOpen(false);
                    setPluginPickerOpen(true);
                  }}
                />
              )}
              {pluginPickerOpen && <PluginTurnPicker />}
            </span>
            <button
              type="button"
              aria-label="Web Search"
              aria-pressed={webSearch}
              aria-describedby={WEB_SEARCH_HINT_ID}
              data-testid="web-search-toggle"
              disabled={streaming || privateMode}
              onClick={handleToggleWebSearch}
              className="kv-composer-pill kv-composer-pill-web kv-composer-secondary-tool"
              data-mode="search"
            >
              <Globe strokeWidth={1.75} aria-hidden="true" focusable="false" />
              <span className="kv-composer-pill-label">Search</span>
              {webSearch && <Check className="kv-composer-selected-check" aria-hidden="true" />}
            </button>
            <span id={WEB_SEARCH_HINT_ID} className="sr-only">
              {webSearch
                ? 'Web search is on. Your next message will retrieve current web sources and cite them.'
                : 'Web search is off. Turn it on to retrieve current web sources for your next message.'}
            </span>
            <button
              type="button"
              aria-label="Deep Research"
              aria-pressed={deepResearch}
              aria-describedby={DEEP_RESEARCH_HINT_ID}
              data-testid="deep-research-toggle"
              disabled={streaming || privateMode}
              onClick={handleToggleDeepResearch}
              className="kv-composer-pill kv-composer-pill-deep kv-composer-secondary-tool"
              data-mode="research"
            >
              <Microscope strokeWidth={1.75} aria-hidden="true" focusable="false" />
              <span className="kv-composer-pill-label">Deep Research</span>
              {deepResearch && <Check className="kv-composer-selected-check" aria-hidden="true" />}
            </button>
            <span id={DEEP_RESEARCH_HINT_ID} className="sr-only">
              {deepResearch
                ? 'Deep Research is on. Your next message will run a multi-hop investigation with full-page reads, adversarial verification and claim-level citations.'
                : 'Deep Research is off. Turn it on for a thorough, source-checked investigation of your next message.'}
            </span>
            <button
              type="button"
              aria-label="Think"
              aria-pressed={extended}
              data-testid="think-toggle"
              disabled={streaming}
              onClick={handleToggleExtended}
              className="kv-composer-pill kv-composer-pill-think kv-composer-secondary-tool"
              data-mode="think"
            >
              <Lightbulb strokeWidth={1.75} aria-hidden="true" focusable="false" />
              <span className="kv-composer-pill-label">Think</span>
              {extended && <Check className="kv-composer-selected-check" aria-hidden="true" />}
            </button>
          </div>
          <div className="kv-composer-rail-group">
            <DictationButton
              disabled={privateMode || streaming || dictation.status === 'transcribing'}
              listening={dictation.status === 'listening' || dictation.status === 'transcribing'}
              supported={dictation.supported}
              errorCode={dictation.errorCode}
              onToggle={dictation.toggle}
            />
            {VOICE_ENABLED && !privateMode && (
              <VoiceButton onFinalTranscript={handleVoiceTranscript} disabled={streaming} />
            )}
            <span className="kv-composer-model-wrap">
              {/* The accessible description always carries the complete model
                  name, even when the visible chip falls back to its compact
                  form on a narrow screen. */}
              <span id="kv-composer-active-model" className="sr-only">
                {activeModelName}
              </span>
              <DropdownMenu
                align="end"
                contentClassName="kv-model-menu"
                trigger={
                  <button
                    type="button"
                    aria-label="Select model"
                    aria-describedby="kv-composer-active-model"
                    title={`Model: ${activeModelName}`}
                    data-testid="composer-model-picker"
                    data-model-unavailable={modelUnavailable ? 'true' : 'false'}
                    disabled={streaming}
                    className="kv-composer-model-btn"
                  >
                    <span
                      className="kv-model-mark kv-composer-model-mark"
                      data-logo={activeModelLogo}
                      aria-hidden="true"
                    />
                    <span className="kv-composer-model-name" aria-hidden="true">
                      <span className="kv-composer-model-name-full">{activeModelName}</span>
                      <span className="kv-composer-model-name-compact">
                        {compactActiveModelName}
                      </span>
                    </span>
                    <ChevronDown
                      className="kv-composer-model-chevron"
                      strokeWidth={1.75}
                      aria-hidden="true"
                      focusable="false"
                    />
                  </button>
                }
              >
                <div className="kv-model-head">
                  <Search className="kv-model-search-icon" aria-hidden="true" focusable="false" />
                  <input
                    type="search"
                    aria-label="Search models"
                    placeholder={`Search ${MODELS.length} models`}
                    value={modelSearch}
                    onChange={(event) => setModelSearch(event.target.value)}
                    onKeyDown={(event) => event.stopPropagation()}
                    className="kv-model-search"
                  />
                </div>
                {MODEL_CATEGORIES.map((category) => {
                  const categoryModels = filteredModels.filter(
                    (model) => model.category === category,
                  );
                  if (!categoryModels.length) return null;
                  return (
                    <div key={category} className="kv-model-category">
                      <div className="kv-model-category-title">{category}</div>
                      {categoryModels.map((model) => {
                        const selected = model.id === normalizedModelId;
                        return (
                          <MenuItem
                            key={model.id}
                            className="kv-model-menu-item"
                            selected={selected}
                            onSelect={() => handleSelectModel(model.id)}
                          >
                            <span className="kv-model-mark-tile" aria-hidden="true">
                              <span className="kv-model-mark" data-logo={model.logo} />
                            </span>
                            <span className="kv-model-option">
                              <span className="kv-model-name">{model.label}</span>
                              <small className="kv-model-meta">
                                {PROVIDER_LABELS[model.provider]} ·{' '}
                                {formatContextWindow(model.contextWindow)}
                              </small>
                            </span>
                            <span className="kv-model-tail">
                              {selected ? (
                                <Check
                                  className="kv-model-check"
                                  aria-label="Selected"
                                  strokeWidth={2.25}
                                />
                              ) : (
                                <small className="kv-model-badge">{model.badge}</small>
                              )}
                            </span>
                          </MenuItem>
                        );
                      })}
                    </div>
                  );
                })}
                {!filteredModels.length && (
                  <div className="kv-model-empty">No models match “{modelSearch.trim()}”.</div>
                )}
                {/* Softens a row that is half-scrolled out of the list. */}
                <div className="kv-model-fade" aria-hidden="true" />
              </DropdownMenu>
              {modelUnavailable && (
                <span role="status" className="kv-model-unavailable">
                  This saved model is unavailable. Select another model to send; history is
                  preserved.
                </span>
              )}
            </span>
            {streaming ? (
              <button
                type="button"
                aria-label="Stop response"
                data-testid="stop-button"
                onClick={onStop}
                className="kv-composer-send"
              >
                <Square fill="currentColor" aria-hidden="true" focusable="false" />
              </button>
            ) : (
              <button
                type="submit"
                aria-label="Send message"
                data-testid="send-button"
                disabled={!canSend}
                className="kv-composer-send"
              >
                <ArrowUp strokeWidth={2.25} aria-hidden="true" focusable="false" />
              </button>
            )}
          </div>
        </div>
      </form>
    </div>
  );
});
