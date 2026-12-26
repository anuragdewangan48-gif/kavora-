// @vitest-environment node
/**
 * Nonce-based Content Security Policy (src/proxy.ts).
 *
 * The policy must be *enforced* (not report-only) and must actually keep the
 * app working: every script Next.js emits has to carry the request nonce,
 * because `script-src` no longer allows `'unsafe-inline'`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config, proxy } from '@/proxy';

const root = process.cwd();

function run(path = '/', headers: Record<string, string> = {}) {
  const request = new NextRequest(`https://kavora.example.com${path}`, { headers });
  return proxy(request);
}

function cspOf(headers: Headers): string {
  return headers.get('content-security-policy') ?? '';
}

function directive(csp: string, name: string): string {
  const found = csp
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name} `));
  return found ?? '';
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('policy shape', () => {
  it('emits every required directive', () => {
    const csp = cspOf(run().headers);
    for (const name of [
      'default-src',
      'script-src',
      'style-src',
      'img-src',
      'font-src',
      'connect-src',
      'object-src',
      'base-uri',
      'form-action',
      'frame-ancestors',
    ]) {
      expect(directive(csp, name), name).not.toBe('');
    }
    expect(directive(csp, 'object-src')).toBe("object-src 'none'");
    expect(directive(csp, 'frame-ancestors')).toBe("frame-ancestors 'none'");
    expect(directive(csp, 'base-uri')).toBe("base-uri 'self'");
  });

  it('allows only same-origin and about: frames for sandboxed previews', () => {
    expect(directive(cspOf(run().headers), 'frame-src')).toBe("frame-src 'self' about:");
  });

  it('never allows unsafe-inline script or unsafe-eval in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const scriptSrc = directive(cspOf(run().headers), 'script-src');
    expect(scriptSrc).toContain("'strict-dynamic'");
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc).not.toContain("'unsafe-eval'");
  });

  it('adds unsafe-eval only in development, where React needs it', () => {
    vi.stubEnv('NODE_ENV', 'development');
    const csp = cspOf(run().headers);
    expect(directive(csp, 'script-src')).toContain("'unsafe-eval'");
    expect(csp).not.toContain('upgrade-insecure-requests');
  });

  it('keeps the streaming/API and voice destinations reachable', () => {
    const connectSrc = directive(cspOf(run().headers), 'connect-src');
    expect(connectSrc).toContain("'self'");
    expect(connectSrc).toContain('wss://generativelanguage.googleapis.com');
    expect(connectSrc).toContain('https://*.supabase.co');
  });

  it('keeps first-party fonts and the verified image hosts', () => {
    const csp = cspOf(run().headers);
    expect(directive(csp, 'font-src')).toContain("'self'");
    expect(directive(csp, 'img-src')).toContain('https://upload.wikimedia.org');
  });
});

describe('nonce propagation', () => {
  it('sets the same nonce on the request and the response policy', () => {
    const response = run();
    const csp = cspOf(response.headers);
    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    // Next.js reads the nonce from the policy on the *request* headers.
    expect(response.headers.get('x-middleware-request-x-nonce')).toBe(nonce);
    expect(directive(csp, 'script-src')).toContain(`'nonce-${nonce}'`);
  });

  it('issues a different nonce per request', () => {
    const a = /'nonce-([^']+)'/.exec(cspOf(run().headers))?.[1];
    const b = /'nonce-([^']+)'/.exec(cspOf(run().headers))?.[1];
    expect(a).not.toBe(b);
  });

  it('marks the document uncacheable so a shared cache cannot replay a nonce', () => {
    expect(run().headers.get('cache-control')).toBe('no-store');
  });
});

describe('matcher', () => {
  it('excludes API routes, immutable assets and generated metadata files', () => {
    const matcher = config.matcher[0];
    const source = typeof matcher === 'string' ? matcher : matcher.source;
    for (const excluded of [
      'api',
      '_next/static',
      '_next/image',
      'favicon.ico',
      'robots.txt',
      'sitemap.xml',
      'manifest.webmanifest',
    ]) {
      expect(source).toContain(excluded);
    }
  });

  it('skips prefetches', () => {
    const matcher = config.matcher[0];
    const missing = typeof matcher === 'string' ? [] : (matcher.missing ?? []);
    expect(missing.length).toBeGreaterThan(0);
  });
});

describe('framework compatibility', () => {
  it('passes the nonce to the blocking theme script', () => {
    // Without this, next-themes' inline script is blocked by script-src and the
    // page flashes the wrong theme on first paint.
    const layout = readFileSync(join(root, 'src/app/layout.tsx'), 'utf8');
    const provider = readFileSync(join(root, 'src/components/layout/theme-provider.tsx'), 'utf8');
    expect(layout).toMatch(/x-nonce/);
    expect(layout).toContain('<ThemeProvider');
    expect(provider).toMatch(/nonce/);
  });

  it('renders documents dynamically, which a nonce requires', () => {
    const layout = readFileSync(join(root, 'src/app/layout.tsx'), 'utf8');
    expect(layout).toMatch(/export const dynamic = 'force-dynamic'/);
  });

  it('does not ship a second, competing proxy/middleware file', () => {
    expect(() => readFileSync(join(root, 'src/middleware.ts'), 'utf8')).toThrow();
  });
});
