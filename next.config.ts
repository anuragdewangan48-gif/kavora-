import type { NextConfig } from 'next';

/**
 * Static security headers.
 *
 * The Content-Security-Policy is *not* here: it needs a per-request nonce and
 * therefore lives in `src/proxy.ts`. Everything below is static and would
 * otherwise have to be duplicated there.
 */
const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Keep the preview representative of the product; build/runtime errors still surface.
  devIndicators: false,
  // The sandbox serves this dev server through a proxied preview host
  // (`<port>-<sandbox>.e2b.app`). Next blocks cross-origin dev resources such as
  // HMR by default, which breaks the live preview, so allow that host pattern.
  allowedDevOrigins: ['*.e2b.app'],
  // React Compiler auto-memoizes every component, so streaming re-renders and
  // settings/memory surfaces skip unchanged subtrees without hand-written
  // memo() everywhere. The Rust port runs natively inside Turbopack (the
  // default bundler in Next 16) — no Babel pass, no extra dependency.
  reactCompiler: true,
  experimental: {
    turbopackRustReactCompiler: true,
    // Barrel packages: load only the components actually imported, in dev too.
    optimizePackageImports: ['radix-ui', '@base-ui/react'],
  },
  images: {
    remotePatterns: [
      { protocol: 'https', hostname: 'upload.wikimedia.org' },
      { protocol: 'https', hostname: 'commons.wikimedia.org' },
      { protocol: 'https', hostname: '*.wikipedia.org' },
      { protocol: 'https', hostname: 'images.unsplash.com' },
    ],
  },
  async rewrites() {
    // Keep the historical chat URL working without overriding a dedicated page.
    return { fallback: [{ source: '/chat', destination: '/' }] };
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), geolocation=(), payment=(), usb=(), microphone=(self)',
          },
          {
            // Only sent over HTTPS in practice; browsers ignore it on http.
            // `preload` is intentionally omitted: preloading is a one-way,
            // hard-to-reverse commitment for the whole registrable domain.
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains',
          },
          {
            // Kavora never needs these cross-origin isolation primitives, and
            // denying them stops a compromised embed from reading them.
            key: 'Cross-Origin-Opener-Policy',
            value: 'same-origin',
          },
          { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
        ],
      },
      {
        // Owner-scoped API responses must never be stored by a shared cache.
        // Individual routes already set this; the header here is a backstop for
        // any route that forgets.
        source: '/api/:path*',
        headers: [{ key: 'Cache-Control', value: 'no-store' }],
      },
      {
        // WebContainer cross-origin isolation, scoped to Website Studio only.
        // COOP same-origin is already set site-wide above; COEP credentialless
        // additionally lets the /studio document use SharedArrayBuffer while
        // keeping cross-origin subresources loadable (without credentials or
        // CORP), unlike require-corp which would break remote images/fonts.
        // Chat, auth, and settings documents are deliberately NOT isolated.
        // See docs/studio-dev-environment.md for the full audit.
        source: '/studio',
        headers: [
          { key: 'Cross-Origin-Embedder-Policy', value: 'credentialless' },
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
        ],
      },
      {
        source: '/studio/:path*',
        headers: [
          { key: 'Cross-Origin-Embedder-Policy', value: 'credentialless' },
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
        ],
      },
    ];
  },
};

export default nextConfig;
