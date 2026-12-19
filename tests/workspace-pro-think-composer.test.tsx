/**
 * Deterministic twin of `scripts/verify-pro-think-playwright.mjs`.
 *
 * The Playwright script drives a real browser (picker → a real catalog model,
 * "+" menu → "Think longer", send) and fails when the turn does not start a
 * stream. A
 * browser is not always available (CI installs Chromium separately, and agent
 * sandboxes often cannot download one), so the same interaction sequence is
 * pinned here against the real shell and the real `useWorkspace` fetch path:
 * after those three clicks the outgoing `/api/chat` body must be
 * `{ modelId: 'gpt-oss-120b', extendedThinking: true }` and the streamed answer must
 * render. If this test fails, the e2e selectors no longer describe the app.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WorkspaceShell } from '@/components/layout/WorkspaceShell';

function sseStream(frames: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
}

beforeAll(() => {
  window.matchMedia = vi.fn().mockImplementation(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  window.PointerEvent = MouseEvent as typeof PointerEvent;
  window.HTMLElement.prototype.hasPointerCapture = () => false;
  window.HTMLElement.prototype.setPointerCapture = vi.fn();
  window.HTMLElement.prototype.releasePointerCapture = vi.fn();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('Model + Think longer through the real composer', () => {
  it('sends the pinned catalog model with extendedThinking and renders the stream', async () => {
    // The composer only streams over SSE in the browser runtime.
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', '');
    const chatBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/chat')) {
        chatBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(
          sseStream([
            'data: {"type":"delta","content":"Deep answer."}\n\n',
            'data: {"type":"done"}\n\n',
          ]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      // Workspace hydration and thread persistence are irrelevant here.
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    render(<WorkspaceShell />);

    // 1. Model picker -> GPT-OSS 120B (the menu opens on pointerdown, like a browser).
    fireEvent.pointerDown(screen.getByTestId('composer-model-picker'), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole('menuitem', { name: /GPT-OSS 120B/ }));
    await waitFor(() =>
      expect(screen.getByTestId('composer-model-picker')).toHaveTextContent('GPT-OSS 120B'),
    );

    // 2. "+" menu -> Think longer.
    fireEvent.click(screen.getByTestId('command-menu-trigger'));
    const thinkItem = screen.getByTestId('popover-think');
    expect(thinkItem).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(thinkItem);
    expect(screen.getByTestId('think-toggle')).toHaveAttribute('aria-pressed', 'true');

    // 3. Type and send.
    const composer = screen.getByPlaceholderText('Message Kavora…');
    fireEvent.change(composer, {
      target: { value: 'Design a multi-region payment system.' },
    });
    act(() => {
      fireEvent.click(screen.getByTestId('send-button'));
    });

    await waitFor(() => expect(chatBodies.length).toBeGreaterThan(0));
    expect(chatBodies[0]).toMatchObject({
      modelId: 'gpt-oss-120b',
      extendedThinking: true,
      messages: expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: 'Design a multi-region payment system.' }),
      ]),
    });
    expect(JSON.stringify(chatBodies[0])).not.toMatch(/apiKey|Authorization/);
    await waitFor(() => expect(screen.getByText('Deep answer.')).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalled();
  });
});
