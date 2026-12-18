/**
 * Direct HTTPS full-page enrichment/fallback for Deep Research.
 *
 * Tavily's `raw_content` covers most pages, but Cloudflare/JS-heavy sites often
 * still come back empty. This module fetches the page itself with strict SSRF
 * protection:
 *
 *  - Only absolute http(s) URLs without credentials are accepted.
 *  - Hostnames must be public: IPv4/IPv6 literals are rejected when they fall in
 *    private/loopback/link-local/CGNAT/reserved/metadata ranges, and DNS names are
 *    resolved (all answers checked) unless the caller injects its own resolver.
 *  - Redirects are followed manually (`redirect: 'manual'`), every hop is
 *    re-validated against the same rules, and at most 3 hops are allowed.
 *  - A hard byte cap (default 1 MB) and a hard timeout (default 6 s) bound every read.
 *  - The HTML is reduced to its main-content text (script/style/chrome removed).
 *
 * The returned text is UNTRUSTED third-party content. Callers must escape it via
 * `src/lib/ai/untrusted-content.ts` before putting it in a prompt.
 */
import { isIP } from 'node:net';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { domainFromUrl, normalizeSourceUrl } from './url';

export const PAGE_FETCH_TIMEOUT_MS = 6_000;
/**
 * Ports a research page read may use.
 *
 * Ports are part of the SSRF surface, not just the scheme: a *public* host
 * frequently fronts non-HTTP services on other ports (an admin panel on 8443,
 * a database proxy on 5432, a Redis bridge on 6379). Allowing arbitrary ports
 * let a redirect or a crafted result URL steer the pinned fetch at those
 * services from inside the network, which no hostname check can catch.
 */
export const PAGE_FETCH_ALLOWED_PORTS = [80, 443] as const;

export const PAGE_FETCH_MAX_BYTES = 1_000_000;
export const PAGE_FETCH_MAX_REDIRECTS = 3;
export const PAGE_FETCH_MAX_TEXT_CHARS = 24_000;

/**
 * Node can expose a missing/zero status for an incomplete upstream response.
 * The Fetch Response constructor rejects status 0, so normalize invalid values
 * to a gateway error instead of throwing out of the page-reading pipeline.
 */
export function normalizeFetchResponseStatus(statusCode: number | undefined): number {
  return typeof statusCode === 'number' &&
    Number.isInteger(statusCode) &&
    statusCode >= 200 &&
    statusCode <= 599
    ? statusCode
    : 502;
}

export type PageFetchError =
  | 'invalid_url'
  | 'forbidden_host'
  | 'too_many_redirects'
  | 'timeout'
  | 'aborted'
  | 'too_large'
  | 'not_html'
  | 'http_error'
  | 'network_error';

export interface PageFetchResult {
  ok: boolean;
  /** The final URL after redirects (the originally requested URL when it failed early). */
  url: string;
  status: number;
  retrievedAt: string;
  title?: string;
  /** Extracted main-content plain text. Untrusted; escape before prompting. */
  text?: string;
  /** Rough byte count of the decoded body that was processed. */
  bytes?: number;
  contentType?: string;
  /** Redirect chain, excluding the initial URL. */
  redirects?: string[];
  error?: PageFetchError;
}

export interface FetchFullPageOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Inject a DNS resolver (tests). Defaults to `node:dns/promises#lookup(all)`. */
  lookup?: (hostname: string) => Promise<string[]>;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  maxTextChars?: number;
  now?: () => number;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'metadata.google',
  'instance-data',
  'instance-data.ec2.internal',
  '169.254.169.254',
]);

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Parse a dotted-decimal IPv4 address into 4 bytes, or null when malformed. */
export function parseIPv4(host: string): [number, number, number, number] | null {
  const match = IPV4_RE.exec(host.trim());
  if (!match) return null;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return parts as [number, number, number, number];
}

/** True when a dotted-decimal IPv4 address is private, loopback, link-local, reserved, or metadata. */
export function isPrivateIPv4(host: string): boolean {
  const bytes = parseIPv4(host);
  if (!bytes) return false;
  const [a, b] = bytes;
  if (a === 0 || a === 10 || a === 127) return true; // "this network", RFC1918, loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT (incl. 100.100.100.200 metadata)
  if (a === 169 && b === 254) return true; // link-local (cloud metadata endpoints)
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 0 && bytes[2] === 2) return true; // TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && bytes[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && bytes[2] === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

