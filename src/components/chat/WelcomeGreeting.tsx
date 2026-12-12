'use client';

import '@/styles/welcome-greeting.css';
import { memo } from 'react';

const GREETING = 'What are you working on?';

/**
 * The complete sentence is present on first render. First-visit motion is a
 * brief, non-blocking entrance owned by CSS; assistive technology and reduced
 * motion never wait for a timer or per-character reveal.
 */
export const WelcomeGreeting = memo(function WelcomeGreeting({ animate }: { animate: boolean }) {
  return (
    <h2
      className="kv-greeting kv-typewriter-greeting"
      aria-label={GREETING}
      data-animated={animate ? 'true' : 'false'}
      data-complete="true"
      data-testid="welcome-greeting"
    >
      <span className="kv-greeting-text" aria-hidden="true">
        {GREETING}
      </span>
    </h2>
  );
});
