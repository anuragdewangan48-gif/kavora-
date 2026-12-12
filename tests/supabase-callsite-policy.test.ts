// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetRateLimitStore } from '@/lib/ai/rate-limit';
import { resetDbRateLimiters } from '@/server/db/request-owner';
import {
  getUXFrictionHotspots,
  recordUXFrictionEvents,
  resetUXFrictionStore,
} from '@/server/telemetry/ux-friction-store';

const OWNER = '11111111-1111-4111-8111-111111111111';
// Isolate verified identity and unrelated repository snapshots; route-level
// credential transport/configuration and the telemetry store remain real.
vi.mock('@/server/supabase/user', () => ({
  getAuthedUser: async () => ({
    id: '11111111-1111-4111-8111-111111111111',
    email: null,
    userMetadata: {},
  }),
}));
vi.mock('@/server/db/repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/db/repository')>()),
  getDatabaseForRequest: async () => ({
    listThreads: () => ({ items: [], nextCursor: null }),
  }),
}));
import { GET as settings } from '@/app/api/settings/route';
import { GET as archive } from '@/app/api/user/export/route';

const event = {
  type: 'dead_click',
  routePath: '/',
  selector: 'button',
  viewport: 'desktop',
  count: 1,
} as const;
const request = (path: string) =>
  new Request(`https://app.example.com${path}`, {
    headers: { authorization: 'Bearer synthetic-user-token' },
  });

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'synthetic-private-service-key');
  vi.stubEnv('KAVORA_OWNER_SECRET', 'synthetic-owner-secret-at-least-32-characters');
  vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', '');
  resetRateLimitStore();
  resetDbRateLimiters();
  resetUXFrictionStore();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetUXFrictionStore();
});

describe.each([
  ['http://127.0.0.1:54321', 'production'],
  ['http://public.example.com', 'test'],
  ['https://user:password@project.supabase.co', 'production'],
  ['https://project.supabase.co?token=synthetic-private', 'production'],
  ['https://project.supabase.co#synthetic-private', 'production'],
])('remaining Supabase callsites reject %s (%s)', (url, nodeEnv) => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', url);
    vi.stubEnv('NODE_ENV', nodeEnv);
  });

  it.each([
    ['settings', settings],
    ['export', archive],
  ] as const)('fails closed in %s before sending either credential', async (routeName, handler) => {
    const network = vi.fn(async () => Response.json([]));
    vi.stubGlobal('fetch', network);
    const response = await handler(
      request(routeName === 'settings' ? '/api/settings' : '/api/user/export'),
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'PERSISTENCE_UNAVAILABLE' } });
    expect(network).not.toHaveBeenCalled();
  });

  it('keeps optional UX aggregation local without transmitting a service key', async () => {
    const network = vi.fn(async (_input: unknown, init?: RequestInit) =>
      init?.method === 'POST' ? new Response(null, { status: 204 }) : Response.json([]),
    );
    vi.stubGlobal('fetch', network);
    await recordUXFrictionEvents([event]);
    expect(await getUXFrictionHotspots()).toMatchObject([{ type: 'dead_click', eventCount: 1 }]);
    expect(network).not.toHaveBeenCalled();
  });
});

describe('valid HTTPS transport positive controls', () => {
  beforeEach(() => vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://project.supabase.co'));
  it.each([
    [{ appearance: { theme: 'dark' } }, 'dark'],
    [null, 'system'],
  ])('uses the same settings-column precedence in exports and settings reads', async (legacy, theme) => {
    const fetchMock = vi.fn(async (url: string) => {
      if (!url.includes('/user_settings?')) return Response.json([]);
      const select = new URL(url).searchParams.get('select')?.split(',');
      return Response.json([{
        data: { appearance: { theme: 'system' } },
        ...(select?.includes('settings') ? { settings: legacy } : {}),
      }]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const response = await archive(request('/api/user/export'));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      settings: { source: 'server', account: { appearance: { theme } } },
    });
  });

  it('exports account/memory through the intended owner filters and header-only credentials', async () => {
    const network = vi.fn(async () => Response.json([]));
    vi.stubGlobal('fetch', network);
    const response = await archive(request('/api/user/export'));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ userId: OWNER, counts: { memory: 0 } });
    expect(network).toHaveBeenCalledTimes(2);
    const headers = network.mock.calls.map(
      (call) => new Headers((call as unknown as [unknown, RequestInit])[1].headers),
    );
    expect(headers.map((value) => value.get('authorization'))).toEqual([
      'Bearer synthetic-private-service-key',
      'Bearer synthetic-user-token',
    ]);
  });
});
