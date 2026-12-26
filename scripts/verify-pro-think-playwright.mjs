#!/usr/bin/env node
/**
 * Browser regression for the reported Monkey-testing failure: selecting
 * "Kavora Pro" and "Think longer" in the composer, then sending a message,
 * ended the turn with "Could not reach the server.".
 *
 * Start the app first, then run:
 *   npm run test:pro-think:e2e
 *
 * Two layers are checked against the real server (nothing is intercepted):
 *
 *   1. API contract: the exact payload the composer sends (`modelId: 'gpt-oss-120b'`,
 *      `extendedThinking: true`) must answer 200 with an SSE body that starts
 *      with a frame. A 500, an HTML error page, or an empty body fails here.
 *   2. UI flow: the picker + "+" menu really produce that payload, the browser
 *      receives an event stream, and the turn never surfaces the generic
 *      "Could not reach the server." or a bare "HTTP 500" sentence.
 *
 * Without provider credentials the route still answers 200 and streams an
 * honest error frame, which is what keeps this test runnable in CI. Set
 * KAVORA_PRO_THINK_EXPECT_DELTA=1 where a real provider key is configured to
 * also require streamed answer text.
 *
 * Set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH when using a system Chromium build.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const baseUrl = (process.env.KAVORA_PLAYWRIGHT_BASE_URL ?? 'http://localhost:3000').replace(
  /\/$/,
  '',
);
const expectDelta = process.env.KAVORA_PRO_THINK_EXPECT_DELTA === '1';
const PROMPT = 'Design a multi-region payment system and explain the consistency trade-offs.';
const GENERIC_UNREACHABLE = /Could not reach the server/i;
const BARE_500 = /\(HTTP 500\)|HTTP 501|Internal Server Error/i;

/** Split an SSE body into its `data:` frames. */
function framesOf(raw) {
  return raw
    .split(/\r?\n\r?\n/)
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => {
      try {
        return JSON.parse(frame.slice('data: '.length));
      } catch {
        return { type: 'unparsed' };
      }
    });
}

