'use client';

import { useEffect, useRef, useState } from 'react';

const EXAMPLE_PROMPTS = [
  'Explain this topic in simple words',
  'Help me write a professional email',
  'Debug my code and explain the problem',
  'Summarize this document for me',
  'Compare these two options',
  'Turn my idea into a practical plan',
  'Research this topic with reliable sources',
  'Create a study plan for this week',
  'Brainstorm ideas for my next project',
  'Make this paragraph clearer',
] as const;

const TYPE_MS = 30;
const ERASE_MS = 20;
const HOLD_MS = 1000;
const TRANSITION_MS = 180;

type Phase = 'typing' | 'holding' | 'erasing' | 'transition';

/** Decorative only: the textarea retains its own value, label and fallback placeholder. */
export function AnimatedPromptPlaceholder() {
  // The server and first client render both use the native placeholder.
  const [motionAllowed, setMotionAllowed] = useState(false);
  const layerRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setMotionAllowed(!preference.matches);
    update();
    preference.addEventListener('change', update);
    return () => preference.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    if (!motionAllowed) return;
    const layer = layerRef.current;
    const text = textRef.current;
    if (!layer || !text) return;

    let index = 0;
    let length = 0;
    let phase: Phase = 'typing';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = TYPE_MS;

    const tick = () => {
      const prompt = EXAMPLE_PROMPTS[index];
      if (phase === 'typing') {
        length += 1;
        text.textContent = prompt.slice(0, length);
        if (length === prompt.length) {
          phase = 'holding';
          delay = HOLD_MS;
        } else delay = TYPE_MS;
      } else if (phase === 'holding') {
        phase = 'erasing';
        length -= 1;
        text.textContent = prompt.slice(0, length);
        delay = ERASE_MS;
      } else if (phase === 'erasing') {
        length -= 1;
        text.textContent = prompt.slice(0, length);
        if (length === 0) {
          phase = 'transition';
          layer.classList.add('kv-composer-prompt-transition');
          delay = TRANSITION_MS;
        } else delay = ERASE_MS;
      } else {
        index = (index + 1) % EXAMPLE_PROMPTS.length;
        phase = 'typing';
        layer.classList.remove('kv-composer-prompt-transition');
        delay = TYPE_MS;
      }
      timer = setTimeout(tick, delay);
    };

    const onVisibilityChange = () => {
      clearTimeout(timer);
      layer.classList.toggle('kv-composer-prompt-paused', document.hidden);
      if (!document.hidden) timer = setTimeout(tick, delay);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    onVisibilityChange();
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [motionAllowed]);

  if (!motionAllowed) return null;
  return (
    <span
      ref={layerRef}
      className="kv-composer-prompt"
      aria-hidden="true"
      data-testid="animated-prompt"
    >
      <span className="kv-composer-prompt-text" ref={textRef} data-testid="animated-prompt-text" />
      <span className="kv-composer-prompt-caret" />
    </span>
  );
}
