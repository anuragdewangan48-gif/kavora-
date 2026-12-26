#!/usr/bin/env node
/**
 * Kavora production security verifier (Audit Findings #7 & #8).
 *
 * Zero-dependency Node.js ES module. Run with:
 *
 *   node scripts/verify-production-security.mjs
 *
 * Section 1 — static source invariants (always runs):
 *   - supabase/migrations/ enables ROW LEVEL SECURITY and revokes ALL table grants
 *     from anon for kavora_rag_documents plus the thread/artifact tables.
 *   - .env.example never exposes SUPABASE_SERVICE_ROLE_KEY or KAVORA_OWNER_SECRET
 *     under a NEXT_PUBLIC_ prefix (browser-bundle leak).
 *
 * Section 2 — optional live Supabase probe (Finding #7):
 *   - Only with explicit --live and NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY
 *     are present in the environment, performs safe read-only REST probes against
 *     kavora_rag_documents: the service role must be able to read, and an
 *     anon/unauthenticated request WITHOUT the service role key must not.
 *   - Without --live, runs static checks only, even if credentials are present.
 *     Explicit live probes fail if configuration is missing or insecure.
 *
 * Exit codes: 0 = all executed checks passed (skips allowed), 1 = at least one failure.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveSecureSupabaseUrl } from '../src/server/supabase/url-policy.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS_DIR = path.join(ROOT, 'supabase', 'migrations');
const ENV_EXAMPLE = path.join(ROOT, '.env.example');

/** Tables that must be protected by RLS + REVOKE ALL ... FROM anon. */
const REQUIRED_TABLES = [
  'kavora_rag_documents',
  'kavora_threads',
  'kavora_messages',
  'kavora_artifacts',
];

/** Server-only secret names that must never appear with a NEXT_PUBLIC_ prefix. */
const SERVER_ONLY_SECRET_MARKERS = ['SUPABASE_SERVICE_ROLE_KEY', 'KAVORA_OWNER_SECRET'];

const LIVE_TIMEOUT_MS = 10_000;

let passCount = 0;
let failCount = 0;

function pass(message) {
  passCount += 1;
  console.log(`[PASS] ${message}`);
}

function fail(message) {
  failCount += 1;
  console.error(`[FAIL] ${message}`);
}

