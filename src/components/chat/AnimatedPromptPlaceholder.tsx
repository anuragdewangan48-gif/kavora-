'use client';

import { memo, useEffect, useState, type ComponentProps } from 'react';
import { Textarea } from '@/components/ui/textarea';

export const ROTATING_PLACEHOLDER_PROMPTS = [
  'Turn my idea into a clear action plan',
  'Explain something complicated simply',
  'Help me write a thoughtful email',
  'Find and fix an error in my code',
  'Compare these ideas and their trade-offs',
  'Help me explore a new perspective',
] as const;
export const TYPE_CHARACTER_MS = 50;
export const DELETE_CHARACTER_MS = 25;
export const PROMPT_PAUSE_MS = 2000;

/** Only this leaf re-renders for character/cursor ticks; value stays user-owned. */
export const AnimatedComposerTextarea = memo(function AnimatedComposerTextarea({
  animatePlaceholder = true,
  isPrivateMode = false,
  placeholder = 'Message Kavora…',
  value,
  ...props
}: ComponentProps<typeof Textarea> & {
  animatePlaceholder?: boolean;
  isPrivateMode?: boolean;
}) {
  const [placeholderText, setPlaceholderText] = useState('');
  const [cursorVisible, setCursorVisible] = useState(true);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [visible, setVisible] = useState(true);
  const [preferencesReady, setPreferencesReady] = useState(false);
  const empty = value === undefined || value === '';
  const running = preferencesReady && animatePlaceholder && empty && !isPrivateMode && !reducedMotion && visible;
  const [wasRunning, setWasRunning] = useState(running);
  // Guarded state adjustment prevents a previous run flashing on resume.
  if (wasRunning !== running) {
    setWasRunning(running);
    setPlaceholderText('');
    setCursorVisible(true);
  }

  useEffect(() => {
    const media = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const updateMotion = () => {
      setReducedMotion(media?.matches ?? false);
      setPreferencesReady(true);
    };
    const updateVisibility = () => setVisible(!document.hidden);
    updateMotion();
    updateVisibility();
    media?.addEventListener('change', updateMotion);
    document.addEventListener('visibilitychange', updateVisibility);
    return () => {
      media?.removeEventListener('change', updateMotion);
      document.removeEventListener('visibilitychange', updateVisibility);
    };
  }, []);

  useEffect(() => {
    if (!running) return;
    let index = 0;
    let length = 0;
    let deleting = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const prompt = ROTATING_PLACEHOLDER_PROMPTS[index];
      length += deleting ? -1 : 1;
      setPlaceholderText(prompt.slice(0, length));
      let delay = deleting ? DELETE_CHARACTER_MS : TYPE_CHARACTER_MS;
      if (!deleting && length === prompt.length) {
        deleting = true;
        delay = PROMPT_PAUSE_MS;
      } else if (deleting && length === 0) {
        deleting = false;
        index = (index + 1) % ROTATING_PLACEHOLDER_PROMPTS.length;
        delay = TYPE_CHARACTER_MS;
      }
      timer = setTimeout(tick, delay);
    };
    // Reset on resume without writing state synchronously inside the effect.
    timer = setTimeout(() => {
      setPlaceholderText('');
      setCursorVisible(true);
      tick();
    }, TYPE_CHARACTER_MS);
    const cursor = setInterval(() => setCursorVisible((shown) => !shown), 500);
    return () => { clearTimeout(timer); clearInterval(cursor); };
  }, [running]);

  return (
    <Textarea
      {...props}
      value={value}
      placeholder={running ? `${placeholderText}${cursorVisible ? '|' : ''}` : placeholder}
    />
  );
});
