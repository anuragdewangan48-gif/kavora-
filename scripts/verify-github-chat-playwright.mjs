#!/usr/bin/env node
/**
 * Browser-only chat rendering regression. Start the app, then run:
 *   node scripts/verify-github-chat-playwright.mjs
 * This mocks /api/chat at the browser boundary; it does NOT exercise the server
 * plugin planner, GitHub adapter, or a model-initiated tool call. Those are not
 * exposed by the current chat protocol. See github-error-prompt.test.ts for the
 * adapter/error-to-prompt regression.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const baseUrl = process.env.KAVORA_PLAYWRIGHT_BASE_URL ?? 'http://localhost:3000';
const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
    : {}),
});
try {
  const page = await browser.newPage();
  let chatRequests = 0;
  await page.route('**/api/chat', async (route) => {
    const payload = route.request().postDataJSON();
    assert.ok(payload.messages.some((message) => message.content.includes('acme/widget')));
    chatRequests++;
    const answer = 'The default branch of acme/widget is main.';
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: `data: ${JSON.stringify({ type: 'delta', content: answer })}\n\ndata: ${JSON.stringify({ type: 'done' })}\n\n`,
    });
  });
  await page.goto(baseUrl);
  // Stable accessible label instead of the rotating welcome placeholder.
  const composer = page.getByLabel('Message Kavora', { exact: true });
  await composer.fill('What is the default branch of GitHub repository acme/widget?');
  await page.getByRole('button', { name: 'Send message' }).click();
  await page.getByText('The default branch of acme/widget is main.').waitFor({ timeout: 15_000 });
  assert.equal(chatRequests, 1);
  console.log('Mocked chat response rendered successfully.');
} finally {
  await browser.close();
}
