export const SPLASH_SESSION_STORAGE_KEY = 'kavora:splash-screen:shown';

/**
 * Record the first load before paint so repeat visits in this tab never flash
 * the decorative splash. Its lifetime is entirely CSS, even before hydration.
 */
export const SPLASH_SESSION_CHECK_SCRIPT = `try {
  if (window.sessionStorage.getItem(${JSON.stringify(SPLASH_SESSION_STORAGE_KEY)}) === 'true') {
    document.documentElement.setAttribute('data-kavora-splash-seen', 'true');
  } else {
    window.sessionStorage.setItem(${JSON.stringify(SPLASH_SESSION_STORAGE_KEY)}, 'true');
  }
} catch {}`;