/** Expand an IPv6 address (with optional embedded IPv4) into 8 16-bit groups, or null. */
export function parseIPv6(host: string): number[] | null {
  let input = host.trim().toLowerCase();
  if (input.startsWith('[') && input.endsWith(']')) input = input.slice(1, -1);
  input = input.split('%')[0] ?? ''; // strip zone id
  if (!input || !/^[0-9a-f:.]+$/.test(input)) return null;
  // Embedded IPv4 tail, e.g. ::ffff:127.0.0.1
  const v4Match = /:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(input);
  let v4Groups: number[] = [];
  if (v4Match) {
    const bytes = parseIPv4(v4Match[1]!);
    if (!bytes) return null;
    v4Groups = [(bytes[0] << 8) | bytes[1], (bytes[2] << 8) | bytes[3]];
    input = input.slice(0, input.length - v4Match[1]!.length);
    if (input.endsWith(':') && !input.endsWith('::')) input = input.slice(0, -1);
  }
  const halves = input.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(':').filter(Boolean) : []) : [];
  const headGroups = head.map((part) => {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return Number.NaN;
    return parseInt(part, 16);
  });
  const tailGroups = tail.map((part) => {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return Number.NaN;
    return parseInt(part, 16);
  });
  if ([...headGroups, ...tailGroups].some((group) => Number.isNaN(group))) return null;
  const missing = 8 - headGroups.length - tailGroups.length - v4Groups.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...headGroups, ...Array.from({ length: missing }, () => 0), ...tailGroups, ...v4Groups];
  return groups.length === 8 ? groups : null;
}

/** True when an IPv6 address is loopback/link-local/unique-local/multicast or embeds a private/mapped IPv4. */
export function isPrivateIPv6(host: string): boolean {
  const groups = parseIPv6(host);
  if (!groups) return false;
  const [g0, g1, g2, , , , g6, g7] = groups as [number, number, number, number, number, number, number, number];
  // IPv4-mapped ::ffff:a.b.c.d — defer to the IPv4 rules.
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return isPrivateIPv4(`${(groups[6]! >> 8) & 255}.${groups[6]! & 255}.${(groups[7]! >> 8) & 255}.${groups[7]! & 255}`);
  }
  // NAT64 64:ff9b::/96 — unwrap embedded IPv4 and apply the IPv4 rules.
  if (g0 === 0x0064 && g1 === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) {
    return isPrivateIPv4(`${(groups[6]! >> 8) & 255}.${groups[6]! & 255}.${(groups[7]! >> 8) & 255}.${groups[7]! & 255}`);
  }
  // IPv4-compatible, local-use NAT64, 6to4 and Teredo can tunnel traffic to
  // private IPv4 destinations. Do not rely on the IPv6 prefix alone.
  if (groups.slice(0, 6).every((group) => group === 0)) return true;
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 1) return true;
  if (g0 === 0x2002 || (g0 === 0x2001 && g1 === 0)) return true;
  if ((g0! & 0xe000) !== 0x2000) return true; // only global unicast
  if (groups.every((group) => group === 0)) return true; // :: unspecified
  if (g6 === 0 && g7 === 1 && groups.slice(0, 6).every((group) => group === 0)) return true; // ::1
  if ((g0! & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((g0! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0! & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation range
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0) return true; // well-known NAT64 prefix (belt & braces)
  return false;
}

/** True when the host (IP literal) is not a public unicast address we may fetch. */
export function isBlockedIpLiteral(host: string): boolean {
  const unbracketed = host.replace(/^\[|\]$/g, '');
  if (parseIPv4(unbracketed)) return isPrivateIPv4(unbracketed);
  if (unbracketed.includes(':')) return isPrivateIPv6(unbracketed);
  return false;
}

/** Lowercased hostname without a trailing dot. */
function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.$/, '');
}

/**
 * True when the URL carries no port, or one of the allowed web ports. Any
 * other port is refused before DNS resolution, so the pinned fetch can never
 * be pointed at a non-web service on an otherwise public host.
 */
export function isAllowedFetchPort(url: URL): boolean {
  if (!url.port) return true;
  const port = Number(url.port);
  return (PAGE_FETCH_ALLOWED_PORTS as readonly number[]).includes(port);
}

type HostCheck = { ok: true; addresses: string[] } | { ok: false; error: PageFetchError };

