'use client';

import { useRef } from 'react';
import styles from './welcome.module.css';

export function WelcomeShowcase() {
  const card = useRef<HTMLElement>(null);
  return (
    <figure ref={card} className={styles.composerVisual}
        onPointerMove={(event) => {
          if (event.pointerType !== 'mouse' || !window.matchMedia('(prefers-reduced-motion: no-preference)').matches) return;
          const rect = event.currentTarget.getBoundingClientRect();
          const x = Math.max(-1, Math.min(1, ((event.clientX - rect.left) / rect.width - 0.5) * 2));
          const y = Math.max(-1, Math.min(1, ((event.clientY - rect.top) / rect.height - 0.5) * 2));
          card.current?.style.setProperty('--tilt-x', `${-y * 5}deg`);
          card.current?.style.setProperty('--tilt-y', `${x * 7}deg`);
        }}
        onPointerLeave={() => {
          card.current?.style.removeProperty('--tilt-x');
          card.current?.style.removeProperty('--tilt-y');
        }} aria-label="Illustration of the Kavora Pro composer">
      <div className={styles.composerFace}>
        <p>Ask Kavora</p>
        <figcaption className={styles.composerBar}>
          <strong>Kavora Pro</strong>
          <span className={styles.composerGlyph} aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 18V6m-5 5 5-5 5 5" />
            </svg>
          </span>
        </figcaption>
      </div>
    </figure>
  );
}
