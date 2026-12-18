// @vitest-environment node
/**
 * Deep Research page fetcher — SSRF hardening.
 *
 * Two confirmed gaps this pins:
 *
 * 1. Ports were never validated. The old policy only checked scheme and
 *    hostname, so `https://public.example.com:8442/` was fetched — and for a
 *    *pinned* transport that means "connect to public.example.com on 8442",
 *    which is how internal admin/database proxies sitting behind a public
 *    host get reached from inside the network. Redirect hops inherited the
 *    same hole.
 * 2. Each redirect hop re-resolved the hostname. A host that answers public
 *    on the first lookup and private on the second defeats a check-then-use
 *    pattern. Resolution is now memoized per fetch, so the address that was
 *    vetted is the address that is used.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  PAGE_FETCH_ALLOWED_PORTS,
  fetchFullPage,
  isAllowedFetchPort,
  normalizeFetchResponseStatus,
} from '@/server/search/page-fetcher';

const PUBLIC_LOOKUP = async () => ['93.184.216.34'];
const ARTICLE_HTML =
  '<html><head><title>Report</title></head><body><main><p>' +
  'A verifiable paragraph about the subject of this research brief. '.repeat(6) +
  '</p></main></body></html>';

function htmlResponse(body = ARTICLE_HTML) {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

describe('upstream response status normalization', () => {
  it.each([
    [200, 200],
    [404, 404],
    [599, 599],
    [undefined, 502],
    [0, 502],
    [100, 502],
    [600, 502],
    [200.5, 502],
  ])('normalizes %s to a valid Fetch status', (input, expected) => {
    expect(normalizeFetchResponseStatus(input)).toBe(expected);
  });
});

describe('port policy', () => {
  it('only allows the documented web ports', () => {
    expect(PAGE_FETCH_ALLOWED_PORTS).toEqual([80, 443]);
    expect(isAllowedFetchPort(new URL('https://example.com/'))).toBe(true);
    expect(isAllowedFetchPort(new URL('https://example.com:443/'))).toBe(true);
    expect(isAllowedFetchPort(new URL('http://example.com:80/'))).toBe(true);
    expect(isAllowedFetchPort(new URL('https://example.com:8443/'))).toBe(false);
    expect(isAllowedFetchPort(new URL('https://example.com:5432/'))).toBe(false);
    expect(isAllowedFetchPort(new URL('https://example.com:6379/'))).toBe(false);
  });

  it('refuses a non-web port before any network call', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => htmlResponse());
    const result = await fetchFullPage('https://example.com:8442/admin', {
      fetchImpl: fetchMock,
      lookup: PUBLIC_LOOKUP,
    });
    expect(result).toMatchObject({ ok: false, error: 'forbidden_host' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a redirect that moves to a non-web port', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(null, { status: 302, headers: { location: 'https://example.com:9200/_search' } }),
    );
    const result = await fetchFullPage('https://example.com/start', {
      fetchImpl: fetchMock,
      lookup: PUBLIC_LOOKUP,
    });
    expect(result).toMatchObject({ ok: false, error: 'forbidden_host' });
    // Only the first (allowed) request went out.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still follows same-host redirects that stay on an allowed port', async () => {
    let calls = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      calls += 1;
      if (calls === 1) return new Response(null, { status: 301, headers: { location: '/next' } });
      return htmlResponse();
    });
    const result = await fetchFullPage('https://example.com/start', {
      fetchImpl: fetchMock,
      lookup: PUBLIC_LOOKUP,
    });
    expect(result.ok).toBe(true);
  });
});

describe('DNS rebinding', () => {
  it('resolves each hostname once so the vetted address is the one used', async () => {
    const answers = [['93.184.216.34'], ['192.168.0.10']];
    const lookup = vi.fn(async () => answers.shift() ?? ['192.168.0.10']);
    let calls = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      calls += 1;
      if (calls === 1) return new Response(null, { status: 302, headers: { location: '/rebind' } });
      return htmlResponse();
    });

    const result = await fetchFullPage('https://example.com/start', {
      fetchImpl: fetchMock,
      lookup,
    });

    // The second (private) answer is never consulted: the memoized public
    // resolution is reused, so a rebinding host cannot swap addresses mid-fetch.
    expect(result.ok).toBe(true);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failed resolution across the same fetch', async () => {
    const lookup = vi.fn(async () => {
      throw new Error('DNS failure');
    });
    const fetchMock = vi.fn<typeof fetch>(async () => htmlResponse());
    const result = await fetchFullPage('https://unresolvable.example.com/', {
      fetchImpl: fetchMock,
      lookup,
    });
    expect(result).toMatchObject({ ok: false, error: 'forbidden_host' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