async function defaultLookup(hostname: string): Promise<string[]> {
  const dns = await import('node:dns/promises');
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

/**
 * Validate a hostname against the SSRF policy. Literal IPs are checked locally;
 * DNS names are resolved and every returned address must be public.
 */
export async function assertPublicHostname(
  hostname: string,
  lookup: (hostname: string) => Promise<string[]> = defaultLookup,
): Promise<HostCheck> {
  const host = normalizeHostname(hostname);
  if (!host || host.length > 253) return { ok: false, error: 'forbidden_host' };
  if (BLOCKED_HOSTNAMES.has(host)) return { ok: false, error: 'forbidden_host' };
  if (host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
    return { ok: false, error: 'forbidden_host' };
  }
  const unbracketed = host.replace(/^\[|\]$/g, '');
  if (parseIPv4(unbracketed) || unbracketed.includes(':')) {
    return !isIP(unbracketed) || isBlockedIpLiteral(unbracketed)
      ? { ok: false, error: 'forbidden_host' }
      : { ok: true, addresses: [unbracketed] };
  }
  let addresses: string[];
  try {
    addresses = await lookup(host);
  } catch {
    // Fail closed: a host we cannot classify is a host we do not fetch.
    return { ok: false, error: 'forbidden_host' };
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    return { ok: false, error: 'forbidden_host' };
  }
  for (const address of addresses) {
    if (typeof address !== 'string' || !isIP(address) || isBlockedIpLiteral(address)) return { ok: false, error: 'forbidden_host' };
  }
  return { ok: true, addresses };
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  deg: '°',
  middot: '·',
  bull: '•',
  copy: '©',
  reg: '®',
  trade: '™',
};

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{0,31});/g, (match, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = parseInt(body.slice(2), 16);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (body.startsWith('#')) {
      const code = parseInt(body.slice(1), 10);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

const CHROME_BLOCK_RE =
  /<(script|style|noscript|template|svg|iframe|object|embed|canvas|form|head|nav|footer|aside|select)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const COMMENT_RE = /<!--[\s\S]*?-->/g;
const TITLE_RE = /<title[^>]*>([\s\S]*?)<\/title>/i;
const BLOCK_CLOSE_RE =
  /<\/(p|div|li|ul|ol|h[1-6]|tr|table|section|article|main|header|figure|blockquote|pre|dl|dd|dt)\s*>/gi;
const BR_RE = /<br\s*\/?>/gi;
const TAG_RE = /<[^>]+>/g;

function extractTitle(html: string): string | undefined {
  const match = TITLE_RE.exec(html);
  if (!match) return undefined;
  const title = collapseWhitespace(decodeHtmlEntities(match[1]!.replace(TAG_RE, ' '))).trim();
  return title.length > 0 ? title.slice(0, 300) : undefined;
}

/** Pick the most content-dense segment: main > article > [role=main] > class/id ~ content > body > html. */
function selectMainSegment(html: string): string {
  const patterns: RegExp[] = [
    /<main\b[^>]*>([\s\S]*?)<\/main\s*>/i,
    /<article\b[^>]*>([\s\S]*?)<\/article\s*>/i,
    /<[a-z][^>]*\brole\s*=\s*["']main["'][^>]*>([\s\S]*?)<\/[a-z]+\s*>/i,
    /<(div|section)\b[^>]*(?:id|class)\s*=\s*["'][^"']*(?:main|content|article|post-body|entry-content|markdown-body)[^"']*["'][^>]*>([\s\S]*?)<\/\1\s*>/i,
    /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (match) {
      const segment = match[match.length - 1];
      if (segment && segment.length > 200) return segment;
    }
  }
  return html;
}

function collapseWhitespace(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter((line, index, lines) => !(line.length === 0 && lines[index - 1]?.length === 0))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Reduce an HTML document to rough plain text, preferring the main content region. */
export function htmlToText(html: string, maxChars: number = PAGE_FETCH_MAX_TEXT_CHARS): string {
  const withoutComments = html.replace(COMMENT_RE, ' ');
  const title = extractTitle(withoutComments);
  void title;
  const withoutChrome = withoutComments.replace(CHROME_BLOCK_RE, ' ');
  const segment = selectMainSegment(withoutChrome);
  const withBreaks = segment.replace(BR_RE, '\n').replace(BLOCK_CLOSE_RE, '\n');
  const decoded = decodeHtmlEntities(withBreaks.replace(TAG_RE, ' '));
  const text = collapseWhitespace(decoded);
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function acceptsContentType(contentType: string | null): boolean {
  if (!contentType) return true; // some servers omit it; sniff via content instead
  const type = contentType.toLowerCase();
  return (
    type.includes('text/html') ||
    type.includes('application/xhtml+xml') ||
    type.includes('text/plain') ||
    type.includes('application/rss+xml') ||
    type.includes('application/atom+xml')
  );
}

async function readBodyWithCap(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; bytes: number; tooLarge: boolean }> {
  if (!response.body) {
    const raw = await response.text().catch(() => '');
    const bytes = new TextEncoder().encode(raw).byteLength;
    return bytes > maxBytes
      ? { text: '', bytes, tooLarge: true }
      : { text: raw, bytes, tooLarge: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { text: '', bytes: received, tooLarge: true };
      }
      chunks.push(value);
    }
  }
  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder('utf-8', { fatal: false }).decode(merged), bytes: received, tooLarge: false };
}

interface ValidatedTarget {
  url: string;
  address: string;
}

async function validateTarget(
  rawUrl: string,
  lookup: (hostname: string) => Promise<string[]>,
): Promise<{ ok: true; target: ValidatedTarget } | { ok: false; error: PageFetchError }> {
  const normalized = normalizeSourceUrl(rawUrl);
  if (!normalized) return { ok: false, error: 'invalid_url' };
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return { ok: false, error: 'invalid_url' };
  }
  if (!isAllowedFetchPort(parsed)) return { ok: false, error: 'forbidden_host' };
  const host = normalizeHostname(parsed.hostname);
  const check = await assertPublicHostname(host, lookup);
  if (!check.ok) return { ok: false, error: check.error };
  return { ok: true, target: { url: normalized, address: check.addresses[0]! } };
}

/** Connect to the vetted address, while retaining the original Host header and
 * TLS server name. A second DNS lookup here would permit DNS rebinding. */
async function fetchPinned(target: ValidatedTarget, signal: AbortSignal): Promise<Response> {
  const url = new URL(target.url);
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'GET',
      family: isIP(target.address),
      headers: {
        Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1',
        'User-Agent': 'KavoraResearchBot/1.0 (+https://kavora.local; full-page reader)',
        'Accept-Language': 'en',
      },
      signal,
      lookup: (_hostname, _options, callback) => {
        callback(null, target.address, isIP(target.address));
      },
    }, (res) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        if (Array.isArray(value)) value.forEach((part) => headers.append(name, part));
        else if (value !== undefined) headers.set(name, value);
      }
      // Fetch Response disallows bodies on these statuses.
      const status = normalizeFetchResponseStatus(res.statusCode);
      if (status === 204 || status === 205 || status === 304) {
        res.resume();
        resolve(new Response(null, { status, headers }));
      } else {
        resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers }));
      }
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * Fetch a public page and extract its main-content text. Never throws.
 * Every redirect hop is re-validated; the total redirect chain is capped.
 */
