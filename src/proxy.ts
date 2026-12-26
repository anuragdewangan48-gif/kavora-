import { NextResponse, type NextRequest } from 'next/server';

/**
 * Kavora request proxy (Next.js 16 `proxy.ts` convention, the replacement for
 * `middleware.ts`).
 *
 * Responsibility: attach a nonce-based Content Security Policy.
 *
 * Why a nonce instead of `'unsafe-inline'`: Kavora renders model output with
 * `react-markdown`, which never injects raw HTML, but the app still streams
 * untrusted web content into the UI. Blocking inline script outright removes
 * the most common XSS payload shape. `'strict-dynamic'` keeps Next.js's own
 * bootstrap and lazily loaded chunks working without listing every chunk URL,
 * and the nonce is propagated by Next.js to the framework scripts, the
 * hydration payload, and the `next-themes` blocking script automatically.
 *
 * Trade-off, restated here because it is a real cost: nonces require dynamic
 * rendering, so the pages this proxy matches are no longer served from the
 * static shell / CDN cache. Only page documents are matched — API routes,
 * `_next/static`, `_next/image` and prefetch requests are excluded, so asset
 * caching and every streaming API (chat SSE, deep research) are untouched.
 */

/** Directives shared by development and production. */
const BASE_DIRECTIVES = [
  "default-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  // Kept identical to next.config.ts X-Frame-Options: DENY for Kavora pages.
  // Studio's opaque-origin srcdoc previews need about: srcdoc loading; their
  // documents retain a strict sandbox and their own restrictive CSP. No
  // remote frame origin is added here.
  "frame-src 'self' about:",
  // First-party, self-hosted fonts only (@fontsource-variable/*).
  "font-src 'self' data:",
  // Blob URLs back the voice recorder and local previews; data: covers tiny
  // inline SVG/canvas output. The external origins are the only hosts the
  // server ever puts into answer Markdown: `answer-enhancer` renders verified
  // reference photos exclusively from Wikimedia/Wikipedia, and
  // `next.config.ts` `images.remotePatterns` allow-lists the same hosts for
  // the image optimizer. Any other image origin stays blocked.
  "img-src 'self' blob: data: https://upload.wikimedia.org https://*.wikimedia.org https://*.wikipedia.org https://images.unsplash.com",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
];

/**
 * Browser-side network destinations.
 *
 * - `'self'` covers every Kavora API route (chat SSE, research SSE, tools…).
 * - `https://*.supabase.co` + `wss://*.supabase.co`: optional auth/session
 *   refresh in `use-settings.ts` (only used when the operator configures a
 *   public Supabase URL; harmless otherwise).
 * - `wss://generativelanguage.googleapis.com`: the Gemini Live voice socket
 *   opened directly from the browser with a single-use ephemeral token.
 *
 * Deliberately absent: provider REST bases (OpenAI, Anthropic, Gemini,
 * OpenRouter, Groq). Those are only ever called from the server, and leaving
 * them out guarantees a leaked key cannot be exercised from the page.
 */
const CONNECT_SRC = [
  "connect-src 'self' https://*.supabase.co wss://*.supabase.co wss://generativelanguage.googleapis.com",
];

/**
 * WebContainer allowances, granted to the Studio document ONLY.
 *
 * `@webcontainer/api` boot() loads the StackBlitz core runtime from unpkg
 * and talks to `*.webcontainer.io` services; the live dev-server preview is
 * framed from the same hosts. None of this exists for chat/auth/settings:
 * those documents keep the strict policy. The `/studio` page is also the
 * only document served cross-origin isolated (COEP credentialless in
 * next.config.ts), which SharedArrayBuffer requires.
 */
function isStudioPath(pathname: string): boolean {
  return pathname === '/studio' || pathname.startsWith('/studio/');
}

function buildCsp(nonce: string, isDev: boolean, pathname?: string): string {
  // React needs eval() in development to rebuild server-side stacks in the
  // browser. Neither React nor Next.js use eval() in a production build.
  // `'wasm-unsafe-eval'` allows WebAssembly module compilation (Silero VAD
  // ONNX runtime) without permitting arbitrary JS `eval()` / `new Function()`.
  const scriptExtra = isDev ? " 'wasm-unsafe-eval' 'unsafe-eval'" : " 'wasm-unsafe-eval'";
  const studio = pathname !== undefined && isStudioPath(pathname);
  // Inline style attributes are never emitted by the app itself, but the theme
  // script and third-party shims have historically needed them; keeping
  // style-src permissive with unsafe-inline while scripts stay nonce-gated is
  // the documented Next.js compromise (style injection alone cannot execute JS).
  const base = BASE_DIRECTIVES.filter(
    (d) => !(studio && (d.startsWith('frame-src') || d.startsWith('worker-src'))),
  );
  const directives = [
    ...base,
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${scriptExtra}${studio ? ' https://unpkg.com' : ''}`,
    "style-src 'self' 'unsafe-inline'",
    studio
      ? "connect-src 'self' https://*.supabase.co wss://*.supabase.co wss://generativelanguage.googleapis.com https://unpkg.com https://*.webcontainer.io wss://*.webcontainer.io"
      : CONNECT_SRC[0]!,
    ...(studio
      ? ["frame-src 'self' about: https://*.webcontainer.io", "worker-src 'self' blob:"]
      : []),
  ];
  if (!isDev) directives.push('upgrade-insecure-requests');
  return directives.join('; ');
}

export function proxy(request: NextRequest): NextResponse {
  const isDev = process.env.NODE_ENV === 'development';
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const csp = buildCsp(nonce, isDev, request.nextUrl.pathname);

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  // Next.js parses the 'nonce-…' value out of this request header and applies
  // it to every script it renders, so it must be set on the request too.
  requestHeaders.set('Content-Security-Policy', csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', csp);
  // A per-request nonce makes the page document uncacheable by shared caches.
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

export const config = {
  matcher: [
    /*
     * Page documents only. API routes stream SSE and set their own headers,
     * `_next/static` and `_next/image` are immutable assets, and prefetches do
     * not need a policy. Everything excluded here is served without a document
     * CSP, which is exactly what Next.js documents.
     */
    {
      /*
       * Served without a document CSP: API routes (they stream SSE and set
       * their own headers), immutable assets, and the generated metadata files
       * (robots.txt, sitemap.xml, manifest.webmanifest).
       */
      source:
        '/((?!api|_next/static|_next/image|vad/|favicon.ico|icon.svg|apple-icon.png|robots.txt|sitemap.xml|manifest.webmanifest).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
