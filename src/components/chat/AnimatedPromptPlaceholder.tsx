'use client';

import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';

export const ROTATING_PLACEHOLDER_PROMPTS = [
  'Explain something complicated in simple terms...',
  'Help me write a professional email...',
  'Research a topic and compare the findings...',
  'Summarize this document...',
  'Find and fix an error in my code...',
  'Turn my idea into a clear action plan...',
  'Analyze this information and find insights...',
  'Help me understand a difficult concept...',
] as const;

export const ROTATION_INTERVAL_MS = 2800;
export const CLEAR_RESUME_DELAY_MS = 700;

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export interface AnimatedPromptPlaceholderProps {
  /** True when the textarea has no user text and no active IME composition. */
  isEmpty: boolean;
  /** True when voice dictation is actively listening or transcribing. */
  isDictating?: boolean;
  /** Increments on message submission so empty composer resumes without clear delay. */
  submissionNonce?: number;
}

/**
 * Decorative rotating placeholder overlay for an empty composer.
 * Never modifies textarea value, layout geometry, focus, or user input.
 */
export const AnimatedPromptPlaceholder = memo(function AnimatedPromptPlaceholder({
  isEmpty,
  isDictating = false,
  submissionNonce = 0,
}: AnimatedPromptPlaceholderProps) {
  const [reducedMotion, setReducedMotion] = useState(false);

  const layerRef = useRef<HTMLSpanElement>(null);
  const slotARef = useRef<HTMLSpanElement>(null);
  const slotBRef = useRef<HTMLSpanElement>(null);

  const controllerRef = useRef<{
    index: number;
    activeSlot: 'A' | 'B';
    hadInput: boolean;
    wasDictating: boolean;
    lastSubmissionNonce: number;
    mode: 'idle' | 'delay' | 'rotating';
    remainingMs: number;
    startedAt: number;
    initialized: boolean;
  }>({
    index: 0,
    activeSlot: 'A',
    hadInput: !isEmpty,
    wasDictating: isDictating,
    lastSubmissionNonce: submissionNonce,
    mode: 'idle',
    remainingMs: ROTATION_INTERVAL_MS,
    startedAt: 0,
    initialized: false,
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReducedMotion(preference.matches);
    update();
    preference.addEventListener('change', update);
    return () => preference.removeEventListener('change', update);
  }, []);

  const enabled = !reducedMotion && !isDictating;

  useIsomorphicLayoutEffect(() => {
    const layer = layerRef.current;
    const slotA = slotARef.current;
    const slotB = slotBRef.current;
    const ctrl = controllerRef.current;

    if (!enabled || !layer || !slotA || !slotB) {
      ctrl.mode = 'idle';
      ctrl.wasDictating = isDictating;
      ctrl.lastSubmissionNonce = submissionNonce;
      if (!isEmpty) ctrl.hadInput = true;
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;

    const getSlots = () =>
      ctrl.activeSlot === 'A'
        ? { current: slotA, next: slotB, nextName: 'B' as const }
        : { current: slotB, next: slotA, nextName: 'A' as const };

    const showPrompt = (promptIndex: number, transition: 'static' | 'enter' | 'rotate') => {
      const prompt = ROTATING_PLACEHOLDER_PROMPTS[promptIndex];
      const { current, next, nextName } = getSlots();

      if (transition === 'static') {
        current.textContent = prompt;
        current.setAttribute('data-testid', 'animated-prompt-text');
        current.className = 'kv-composer-prompt-item kv-composer-prompt-active';
        next.textContent = '';
        next.removeAttribute('data-testid');
        next.className = 'kv-composer-prompt-item kv-composer-prompt-idle';
        layer.dataset.state = 'visible';
        return;
      }

      if (transition === 'enter') {
        next.textContent = prompt;
        next.setAttribute('data-testid', 'animated-prompt-text');
        next.className = 'kv-composer-prompt-item';
        void next.offsetWidth;
        next.className = 'kv-composer-prompt-item kv-composer-prompt-enter';
        current.textContent = '';
        current.removeAttribute('data-testid');
        current.className = 'kv-composer-prompt-item kv-composer-prompt-idle';
        ctrl.activeSlot = nextName;
        layer.dataset.state = 'visible';
        return;
      }

      // Vertical exit of current prompt + vertical entrance of next prompt.
      current.removeAttribute('data-testid');
      current.className = 'kv-composer-prompt-item kv-composer-prompt-exit';

      next.textContent = prompt;
      next.setAttribute('data-testid', 'animated-prompt-text');
      next.className = 'kv-composer-prompt-item';
      void next.offsetWidth;
      next.className = 'kv-composer-prompt-item kv-composer-prompt-enter';

      ctrl.activeSlot = nextName;
      layer.dataset.state = 'visible';
    };

    const scheduleTick = (delayMs: number) => {
      clearTimeout(timer);
      if (document.hidden) return;
      ctrl.remainingMs = delayMs;
      ctrl.startedAt = Date.now();
      timer = setTimeout(() => {
        if (ctrl.mode === 'delay') {
          ctrl.index = (ctrl.index + 1) % ROTATING_PLACEHOLDER_PROMPTS.length;
          ctrl.mode = 'rotating';
          showPrompt(ctrl.index, 'enter');
          scheduleTick(ROTATION_INTERVAL_MS);
          return;
        }
        if (ctrl.mode === 'rotating') {
          ctrl.index = (ctrl.index + 1) % ROTATING_PLACEHOLDER_PROMPTS.length;
          showPrompt(ctrl.index, 'rotate');
          scheduleTick(ROTATION_INTERVAL_MS);
        }
      }, delayMs);
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        clearTimeout(timer);
        if (ctrl.startedAt > 0 && ctrl.mode !== 'idle') {
          const elapsed = Date.now() - ctrl.startedAt;
          ctrl.remainingMs = Math.max(50, ctrl.remainingMs - elapsed);
          ctrl.startedAt = 0;
        }
        layer.classList.add('kv-composer-prompt-paused');
      } else {
        layer.classList.remove('kv-composer-prompt-paused');
        if (ctrl.mode === 'delay' || ctrl.mode === 'rotating') {
          scheduleTick(ctrl.remainingMs);
        }
      }
    };

    const submitted = submissionNonce !== ctrl.lastSubmissionNonce;
    ctrl.lastSubmissionNonce = submissionNonce;
    const resumedFromDictation = ctrl.wasDictating && !isDictating;
    ctrl.wasDictating = isDictating;

    if (!isEmpty) {
      // User started typing or IME composition: immediately stop & hide.
      clearTimeout(timer);
      ctrl.initialized = true;
      ctrl.hadInput = true;
      ctrl.mode = 'idle';
      ctrl.startedAt = 0;
      layer.dataset.state = 'hidden';
      const { current, next } = getSlots();
      current.className = 'kv-composer-prompt-item kv-composer-prompt-active';
      next.textContent = '';
      next.removeAttribute('data-testid');
      next.className = 'kv-composer-prompt-item kv-composer-prompt-idle';
      return () => clearTimeout(timer);
    }

    // Composer is empty and enabled.
    document.addEventListener('visibilitychange', onVisibilityChange);

    if (!ctrl.initialized) {
      ctrl.initialized = true;
      ctrl.hadInput = false;
      ctrl.mode = 'rotating';
      showPrompt(ctrl.index, 'static');
      if (document.hidden) {
        layer.classList.add('kv-composer-prompt-paused');
        ctrl.remainingMs = ROTATION_INTERVAL_MS;
      } else {
        scheduleTick(ROTATION_INTERVAL_MS);
      }
    } else if (submitted) {
      // Message submitted and composer became empty again: resume immediately.
      const wasRotating = ctrl.mode === 'rotating';
      ctrl.hadInput = false;
      ctrl.mode = 'rotating';
      if (!wasRotating || layer.dataset.state === 'hidden') {
        ctrl.index = (ctrl.index + 1) % ROTATING_PLACEHOLDER_PROMPTS.length;
        showPrompt(ctrl.index, 'enter');
        scheduleTick(ROTATION_INTERVAL_MS);
      } else {
        scheduleTick(ctrl.remainingMs);
      }
    } else if (ctrl.hadInput) {
      // User cleared input manually: wait before resuming rotation (CLEAR_RESUME_DELAY_MS).
      ctrl.hadInput = false;
      ctrl.mode = 'delay';
      layer.dataset.state = 'hidden';
      scheduleTick(CLEAR_RESUME_DELAY_MS);
    } else if (resumedFromDictation || layer.dataset.state === 'hidden') {
      ctrl.mode = 'rotating';
      showPrompt(ctrl.index, 'enter');
      scheduleTick(ROTATION_INTERVAL_MS);
    } else {
      ctrl.mode = 'rotating';
      scheduleTick(ROTATION_INTERVAL_MS);
    }

    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [enabled, isEmpty, isDictating, submissionNonce]);

  if (!enabled) return null;

  return (
    <span
      ref={layerRef}
      className="kv-composer-prompt"
      aria-hidden="true"
      data-testid="animated-prompt"
    >
      <span
        ref={slotARef}
        className="kv-composer-prompt-item kv-composer-prompt-active"
        data-testid="animated-prompt-text"
      >
        {ROTATING_PLACEHOLDER_PROMPTS[0]}
      </span>
      <span ref={slotBRef} className="kv-composer-prompt-item kv-composer-prompt-idle" />
    </span>
  );
});