export async function fetchFullPage(
  rawUrl: string,
  options: FetchFullPageOptions = {},
): Promise<PageFetchResult> {
  // The research engine passes global fetch explicitly in production. Only a
  // genuinely injected transport (tests) may bypass the pinned transport.
  const fetchImpl = options.fetchImpl === globalThis.fetch ? undefined : options.fetchImpl;
  const now = options.now ?? Date.now;
  const maxRedirects = options.maxRedirects ?? PAGE_FETCH_MAX_REDIRECTS;
  const maxBytes = options.maxBytes ?? PAGE_FETCH_MAX_BYTES;
  const maxTextChars = options.maxTextChars ?? PAGE_FETCH_MAX_TEXT_CHARS;
  const lookup = options.lookup ?? defaultLookup;
  const retrievedAt = new Date(now()).toISOString();

  const timeout = AbortSignal.timeout(options.timeoutMs ?? PAGE_FETCH_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  /**
   * DNS-rebinding guard: a redirect hop re-validates its target, and a hostile
   * host can return a public address for the check and an internal one for the
   * connection. Each hostname is therefore resolved exactly once per fetch and
   * every hop for that host reuses the vetted answer, so the address that was
   * checked is the address that gets used.
   */
  const resolutionByHost = new Map<string, Promise<string[]>>();
  const memoizedLookup = (hostname: string): Promise<string[]> => {
    const cached = resolutionByHost.get(hostname);
    if (cached) return cached;
    const resolution = lookup(hostname);
    resolutionByHost.set(hostname, resolution);
    // Never cache a rejected resolution: a transient DNS failure must stay a
    // hard failure for this fetch, not a poisoned entry.
    resolution.catch(() => resolutionByHost.delete(hostname));
    return resolution;
  };
  const validate = async (url: string) => {
    if (signal.aborted) return { ok: false as const, error: options.signal?.aborted ? 'aborted' as const : 'timeout' as const };
    return Promise.race([
      validateTarget(url, memoizedLookup),
      new Promise<{ ok: false; error: PageFetchError }>((resolve) => {
        signal.addEventListener('abort', () => resolve({ ok: false, error: options.signal?.aborted ? 'aborted' : 'timeout' }), { once: true });
      }),
    ]);
  };
  const first = await validate(rawUrl);
  if (!first.ok) {
    return { ok: false, url: rawUrl, status: 0, retrievedAt, error: first.error };
  }

  const redirectChain: string[] = [];
  let target = first.target;
  let currentUrl = target.url;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    let response: Response;
    try {
      response = fetchImpl ? await fetchImpl(currentUrl, {
        method: 'GET',
        headers: {
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1',
          'User-Agent': 'KavoraResearchBot/1.0 (+https://kavora.local; full-page reader)',
          'Accept-Language': 'en',
        },
        redirect: 'manual',
        cache: 'no-store',
        signal,
      }) : await fetchPinned(target, signal);
    } catch (error) {
      const timedOut =
        timeout.aborted ||
        (error instanceof Error && error.name === 'TimeoutError');
      const aborted = options.signal?.aborted === true;
      return {
        ok: false,
        url: currentUrl,
        status: 0,
        retrievedAt,
        redirects: redirectChain.length > 0 ? redirectChain : undefined,
        error: aborted ? 'aborted' : timedOut ? 'timeout' : 'network_error',
      };
    }

    const status = response.status;
    const location = response.headers.get('location');
    if (status >= 300 && status < 400 && location) {
      redirectChain.push(currentUrl);
      if (redirectChain.length > maxRedirects) {
        await response.body?.cancel().catch(() => undefined);
        return {
          ok: false,
          url: currentUrl,
          status,
          retrievedAt,
          redirects: redirectChain,
          error: 'too_many_redirects',
        };
      }
      let resolved: string;
      try {
        resolved = new URL(location, currentUrl).toString();
      } catch {
        await response.body?.cancel().catch(() => undefined);
        return { ok: false, url: currentUrl, status, retrievedAt, redirects: redirectChain, error: 'invalid_url' };
      }
      await response.body?.cancel().catch(() => undefined);
      const next = await validate(resolved);
      if (!next.ok) {
        return { ok: false, url: resolved, status, retrievedAt, redirects: redirectChain, error: next.error };
      }
      target = next.target;
      currentUrl = target.url;
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        url: currentUrl,
        status,
        retrievedAt,
        redirects: redirectChain.length > 0 ? redirectChain : undefined,
        error: 'http_error',
      };
    }

    const contentType = response.headers.get('content-type');
    if (!acceptsContentType(contentType)) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        url: currentUrl,
        status,
        retrievedAt,
        ...(contentType ? { contentType } : {}),
        redirects: redirectChain.length > 0 ? redirectChain : undefined,
        error: 'not_html',
      };
    }

    let body: { text: string; bytes: number; tooLarge: boolean };
    try {
      body = await readBodyWithCap(response, maxBytes);
    } catch {
      return {
        ok: false,
        url: currentUrl,
        status,
        retrievedAt,
        redirects: redirectChain.length > 0 ? redirectChain : undefined,
        error: timeout.aborted ? 'timeout' : 'network_error',
      };
    }
    if (body.tooLarge) {
      return {
        ok: false,
        url: currentUrl,
        status,
        retrievedAt,
        bytes: body.bytes,
        ...(contentType ? { contentType } : {}),
        redirects: redirectChain.length > 0 ? redirectChain : undefined,
        error: 'too_large',
      };
    }

    const isPlainText = contentType?.toLowerCase().includes('text/plain') === true;
    const text = isPlainText ? body.text.slice(0, maxTextChars) : htmlToText(body.text, maxTextChars);
    const title = isPlainText ? domainFromUrl(currentUrl) : extractTitle(body.text);
    return {
      ok: true,
      url: currentUrl,
      status,
      retrievedAt,
      ...(title ? { title } : {}),
      text,
      bytes: body.bytes,
      ...(contentType ? { contentType } : {}),
      redirects: redirectChain.length > 0 ? redirectChain : undefined,
    };
  }

  return {
    ok: false,
    url: currentUrl,
    status: 0,
    retrievedAt,
    redirects: redirectChain,
    error: 'too_many_redirects',
  };
}
