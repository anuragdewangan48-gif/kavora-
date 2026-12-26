import type { StudioFile, WebsiteProject } from './types';
import { languageForPath } from './model';

/**
 * A real Node project template (Vite + TypeScript). It runs inside a
 * WebContainer: open the Terminal panel in Studio, run `npm install`, then
 * start the dev server and the preview switches to the live server URL.
 */
const PACKAGE_JSON = `{
  "name": "kavora-dev-app",
  "private": true,
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "dev": "vite --host 0.0.0.0 --port 5173",
    "build": "vite build",
    "preview": "vite preview --host 0.0.0.0 --port 4173"
  },
  "devDependencies": {
    "typescript": "^5.7.2",
    "vite": "^6.0.7"
  }
}
`;

const VITE_CONFIG = `import { defineConfig } from 'vite';

// WebContainer serves the dev server through a proxied URL; bind wide and
// keep the port strict so Studio can detect the ready port reliably.
export default defineConfig({
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
  },
});
`;

const INDEX_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Kavora dev app</title>
  </head>
  <body data-kavora-template="dev">
    <main id="app"></main>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
`;

const MAIN_TS = `import './style.css';

const app = document.querySelector<HTMLDivElement>('#app');

if (app) {
  app.innerHTML = \`
    <p class="eyebrow">Kavora dev environment</p>
    <h1>Your app is running.</h1>
    <p class="lede">
      This page is served by a real Vite dev server inside a WebContainer —
      a genuine Node.js runtime in the browser. Edit
      <code>src/main.ts</code> or <code>src/style.css</code> in the Files
      panel and watch it update. Install packages from the Terminal.
    </p>
    <p class="hint">Try it: run <code>npm install lucide</code> in the terminal, then import an icon here.</p>
  \`;
}
`;

const STYLE_CSS = `:root {
  color-scheme: light;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  color: #1c1e21;
  background: #f6f6f4;
}

* { box-sizing: border-box; }
body { margin: 0; }

#app {
  max-width: 680px;
  margin: 0 auto;
  padding: 96px 28px;
}

.eyebrow {
  font-size: 12px;
  font-weight: 650;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: #5e6ad2;
  margin: 0 0 20px;
}

h1 {
  font-size: clamp(38px, 6vw, 58px);
  letter-spacing: -0.035em;
  line-height: 1.02;
  margin: 0 0 22px;
  font-weight: 700;
}

.lede { font-size: 16px; line-height: 1.7; color: #45484d; margin: 0 0 18px; }
.hint { font-size: 14px; line-height: 1.7; color: #7a7e85; margin: 0; }

code {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.88em;
  background: #eceae4;
  border-radius: 6px;
  padding: 1px 6px;
}
`;

const TSCONFIG = `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true
  },
  "include": ["src", "vite.config.ts"]
}
`;

const README = `# Kavora dev app

A real Node.js project that runs in the browser via WebContainer.

1. Open the **Terminal** panel below the editor.
2. Click **Install dependencies** (runs a genuine \`npm install\`).
3. Click **Start dev server** — the preview switches to the live Vite URL.
4. Edit files in the Files panel or with the AI assistant; changes sync to
   the runtime filesystem and HMR updates the preview.
5. Anything you type in the terminal runs in the same shell
   (\`npm install <pkg>\` updates \`package.json\` and the lockfile for real).
`;

function file(path: string, content: string): StudioFile {
  const language = languageForPath(path);
  if (!language) throw new Error(`Unsupported template file: ${path}`);
  return { path, content, language };
}

export function createDevProject(name: string, id: string, now: string): WebsiteProject {
  const safeName = name.trim().slice(0, 120) || 'Dev app';
  return {
    id,
    name: safeName,
    kind: 'dev',
    createdAt: now,
    updatedAt: now,
    files: [
      file('index.html', INDEX_HTML),
      file('package.json', PACKAGE_JSON),
      file('vite.config.ts', VITE_CONFIG),
      file('tsconfig.json', TSCONFIG),
      file('src/main.ts', MAIN_TS),
      file('src/style.css', STYLE_CSS),
      file('README.md', README),
    ],
  };
}
