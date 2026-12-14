/** Run with node scripts/verify-markdown-playwright.mjs. Optional SCREENSHOT_DIR
 * saves evidence; CHROMIUM_EXECUTABLE uses an existing Chromium installation. */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false,
  root: fileURLToPath(new URL('..', import.meta.url)),
  plugins: [react()],
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  server: { host: '0.0.0.0', port: 0 },
});
const screenshotDir = process.env.SCREENSHOT_DIR;
const fixtures = [
  'conversation',
  'definition',
  'explanation',
  'technical',
  'comparison',
  'tutorial',
  'mixed',
  'citations',
  'research',
  'mobile',
];
let browser;
try {
  await server.listen();
  const address = server.httpServer.address();
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
  for (const width of [1440, 768, 390]) {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      reducedMotion: 'reduce',
      hasTouch: width === 390,
    });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`http://localhost:${address.port}/tests/browser/markdown.html`);
    // Use the same bundled font files as the app without running Next's font loader.
    await page.addStyleTag({ content: ':root { --font-newsreader: "Newsreader Variable"; }' });
    await page.waitForFunction(() => Boolean(window.showMarkdownFixture));
    const measure = () =>
      page.locator('.kv-markdown').evaluate((prose) => {
        const rect = prose.getBoundingClientRect();
        const blocks = [...prose.children].map((block) => {
          const box = block.getBoundingClientRect();
          return {
            tag: block.tagName,
            top: box.top - rect.top,
            bottom: box.bottom - rect.top,
            width: box.width,
          };
        });
        const list = prose.querySelector('ol, ul');
        const nested = list?.querySelector('ul, ol');
        const items = nested ? [...nested.children] : [];
        const code = prose.querySelector('pre');
        const copy = code?.querySelector('button');
        const table = prose.querySelector('.kv-msg-table-wrap');
        return {
          html: [...prose.children].map((node) => node.outerHTML),
          blocks,
          height: rect.height,
          width: rect.width,
          line: parseFloat(getComputedStyle(prose).lineHeight),
          font: parseFloat(getComputedStyle(prose).fontSize),
          color: getComputedStyle(prose).color,
          list: list && {
            type: getComputedStyle(list).listStyleType,
            indent: parseFloat(getComputedStyle(list).paddingInlineStart),
          },
          nested: nested && {
            type: getComputedStyle(nested).listStyleType,
            indent: nested.getBoundingClientRect().left - list.getBoundingClientRect().left,
            gap: items[1]?.getBoundingClientRect().top - items[0]?.getBoundingClientRect().bottom,
          },
          code: code && {
            width: code.clientWidth,
            scroll: code.scrollWidth,
            padding: parseFloat(getComputedStyle(code).paddingInlineStart),
            overflow: getComputedStyle(code).overflowX,
            copyHeight: copy.getBoundingClientRect().height,
            codeStartsBelowCopy:
              code.querySelector('code').getBoundingClientRect().top >=
              copy.getBoundingClientRect().bottom,
          },
          table: table && {
            width: table.clientWidth,
            scroll: table.scrollWidth,
            overflow: getComputedStyle(table).overflowX,
          },
          overflows: [document.documentElement, document.querySelector('main'), prose].some(
            (el) => el.scrollWidth > el.clientWidth + 1,
          ),
        };
      });
    const show = (name, state, length) =>
      page.evaluate(
        ([n, s, l]) => window.showMarkdownFixture(n, s, l ?? undefined),
        [name, state, length],
      );
    const dark = new Map();
    for (const theme of ['dark', 'light']) {
      await page.evaluate((currentTheme) => {
        document.documentElement.className = currentTheme;
      }, theme);
      for (const name of fixtures) {
        const label = `${width}px ${theme} ${name}`;
        await show(name, 'fresh');
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const normal = await measure();
        assert.ok(normal.blocks.length, label);
        assert.equal(normal.overflows, false, label);
        assert.equal(normal.font, 16, label);
        assert.ok(normal.line >= 26 && normal.line <= 28, label);
        assert.ok(Math.abs(normal.blocks[0].top) < 1, label);
        assert.ok(Math.abs(normal.blocks.at(-1).bottom - normal.height) < 1, label);
        if (name === 'definition')
          assert.equal(normal.blocks[1].top - normal.blocks[0].bottom, 16, label);
        if (name === 'explanation') {
          const index = normal.blocks.findIndex(({ tag }) => tag === 'H2');
          assert.equal(normal.blocks[index].top - normal.blocks[index - 1].bottom, 24, label);
          assert.equal(normal.blocks[index + 1].top - normal.blocks[index].bottom, 8, label);
        }
        if (name === 'tutorial') {
          assert.deepEqual(normal.list, { type: 'decimal', indent: 20 }, label);
          assert.equal(normal.nested.type, 'circle', label);
          assert.ok(normal.nested.indent >= 20, label);
          assert.equal(normal.nested.gap, 8, label);
        }
        if (name === 'mixed') {
          assert.equal(normal.code.overflow, 'auto', label);
          assert.ok(normal.code.width <= normal.width && normal.code.padding >= 12, label);
          assert.ok(normal.code.scroll > normal.code.width, label);
          assert.ok(normal.code.codeStartsBelowCopy, label);
          if (width === 390) assert.ok(normal.code.copyHeight >= 44, label);
        }
        if (name === 'comparison') {
          assert.equal(normal.table.overflow, 'auto', label);
          assert.ok(normal.table.width <= normal.width, label);
          if (width === 390) assert.ok(normal.table.scroll > normal.table.width, label);
        }
        if (name === 'mobile' && width === 390) {
          assert.ok(normal.blocks[1].bottom - normal.blocks[1].top > normal.line, label);
        }
        if (theme === 'dark') dark.set(name, normal);
        else {
          assert.notEqual(normal.color, dark.get(name).color, label);
          assert.deepEqual(normal.blocks, dark.get(name).blocks, label);
        }

        // Drive actual React updates. A completed prefix must not jump when
        // another block arrives, nor when the status changes to complete.
        await show(name, 'stream', 1200);
        const partial = await measure();
        await show(name, 'stream');
        const streamed = await measure();
        assert.deepEqual(streamed, normal, label);
        assert.deepEqual(
          partial.blocks.slice(0, -1),
          streamed.blocks.slice(0, partial.blocks.length - 1),
          label,
        );
        await show(name, 'finish');
        assert.deepEqual(await measure(), normal, label);
        if (screenshotDir && ['explanation', 'mobile', 'comparison'].includes(name)) {
          await page
            .locator('.kv-markdown')
            .screenshot({ path: join(screenshotDir, `${width}-${theme}-${name}.png`) });
        }
      }
      console.log(`${width}px ${theme}: ${fixtures.length} response fixtures verified`);
    }
    await show('mixed', 'fresh');
    const clipboard = await page.evaluate(async () => {
      let copied;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (value) => {
            copied = value;
          },
        },
      });
      document.querySelector('pre button').click();
      await Promise.resolve();
      return { copied, code: document.querySelector('pre code').textContent };
    });
    assert.equal(clipboard.copied, clipboard.code, `${width}px copy code`);
    await page.getByRole('button', { name: 'Copied', exact: true }).waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