let browser;
try {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {}),
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });

  /* ------------------------------------------------------------------------ *
   * 1. API contract: Pro + Think longer must start a stream, never a 500.
   * ------------------------------------------------------------------------ */
  const apiResponse = await context.request.post(`${baseUrl}/api/chat`, {
    headers: {
      'content-type': 'application/json',
      // A browser always sends `Origin` on its same-origin POST, and the route
      // rejects origin-less writes in production (CSRF guard). Playwright's
      // browserless request context sends none by default, so it must be set
      // explicitly or the probe only ever sees the 403 JSON rejection.
      origin: baseUrl,
      referer: `${baseUrl}/chat`,
    },
    data: {
      messages: [{ role: 'user', content: PROMPT }],
      modelId: 'gpt-oss-120b',
      extendedThinking: true,
    },
    // The route answers immediately; a provider-backed turn can take a while.
    timeout: 120_000,
  });
  // Read the body first: a failed assertion below should show what the route
  // actually answered (validation error, CSRF rejection, gateway page, ...).
  const apiBody = await apiResponse.text();
  const apiContentType = apiResponse.headers()['content-type'] ?? '';
  assert.equal(
    apiResponse.status(),
    200,
    `Pro + Think longer must answer 200 with a stream, got ${apiResponse.status()} ` +
      `(${apiContentType}): ${apiBody.slice(0, 200)}`,
  );
  assert.match(
    apiContentType,
    /text\/event-stream/,
    'The chat route must answer with an SSE stream',
  );
  const apiFrames = framesOf(apiBody);
  assert.ok(apiFrames.length > 0, 'The stream must contain at least one data frame');
  assert.ok(
    !apiFrames.some((frame) => frame.type === 'error' && frame.code === 'stream_error'),
    'A Pro + Think longer turn must not end with the generic stream_error frame',
  );
  if (expectDelta) {
    assert.ok(
      apiFrames.some((frame) => frame.type === 'delta' && String(frame.content ?? '').trim()),
      'KAVORA_PRO_THINK_EXPECT_DELTA=1 requires streamed answer text',
    );
  }

  /* ------------------------------------------------------------------------ *
   * 2. UI flow: the picker and the "+" menu produce that exact payload.
   * ------------------------------------------------------------------------ */
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto(`${baseUrl}/chat`, { waitUntil: 'domcontentloaded' });

  // Model picker -> GPT-OSS 120B.
  await page.getByTestId('composer-model-picker').click();
  await page.getByRole('menuitem', { name: /GPT-OSS 120B/ }).click();
  await page
    .getByTestId('composer-model-picker')
    .getByText('GPT-OSS 120B')
    .first()
    .waitFor({ timeout: 10_000 });

  // Locate by the stable accessible label, not the placeholder: the welcome
  // placeholder rotates ("Turn my idea into a plan", …) and only falls back to
  // "Message Kavora…" when suggestions pause, so a placeholder locator races
  // the animation and times out on the click.
  const composer = page.getByLabel('Message Kavora', { exact: true });
  // Focus the input before opening the next menu: it dismisses the picker's
  // closing overlay so the "+" trigger click can never be swallowed by it.
  await composer.click();

  // "+" menu -> Think longer.
  await page.getByTestId('command-menu-trigger').click();
  const thinkItem = page.getByTestId('popover-think');
  await thinkItem.waitFor();
  assert.equal(
    await thinkItem.getAttribute('aria-checked'),
    'false',
    'Think longer must start unchecked',
  );
  await thinkItem.click();
  assert.equal(
    await page.getByTestId('think-toggle').getAttribute('aria-pressed'),
    'true',
    'Think longer must be on for the send',
  );

  await composer.fill(PROMPT);

  const [chatRequest, chatResponse] = await Promise.all([
    page.waitForRequest(
      (request) => request.url().endsWith('/api/chat') && request.method() === 'POST',
      { timeout: 30_000 },
    ),
    page.waitForResponse(
      (response) => response.url().endsWith('/api/chat') && response.request().method() === 'POST',
      { timeout: 30_000 },
    ),
    page.getByRole('button', { name: 'Send message' }).click(),
  ]);

  const payload = chatRequest.postDataJSON();
  assert.equal(
    payload.modelId,
    'gpt-oss-120b',
    'The composer must send the selected catalog model id',
  );
  assert.equal(payload.extendedThinking, true, 'The composer must send the think-longer flag');
  assert.doesNotMatch(
    JSON.stringify(payload),
    /apiKey|Authorization/,
    'A guest turn must never ship provider credentials',
  );

  assert.equal(
    chatResponse.status(),
    200,
    `The browser must receive 200, got ${chatResponse.status()} ` +
      `(${chatResponse.headers()['content-type'] ?? 'no content-type'})`,
  );
  assert.match(
    chatResponse.headers()['content-type'] ?? '',
    /text\/event-stream/,
    'The browser must receive an event stream',
  );
  // The stream started: the first frame (or the whole body) is readable.
  const uiFrames = await Promise.race([
    chatResponse
      .text()
      .then(framesOf)
      .catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), 20_000)),
  ]);
  if (uiFrames !== null) {
    assert.ok(uiFrames.length > 0, 'The browser stream must contain at least one frame');
    if (expectDelta) {
      assert.ok(
        uiFrames.some((frame) => frame.type === 'delta' && String(frame.content ?? '').trim()),
        'KAVORA_PRO_THINK_EXPECT_DELTA=1 requires streamed answer text in the browser',
      );
    }
  }

  // Let the turn settle (the Stop button turns back into Send), then prove the
  // failure the bug report described is gone.
  await page
    .getByTestId('send-button')
    .waitFor({ state: 'visible', timeout: 120_000 })
    .catch(() => undefined);
  const visibleText = await page.locator('body').innerText();
  assert.doesNotMatch(
    visibleText,
    GENERIC_UNREACHABLE,
    'The turn must not claim the server is unreachable',
  );
  assert.doesNotMatch(visibleText, BARE_500, 'The turn must not show a bare HTTP 500 error');
  assert.deepEqual(
    pageErrors,
    [],
    `The chat page must not throw uncaught runtime errors: ${pageErrors.join(' | ')}`,
  );

  console.log(
    `PASS: Pro + Think longer streamed (API ${apiResponse.status()}, browser ${chatResponse.status()}); ` +
      `${apiFrames.length} API frame(s), ${uiFrames?.length ?? 0} browser frame(s).`,
  );
} catch (error) {
  console.error('FAIL: Pro + Think longer chat verification failed.', error);
  process.exitCode = 1;
} finally {
  await browser?.close();
}
