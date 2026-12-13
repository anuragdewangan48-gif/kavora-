'use client';

import { ThemeProvider as NextThemesProvider } from 'next-themes';
import type { ComponentProps } from 'react';

export function ThemeProvider({
  children,
  nonce,
  ...props
}: ComponentProps<typeof NextThemesProvider>) {
  return (
    <NextThemesProvider
      {...props}
      attribute="class"
      defaultTheme="light"
      enableSystem
      enableColorScheme
      disableTransitionOnChange
      storageKey="theme"
      // next-themes emits a blocking inline script to apply the stored theme
      // before first paint. Under the nonce-based CSP in src/proxy.ts that
      // script must carry the request nonce, or the page would flash the
      // wrong theme (and log a CSP violation).
      nonce={nonce}
    >
      {children}
    </NextThemesProvider>
  );
}
