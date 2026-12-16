'use client';

import { useEffect, type RefObject } from 'react';

/** Ease playback rate instead of swapping animation durations (which jumps phase). */
export function usePrismMotion(rootRef: RefObject<HTMLDivElement | null>, active: boolean) {
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const media = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      const animations = (typeof root.getAnimations === 'function'
        ? root.getAnimations({ subtree: true }) : []).filter((animation) =>
        (animation as CSSAnimation).animationName?.startsWith('kv-prism-flow'),
      );
      if (media?.matches || document.hidden) {
        animations.forEach((animation) => animation.pause());
        root.dataset.prismPaused = 'true';
        return;
      }
      root.dataset.prismPaused = 'false';
      const rates = animations.map((animation) => animation.playbackRate);
      animations.forEach((animation) => animation.play());
      const target = active ? 5 : 1; // 9s idle / 5 = 1.8s active.
      let started: number | undefined;
      const ramp = (now: number) => {
        started ??= now;
        const progress = Math.min(1, (now - started) / 700);
        const eased = progress * progress * (3 - 2 * progress);
        animations.forEach((animation, index) => {
          const rate = rates[index] + (target - rates[index]) * eased;
          animation.updatePlaybackRate(rate);
        });
        if (progress < 1) frame = requestAnimationFrame(ramp);
      };
      if (animations.length) frame = requestAnimationFrame(ramp);
    };
    update();
    document.addEventListener('visibilitychange', update);
    media?.addEventListener('change', update);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', update);
      media?.removeEventListener('change', update);
    };
  }, [rootRef, active]);
}
