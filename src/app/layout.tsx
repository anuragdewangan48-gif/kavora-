import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import localFont from 'next/font/local';
import type { ReactNode } from 'react';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';

import { TooltipProvider } from '@/components/ui/tooltip';
import { SplashScreen } from '@/components/ui/SplashScreen';
import { ThemeProvider } from '@/components/layout/theme-provider';
import { WorkspaceProvider } from '@/components/layout/WorkspaceProvider';
import { MobileViewportController } from '@/components/layout/MobileViewportController';
import { Toaster } from '@/components/ui/sonner';
import { UXFrictionTelemetry } from '@/components/telemetry/UXFrictionTelemetry';
import { resolveSiteUrl } from '@/lib/site';
import { SPLASH_SESSION_CHECK_SCRIPT } from '@/lib/splash-screen';
import {
  OG_IMAGE_PATH,
  SITE_DESCRIPTION,
  SITE_KEYWORDS,
  SITE_TITLE,
  TWITTER_IMAGE_PATH,
  serializeJsonLd,
  softwareApplicationJsonLd,
} from '@/lib/seo';

import './globals.css';

/**
 * Self-host the editorial face from the installed Newsreader package.
 * `next/font/local` bundles it with the app, so builds and visitors never
 * need a runtime font request. The variable is declared on `<html>` so the
 * display token resolves everywhere without a second loading system.
 */
const newsreader = localFont({
  src: '../../node_modules/@fontsource-variable/newsreader/files/newsreader-latin-wght-normal.woff2',
  weight: '200 800',
  style: 'normal',
  display: 'swap',
  variable: '--font-newsreader',
  adjustFontFallback: 'Times New Roman',
});

// A nonce-based CSP (see src/proxy.ts) can only be applied while a document is
// rendered per request; a prerendered document is written at build time, when
// no nonce exists.
export const dynamic = 'force-dynamic';

// Schema.org graph injected below; built once because every field is static.
const JSON_LD_HTML = serializeJsonLd(softwareApplicationJsonLd());

export const metadata: Metadata = {
  // Absolute metadata needs a stable origin; see src/lib/site.ts.
  metadataBase: new URL(resolveSiteUrl()),
  // The default renders on `/` verbatim; child segments (plugins, privacy…)
  // are branded through the template.
  title: {
    default: SITE_TITLE,
    template: '%s | Kavora AI',
  },
  description: SITE_DESCRIPTION,
  keywords: [...SITE_KEYWORDS],
  applicationName: 'Kavora',
  manifest: '/manifest.webmanifest',
  openGraph: {
    type: 'website',
    locale: 'en_US',
    siteName: 'Kavora AI',
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    url: '/',
    images: [
      {
        url: OG_IMAGE_PATH,
        width: 1200,
        height: 630,
        alt: 'Kavora AI — Next-Gen Agentic AI Workspace',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    images: [TWITTER_IMAGE_PATH],
  },
  alternates: { canonical: '/' },
  appleWebApp: {
    capable: true,
    title: 'Kavora',
    statusBarStyle: 'default',
  },
  formatDetection: {
    telephone: false,
  },
};

/**
 * Native-feeling mobile viewport configuration:
 *
 * - `viewportFit: "cover"` lets the app paint underneath the notch / home indicator on iOS
 *   (pairs with `env(safe-area-inset-*)` padding in globals.css).
 * - `interactiveWidget: "resizes-content"` makes the virtual keyboard shrink the layout
 *   viewport instead of overlaying it, so the chatbar stays reachable on Android Chrome.
 * - `maximumScale: 5` keeps pinch-zoom available for accessibility while preventing the
 *   accidental focus-zoom that iOS applies to `<input>`s under 16px.
 */
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 5,
  viewportFit: 'cover',
  interactiveWidget: 'resizes-content',
  themeColor: [
    { media: '(prefers-color-scheme: dark)', color: '#0E0E10' },
    { media: '(prefers-color-scheme: light)', color: '#FCFCFC' },
  ],
  colorScheme: 'light dark',
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Read by the nonce-based CSP in src/proxy.ts; absent when the document is
  // served outside the proxy's matcher (e.g. a prefetch), in which case the
  // theme script simply renders without a nonce.
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  return (
    <html lang="en" className={newsreader.variable} suppressHydrationWarning>
      <body>
        {/* Schema.org SoftwareApplication graph so crawlers know exactly what
            Kavora AI is. Carries the request nonce: the CSP in src/proxy.ts
            only allows nonce-gated inline scripts. */}
        <script
          type="application/ld+json"
          nonce={nonce}
          dangerouslySetInnerHTML={{ __html: JSON_LD_HTML }}
        />
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: SPLASH_SESSION_CHECK_SCRIPT }} />
        <MobileViewportController />
        <UXFrictionTelemetry />
        <ThemeProvider {...(nonce ? { nonce } : {})}>
          <SplashScreen />
          <TooltipProvider>
            <WorkspaceProvider>{children}</WorkspaceProvider>
            <Toaster />
          </TooltipProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
