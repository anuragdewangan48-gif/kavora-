import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SplashScreen } from '@/components/ui/SplashScreen';
import { SPLASH_SESSION_CHECK_SCRIPT, SPLASH_SESSION_STORAGE_KEY } from '@/lib/splash-screen';

const SEEN_ATTRIBUTE = 'data-kavora-splash-seen';

function runBeforePaint() {
  // Execute the exact script serialized by the root layout, not a duplicate.
  new Function('window', 'document', SPLASH_SESSION_CHECK_SCRIPT)(window, document);
}

afterEach(() => {
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  document.documentElement.removeAttribute(SEEN_ATTRIBUTE);
});

describe('SplashScreen', () => {
  it('renders a decorative, click-through wordmark without client timers', () => {
    vi.useFakeTimers();
    try {
      render(<SplashScreen />);
      const mark = screen.getByText('Kavora');
      const splash = mark.closest('.kavora-splash-screen');
      expect(splash).toHaveAttribute('aria-hidden', 'true');
      expect(splash).toHaveClass('pointer-events-none');
      expect(screen.queryByRole('status', { name: 'Loading Kavora' })).not.toBeInTheDocument();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('records first paint and suppresses the mark on later loads in the same tab', () => {
    runBeforePaint();
    expect(window.sessionStorage.getItem(SPLASH_SESSION_STORAGE_KEY)).toBe('true');
    expect(document.documentElement).not.toHaveAttribute(SEEN_ATTRIBUTE);

    runBeforePaint();
    expect(document.documentElement).toHaveAttribute(SEEN_ATTRIBUTE, 'true');
  });

  it('falls back to the same finite CSS entrance when storage is unavailable', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('Storage unavailable');
    });

    expect(runBeforePaint).not.toThrow();
    expect(document.documentElement).not.toHaveAttribute(SEEN_ATTRIBUTE);
  });
});