function skip(message) {
  console.log(`[SKIP] ${message}`);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// Section 1: static source security invariants
// ---------------------------------------------------------------------------
console.log('Kavora production security verification');
console.log('=======================================');
console.log('');
console.log('Section 1 — static source security invariants');
console.log('---------------------------------------------');

if (!existsSync(MIGRATIONS_DIR)) {
  fail(`supabase/migrations directory not found at ${MIGRATIONS_DIR}`);
} else {
  const sqlFiles = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  if (sqlFiles.length === 0) {
    fail('supabase/migrations contains no .sql files');
  }
  const migrationSql = sqlFiles
    .map((name) => readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8'))
    .join('\n');

  for (const table of REQUIRED_TABLES) {
    const pattern = escapeRegExp(table);
    const rlsPattern = new RegExp(
      `alter\\s+table\\s+(?:if\\s+(?:not\\s+)?exists\\s+)?(?:only\\s+)?(?:public\\.)?${pattern}\\s+enable\\s+row\\s+level\\s+security\\b`,
      'i',
    );
    if (rlsPattern.test(migrationSql)) {
      pass(`ENABLE ROW LEVEL SECURITY found for ${table}`);
    } else {
      fail(`Missing "ENABLE ROW LEVEL SECURITY" for ${table} in supabase/migrations`);
    }

    const revokePattern = new RegExp(
      `revoke\\s+all\\s+on\\s+table\\s+(?:if\\s+(?:not\\s+)?exists\\s+)?(?:only\\s+)?(?:public\\.)?${pattern}\\s+from\\s+[^;]*\\banon\\b`,
      'i',
    );
    if (revokePattern.test(migrationSql)) {
      pass(`REVOKE ALL ... FROM anon found for ${table}`);
    } else {
      fail(`Missing "REVOKE ALL ... FROM anon" for ${table} in supabase/migrations`);
    }
  }
}

if (!existsSync(ENV_EXAMPLE)) {
  fail('.env.example not found — it must exist and stay free of browser-exposed secrets');
} else {
  const envExample = readFileSync(ENV_EXAMPLE, 'utf8');
  const leaked = [];
  for (const line of envExample.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (!match) continue;
    const name = match[1];
    if (!name.startsWith('NEXT_PUBLIC_')) continue;
    if (SERVER_ONLY_SECRET_MARKERS.some((marker) => name.includes(marker))) {
      leaked.push(name);
    }
  }
  if (leaked.length > 0) {
    fail(
      `.env.example exposes server-only secrets with a NEXT_PUBLIC_ prefix: ${leaked.join(', ')}`,
    );
  } else {
    pass(
      '.env.example does not expose SUPABASE_SERVICE_ROLE_KEY or KAVORA_OWNER_SECRET with a NEXT_PUBLIC_ prefix',
    );
  }
}

// ---------------------------------------------------------------------------
// Section 1b: Content Security Policy invariants (src/proxy.ts)
// ---------------------------------------------------------------------------
// The CSP needs a per-request nonce, so it lives in the proxy rather than in
// next.config.ts. These invariants stop the policy from silently regressing to
// something that looks enforced but is not.
const PROXY_FILE = path.join(ROOT, 'src', 'proxy.ts');
const LEGACY_MIDDLEWARE_FILE = path.join(ROOT, 'src', 'middleware.ts');

if (!existsSync(PROXY_FILE)) {
  fail('src/proxy.ts not found — the nonce-based Content-Security-Policy is missing');
} else {
  if (existsSync(LEGACY_MIDDLEWARE_FILE)) {
    fail(
      'src/middleware.ts exists alongside src/proxy.ts — Next.js 16 only runs one; remove the dead file',
    );
  }
  const proxySource = readFileSync(PROXY_FILE, 'utf8');
  const requiredDirectives = [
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
    'frame-src',
  ];
  const missing = requiredDirectives.filter(
    (directive) => !new RegExp(`["'\`\\\\s]${escapeRegExp(directive)}\\s`).test(proxySource),
  );
  if (missing.length > 0) {
    fail(`Content-Security-Policy is missing directives: ${missing.join(', ')}`);
  } else {
    pass('Content-Security-Policy defines all required directives');
  }

  if (/Content-Security-Policy-Report-Only/i.test(proxySource)) {
    fail(
      'src/proxy.ts only declares a report-only CSP — report-only blocks nothing and must not be presented as protection',
    );
  } else {
    pass('Content-Security-Policy is enforced (not report-only)');
  }

  // Inspect only the line(s) declaring script-src: style-src legitimately uses
  // 'unsafe-inline', and a naive same-line scan would confuse the two.
  const scriptSrcLines = proxySource.split(/\r?\n/).filter((line) => line.includes('script-src'));
  const scriptSrcUnsafeInline = scriptSrcLines.some((line) => line.includes("'unsafe-inline'"));
  if (scriptSrcUnsafeInline) {
    fail("script-src allows 'unsafe-inline' — inline script would not be constrained");
  } else {
    pass("script-src does not allow 'unsafe-inline'");
  }

  if (/'unsafe-eval'/.test(proxySource) && !/isDev\s*\?/.test(proxySource)) {
    fail("'unsafe-eval' appears in script-src outside the development-only branch");
  } else {
    pass("'unsafe-eval' is confined to the development branch");
  }

  // These directives protect different boundaries. frame-ancestors prevents
  // Kavora itself from being embedded; frame-src controls Kavora's nested
  // previews. Studio needs about:srcdoc, so allow only the explicit closed
  // same-origin/about allowlist instead of requiring frame-src 'none'.
  const frameAncestorsNone = /"frame-ancestors 'none'"/.test(proxySource);
  const frameSrcRestricted =
    /"frame-src 'none'"/.test(proxySource) || /"frame-src 'self' about:"/.test(proxySource);
  if (frameAncestorsNone && frameSrcRestricted) {
    pass('frame-ancestors blocks embedding and frame-src restricts nested previews');
  } else {
    fail("frame-ancestors 'none' and a restrictive frame-src policy are required");
  }
}

// ---------------------------------------------------------------------------
// Section 2: optional live Supabase security probe (Finding #7)
// ---------------------------------------------------------------------------
console.log('');
console.log('Section 2 — live Supabase security probe (Finding #7)');
console.log('-----------------------------------------------------');

const supabaseUrl = resolveSecureSupabaseUrl(process.env);
const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

async function probeRows(label, url, headers) {
  try {
    const response = await fetch(`${url}?select=id&limit=1`, {
      headers,
      signal: AbortSignal.timeout(LIVE_TIMEOUT_MS),
      redirect: 'error',
      cache: 'no-store',
    });
    let rows = null;
    try {
      const body = await response.json();
      if (Array.isArray(body)) rows = body;
    } catch {
      // Non-JSON error bodies are handled by the caller via `rows === null`.
    }
    return { response, rows };
  } catch {
    fail(`${label}: request failed (network or timeout)`);
    return null;
  }
}

if (!process.argv.includes('--live')) {
  skip('Live Supabase check not requested; use --live only with operator authorization');
} else if (!supabaseUrl || !serviceRoleKey) {
  fail('Live probe requires a secure Supabase URL and service-role configuration');
} else {
  const restUrl = `${supabaseUrl.replace(/\/+$/, '')}/rest/v1/kavora_rag_documents`;

  const serviceProbe = await probeRows('Service-role read of kavora_rag_documents', restUrl, {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
  });
  if (serviceProbe) {
    if (serviceProbe.response.ok && serviceProbe.rows !== null) {
      pass(`Service role can read kavora_rag_documents (HTTP ${serviceProbe.response.status})`);
    } else if (serviceProbe.response.ok) {
      fail(
        `Service-role read of kavora_rag_documents returned HTTP ${serviceProbe.response.status} but not a JSON row array`,
      );
    } else {
      fail(
        `Service-role read of kavora_rag_documents denied (HTTP ${serviceProbe.response.status})`,
      );
    }
  }

  const anonKey = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
  const anonHeaders = anonKey ? { apikey: anonKey, Authorization: `Bearer ${anonKey}` } : {};
  const anonProbe = await probeRows(
    'Anon/unauthenticated read of kavora_rag_documents',
    restUrl,
    anonHeaders,
  );
  if (anonProbe) {
    if (anonProbe.response.status === 401 || anonProbe.response.status === 403) {
      pass(`Anon/unauthenticated read denied (HTTP ${anonProbe.response.status})`);
    } else {
      fail(
        `Expected browser-role permission denial, received HTTP ${anonProbe.response.status}; an empty table is not proof of revoked grants`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log('');
if (failCount > 0) {
  console.error(`[FAIL] ${failCount} security check(s) failed (${passCount} passed).`);
  process.exit(1);
}
console.log(`[PASS] All executed production security checks passed (${passCount} passed).`);
process.exit(0);
