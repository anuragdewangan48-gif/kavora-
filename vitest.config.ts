import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      // next/font/google's package entry is an empty build-time placeholder;
      // tests that import app/layout need the API shape, not the SWC rewrite.
      'next/font/google': path.resolve(__dirname, './tests/mocks/next-font-google.ts'),
      'next/font/local': path.resolve(__dirname, './tests/mocks/next-font-local.ts'),
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx', 'packages/**/test/**/*.test.ts'],
  },
});
