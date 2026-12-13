import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/components/layout/theme-provider';
import { Toaster } from '@/components/ui/sonner';
import { WorkspaceShell } from '@/components/layout/WorkspaceShell';
import { AppearanceSection } from '@/features/settings/sections/AppearanceSection';
import { useThemePreference } from '@/features/settings/use-theme-preference';
import { signInWithPassword, signOut, useSettings } from '@/features/settings/use-settings';
import { SETTINGS_CACHE_KEY } from '@/features/settings/settings-schema';
import { resetSettingsSyncForTests } from '@/features/settings/settings-sync';

const OLD_SERVER_SETTINGS = {
  appearance: { theme: 'light', textSize: 'default' },
  chat: {
    responseStyle: 'balanced',
    defaultExtendedThinking: false,
    webSearchDefault: false,
    deepResearchDefault: false,
    systemInstructions: '',
  },
};

function seedAuthSession() {
  localStorage.setItem(
    'sb-testref-auth-token',
    JSON.stringify({
      access_token: 'test-jwt-token',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: {
        id: 'user-123',
        email: 'areeba@example.com',
        user_metadata: { display_name: 'Areeba' },
      },
    }),
  );
}

function stubSettingsFetch() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/settings' && init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body));
      return Response.json({
        data: { ...OLD_SERVER_SETTINGS, ...body },
        version: 2,
        updatedAt: new Date().toISOString(),
      });
    }
    if (url === '/api/settings') {
      // Stale copy: the server still holds the pre-selection theme.
      return Response.json({
        data: OLD_SERVER_SETTINGS,
        version: 1,
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function cachedTheme(): string | null {
  try {
    return (
      JSON.parse(localStorage.getItem(SETTINGS_CACHE_KEY) ?? 'null')?.data?.appearance?.theme ??
      null
    );
  } catch {
    return null;
  }
}

function htmlTheme(): string {
  const cl = document.documentElement.className;
  if (cl.split(/\s+/).includes('dark')) return 'dark';
  if (cl.split(/\s+/).includes('light')) return 'light';
  return cl || '(none)';
}

function openMenu(label: string) {
  fireEvent.pointerDown(screen.getByRole('button', { name: label }), { button: 0, ctrlKey: false });
}

function RapidThemeChanger() {
  const { setThemePreference } = useThemePreference();
  return (
    <button
      type="button"
      onClick={() => {
        const choices = ['dark', 'light', 'system'];
        for (let index = 0; index < 20; index += 1) {
          setThemePreference(choices[index % choices.length]);
        }
      }}
    >
      Rapidly change theme
    </button>
  );
}

function IndependentSettingsControls() {
  const { setThemePreference, theme } = useThemePreference();
  const other = useSettings();
  return (
    <>
      <button onClick={() => setThemePreference('dark')}>Select dark</button>
      <button onClick={() => other.update({ appearance: { textSize: 'large' } })}>
        Change text size
      </button>
      <output data-testid="first-theme">{theme}</output>
      <output data-testid="second-theme">{other.data.appearance.theme}</output>
    </>
  );
}

function stubMatchMedia(matches: boolean) {
  window.matchMedia = vi.fn().mockImplementation(() => ({
    matches,
    media: '',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    onchange: null,
    dispatchEvent: vi.fn(),
  }));
}

beforeAll(() => {
  stubMatchMedia(false);
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  window.PointerEvent = MouseEvent as typeof PointerEvent;
  window.HTMLElement.prototype.hasPointerCapture = () => false;
  window.HTMLElement.prototype.setPointerCapture = vi.fn();
  window.HTMLElement.prototype.releasePointerCapture = vi.fn();
});

beforeEach(() => {
  localStorage.clear();
  stubMatchMedia(false);
  document.documentElement.className = '';
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  document.documentElement.className = '';
});

describe('shared theme-change path', () => {
  it('keeps independent settings consumers in sync without restoring a stale theme', async () => {
    render(
      <ThemeProvider>
        <IndependentSettingsControls />
      </ThemeProvider>,
    );
    fireEvent.click(screen.getByText('Select dark'));
    fireEvent.click(screen.getByText('Change text size'));
    expect(htmlTheme()).toBe('dark');
    expect(cachedTheme()).toBe('dark');
    expect(screen.getByTestId('first-theme')).toHaveTextContent('dark');
    expect(screen.getByTestId('second-theme')).toHaveTextContent('dark');
  });

  it('restores an existing account theme on another session when the local cache is clean', async () => {
    seedAuthSession();
    localStorage.setItem('theme', 'dark');
    localStorage.setItem(
      SETTINGS_CACHE_KEY,
      JSON.stringify({
        data: { ...OLD_SERVER_SETTINGS, appearance: { theme: 'dark', textSize: 'default' } },
        updatedAt: Date.now() - 60_000,
        syncPending: false,
        accountId: 'user-123',
      }),
    );
    stubSettingsFetch();
    render(
      <ThemeProvider>
        <IndependentSettingsControls />
      </ThemeProvider>,
    );
    await waitFor(() => expect(htmlTheme()).toBe('light'));
    expect(localStorage.getItem('theme')).toBe('light');
    expect(cachedTheme()).toBe('light');
  });

  it('ignores a slow cloud read after a different consumer selects a theme', async () => {
    seedAuthSession();
    let resolveGet!: (response: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/settings' && init?.method !== 'PATCH') {
          return new Promise<Response>((resolve) => {
            resolveGet = resolve;
          });
        }
        return Promise.resolve(Response.json({ accepted: true }));
      }),
    );
    render(
      <ThemeProvider>
        <IndependentSettingsControls />
      </ThemeProvider>,
    );
    await waitFor(() => expect(resolveGet).toBeDefined());
    fireEvent.click(screen.getByText('Select dark'));
    resolveGet(Response.json({ data: OLD_SERVER_SETTINGS, updatedAt: '2026-01-01T00:00:00.000Z' }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(htmlTheme()).toBe('dark');
    expect(cachedTheme()).toBe('dark');
  });

  it('retains an unsynced account choice through sign out and a fresh session', async () => {
    seedAuthSession();
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://testref.supabase.co');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'public-test-key');
    localStorage.setItem('theme', 'dark');
    localStorage.setItem(
      SETTINGS_CACHE_KEY,
      JSON.stringify({
        data: { ...OLD_SERVER_SETTINGS, appearance: { theme: 'dark', textSize: 'default' } },
        updatedAt: Date.now(),
        syncPending: true,
        accountId: 'user-123',
      }),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/auth/v1/logout')) return new Response(null, { status: 204 });
        if (init?.method === 'PATCH') return Response.json({ accepted: true });
        return Response.json({ data: OLD_SERVER_SETTINGS, updatedAt: '2026-01-01T00:00:00.000Z' });
      }),
    );
    await signOut();
    resetSettingsSyncForTests();
    seedAuthSession();
    render(
      <ThemeProvider>
        <IndependentSettingsControls />
      </ThemeProvider>,
    );
    await waitFor(() => expect(cachedTheme()).toBe('dark'));
    await waitFor(
      () =>
        expect(
          vi
            .mocked(fetch)
            .mock.calls.some(
              ([, init]) =>
                init?.method === 'PATCH' &&
                JSON.parse(String(init.body)).appearance?.theme === 'dark',
            ),
        ).toBe(true),
      { timeout: 3000 },
    );
    expect(htmlTheme()).toBe('dark');
  });

  it('refreshes a clean account preference when the session regains focus', async () => {
    seedAuthSession();
    let serverTheme = 'light';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          data: { ...OLD_SERVER_SETTINGS, appearance: { theme: serverTheme, textSize: 'default' } },
          updatedAt: '2026-01-01T00:00:00.000Z',
        }),
      ),
    );
    render(
      <ThemeProvider>
        <IndependentSettingsControls />
      </ThemeProvider>,
    );
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThan(0));
    await waitFor(() => expect(cachedTheme()).toBe('light'));
    serverTheme = 'dark';
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(htmlTheme()).toBe('dark'));
    expect(cachedTheme()).toBe('dark');
  });

  it('recovers the signed-out pending choice when signing back in without remounting', async () => {
    seedAuthSession();
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://testref.supabase.co');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'public-test-key');
    localStorage.setItem('theme', 'dark');
    localStorage.setItem(
      SETTINGS_CACHE_KEY,
      JSON.stringify({
        data: { ...OLD_SERVER_SETTINGS, appearance: { theme: 'dark', textSize: 'default' } },
        updatedAt: Date.now(),
        syncPending: true,
        accountId: 'user-123',
      }),
    );
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/auth/v1/logout')) return new Response(null, { status: 204 });
      if (init?.method === 'PATCH') return Response.json({ accepted: true });
      return Response.json({ data: OLD_SERVER_SETTINGS, updatedAt: '2026-01-01T00:00:00.000Z' });
    });
    vi.stubGlobal('fetch', fetchMock);
    await signOut();
    resetSettingsSyncForTests();
    render(
      <ThemeProvider>
        <IndependentSettingsControls />
      </ThemeProvider>,
    );
    seedAuthSession();
    fireEvent(window, new Event('kavora:supabase-session-change'));
    await waitFor(
      () =>
        expect(
          fetchMock.mock.calls.some(
            ([, init]) =>
              init?.method === 'PATCH' &&
              JSON.parse(String(init.body)).appearance?.theme === 'dark',
          ),
        ).toBe(true),
      { timeout: 3000 },
    );
    expect(htmlTheme()).toBe('dark');
  });

  it('quick menu applies Light, Dark and System immediately and persists them to the settings cache', async () => {
    render(
      <ThemeProvider>
        <WorkspaceShell />
      </ThemeProvider>,
    );

    openMenu('Change theme');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Dark' }));
    expect(htmlTheme()).toBe('dark');
    expect(cachedTheme()).toBe('dark');

    openMenu('Change theme');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Light' }));
    expect(htmlTheme()).toBe('light');
    expect(cachedTheme()).toBe('light');

    openMenu('Change theme');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'System' }));
    expect(cachedTheme()).toBe('system');
    // matchMedia reports light, so System resolves to light
    expect(htmlTheme()).toBe('light');
  });

  it('command palette theme actions use the same persisted path', async () => {
    render(
      <ThemeProvider>
        <WorkspaceShell />
      </ThemeProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open quick search' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Switch to Dark theme' }));
    expect(htmlTheme()).toBe('dark');
    expect(cachedTheme()).toBe('dark');
  });

  it('quick menu choice survives client-side navigation to Appearance Settings and back', async () => {
    const { rerender } = render(
      <ThemeProvider>
        <WorkspaceShell key="shell-1" />
      </ThemeProvider>,
    );

    openMenu('Change theme');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Dark' }));
    expect(htmlTheme()).toBe('dark');

    // Navigate to /settings (SPA navigation keeps the layout-mounted provider)
    rerender(
      <ThemeProvider>
        <AppearanceSection key="settings" />
      </ThemeProvider>,
    );
    await waitFor(() => expect(htmlTheme()).toBe('dark'));
    expect(cachedTheme()).toBe('dark');

    // ...and back to the workspace
    rerender(
      <ThemeProvider>
        <WorkspaceShell key="shell-2" />
      </ThemeProvider>,
    );
    await waitFor(() => expect(htmlTheme()).toBe('dark'));
  });

  it('Appearance Settings applies Light, Dark and System immediately and persists them', async () => {
    render(
      <ThemeProvider>
        <AppearanceSection />
      </ThemeProvider>,
    );

    const pick = async (label: string, expected: string) => {
      fireEvent.click(screen.getByRole('button', { name: 'Theme' }));
      fireEvent.click(await screen.findByRole('radio', { name: label }));
      expect(cachedTheme()).toBe(expected);
    };

    await pick('Dark', 'dark');
    expect(htmlTheme()).toBe('dark');
    await pick('Light', 'light');
    expect(htmlTheme()).toBe('light');
    await pick('System', 'system');
    expect(htmlTheme()).toBe('light'); // matches:false -> System resolves light
  });

  it('signed-in quick menu selection is PATCHed to the account', async () => {
    seedAuthSession();
    const fetchMock = stubSettingsFetch();
    render(
      <ThemeProvider>
        <WorkspaceShell />
      </ThemeProvider>,
    );

    openMenu('Change theme');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Dark' }));
    expect(htmlTheme()).toBe('dark');

    await waitFor(
      () =>
        expect(
          fetchMock.mock.calls.some(
            ([url, init]) =>
              String(url) === '/api/settings' &&
              init?.method === 'PATCH' &&
              JSON.parse(String(init.body))?.appearance?.theme === 'dark',
          ),
        ).toBe(true),
      { timeout: 3000 },
    );
  });

  it('coalesces 20 rapid signed-in theme changes into one final write', async () => {
    seedAuthSession();
    const patches: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/settings' && init?.method === 'PATCH') {
        patches.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json({
          data: OLD_SERVER_SETTINGS,
          version: 2,
          updatedAt: new Date().toISOString(),
        });
      }
      if (String(input) === '/api/settings') {
        return Response.json({
          data: OLD_SERVER_SETTINGS,
          version: 1,
          updatedAt: '2026-01-01T00:00:00.000Z',
        });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <ThemeProvider>
        <RapidThemeChanger />
      </ThemeProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Rapidly change theme' }));

    await waitFor(() => expect(patches).toHaveLength(1), { timeout: 3000 });
    expect(patches[0]).toEqual({ appearance: { theme: 'light' } });
    expect(cachedTheme()).toBe('light');
  });

  it('signs out and back in cleanly, then syncs with the renewed account token', async () => {
    seedAuthSession();
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://testref.supabase.co');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'public-test-key');
    localStorage.setItem(
      SETTINGS_CACHE_KEY,
      JSON.stringify({
        data: OLD_SERVER_SETTINGS,
        updatedAt: Date.now(),
        syncPending: true,
        accountId: 'user-123',
      }),
    );
    const patchHeaders: Headers[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/auth/v1/logout')) return new Response(null, { status: 204 });
      if (url.includes('/auth/v1/token?grant_type=password')) {
        return Response.json({
          access_token: 'signed-in-again-token',
          refresh_token: 'refresh-again-token',
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          user: { id: 'user-123', email: 'areeba@example.com', user_metadata: {} },
        });
      }
      if (url === '/api/settings' && init?.method === 'PATCH') {
        patchHeaders.push(new Headers(init.headers));
        return Response.json({
          data: OLD_SERVER_SETTINGS,
          version: 2,
          updatedAt: new Date().toISOString(),
        });
      }
      if (url === '/api/settings') {
        return Response.json({
          data: OLD_SERVER_SETTINGS,
          version: 1,
          updatedAt: '2026-01-01T00:00:00.000Z',
        });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await signOut();
    expect(localStorage.getItem(SETTINGS_CACHE_KEY)).toBeNull();
    await expect(signInWithPassword('areeba@example.com', 'password')).resolves.toMatchObject({
      id: 'user-123',
    });

    render(
      <ThemeProvider>
        <RapidThemeChanger />
      </ThemeProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Rapidly change theme' }));
    await waitFor(() => expect(patchHeaders.length).toBeGreaterThan(0), { timeout: 3000 });
    expect(patchHeaders[0].get('authorization')).toBe('Bearer signed-in-again-token');
  });

  it('a stale server copy cannot overwrite a freshly chosen theme', async () => {
    seedAuthSession();
    stubSettingsFetch();
    const { rerender } = render(
      <ThemeProvider>
        <WorkspaceShell key="shell-1" />
      </ThemeProvider>,
    );

    // Wait for the mount-time GET to settle
    await waitFor(() => expect(htmlTheme()).toBe('light'));

    openMenu('Change theme');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Dark' }));
    expect(htmlTheme()).toBe('dark');

    // Navigate to /settings and back; both remounts re-fetch the stale server copy
    rerender(
      <ThemeProvider>
        <AppearanceSection key="settings" />
      </ThemeProvider>,
    );
    await waitFor(() => expect(htmlTheme()).toBe('dark'));
    expect(cachedTheme()).toBe('dark');

    rerender(
      <ThemeProvider>
        <WorkspaceShell key="shell-2" />
      </ThemeProvider>,
    );
    await waitFor(() => expect(htmlTheme()).toBe('dark'));
    expect(cachedTheme()).toBe('dark');
  });

  it('preserves local settings through temporary network failure and syncs after reconnect', async () => {
    seedAuthSession();
    let offline = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/settings' && init?.method === 'PATCH') {
        if (offline)
          return Response.json({ error: { code: 'STORAGE_UNAVAILABLE' } }, { status: 503 });
        return Response.json({
          data: OLD_SERVER_SETTINGS,
          version: 2,
          updatedAt: new Date().toISOString(),
        });
      }
      if (String(input) === '/api/settings') {
        return Response.json({
          data: OLD_SERVER_SETTINGS,
          version: 1,
          updatedAt: '2026-01-01T00:00:00.000Z',
        });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <ThemeProvider>
        <WorkspaceShell />
        <Toaster />
      </ThemeProvider>,
    );
    await waitFor(() => expect(htmlTheme()).toBe('light'));

    openMenu('Change theme');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Dark' }));
    expect(htmlTheme()).toBe('dark');
    expect(localStorage.getItem('theme')).toBe('dark');

    expect(
      await screen.findByText(
        'Could not sync settings. Your change is saved on this device.',
        {},
        { timeout: 3000 },
      ),
    ).toBeInTheDocument();
    expect(htmlTheme()).toBe('dark');
    expect(localStorage.getItem('theme')).toBe('dark');
    expect(cachedTheme()).toBe('dark');
    expect(JSON.parse(localStorage.getItem(SETTINGS_CACHE_KEY) ?? '{}').syncPending).toBe(true);

    offline = false;
    window.dispatchEvent(new Event('online'));
    await waitFor(() => {
      const patches = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH');
      expect(patches.length).toBeGreaterThan(4);
    });
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem(SETTINGS_CACHE_KEY) ?? '{}').syncPending).toBe(false),
    );
    expect(htmlTheme()).toBe('dark');
  });

  it('defaults to Light even when the operating system prefers Dark', async () => {
    stubMatchMedia(true);
    render(
      <ThemeProvider>
        <WorkspaceShell />
      </ThemeProvider>,
    );

    await waitFor(() => expect(htmlTheme()).toBe('light'));
  });

  it('honors a Dark next-themes preference on reload without a settings cache', async () => {
    stubMatchMedia(false);
    localStorage.setItem('theme', 'dark');

    render(
      <ThemeProvider>
        <WorkspaceShell />
      </ThemeProvider>,
    );

    await waitFor(() => expect(htmlTheme()).toBe('dark'));
    expect(cachedTheme()).toBe('dark');
  });

  it('initial hydration applies the persisted theme without painting a wrong one first', async () => {
    // Simulate a reload: the pre-paint script already applied the stored
    // theme to <html>, and both persisted keys agree on 'dark'.
    localStorage.setItem(
      SETTINGS_CACHE_KEY,
      JSON.stringify({
        data: {
          appearance: { theme: 'dark', textSize: 'default' },
          chat: OLD_SERVER_SETTINGS.chat,
        },
        updatedAt: Date.now(),
      }),
    );
    localStorage.setItem('theme', 'dark');
    document.documentElement.className = 'dark';

    const seen: string[] = [];
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        // oldValue holds the class before each batched mutation. It is only
        // populated because the observe() call sets attributeOldValue: true.
        seen.push(mutation.oldValue ?? '');
      }
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
      attributeOldValue: true,
    });

    render(
      <ThemeProvider>
        <WorkspaceShell />
      </ThemeProvider>,
    );
    await waitFor(() => expect(htmlTheme()).toBe('dark'));
    observer.disconnect();

    // attributeOldValue is the class before each batched mutation; 'light'
    // ever appearing there means a wrong theme was painted on initial load.
    expect(
      seen.some((cls) => cls.split(/\s+/).includes('light')),
      `initial hydration painted the wrong theme: ${seen.join(' | ')}`,
    ).toBe(false);
    expect(htmlTheme()).toBe('dark');
  });

  it('an explicitly selected System theme resolves through the OS color scheme', async () => {
    stubMatchMedia(true); // dark OS
    render(
      <ThemeProvider>
        <WorkspaceShell />
      </ThemeProvider>,
    );

    openMenu('Change theme');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'System' }));
    await waitFor(() => expect(htmlTheme()).toBe('dark'));
    expect(cachedTheme()).toBe('system');
  });
});
