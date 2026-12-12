import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { ComposerDock } from '@/components/chat/ComposerDock';
import { WelcomeGreeting } from '@/components/chat/WelcomeGreeting';
import { MessageList } from '@/components/chat/MessageList';
import { WorkspaceShell } from '@/components/layout/WorkspaceShell';

/**
 * P2 state & affordance gaps from the professional UI/UX audit:
 *
 * 1. The `+` menu overlapped the composer (hiding the input) — it must open
 *    above the whole composer box, with clear checkmarks / active styling for
 *    Web Search, Deep Research and Think longer.
 * 2. The empty state was a headline and a box: `.kv-starter-chips` and the
 *    welcome subtitle must be mounted.
 * 3. Assistant messages have a quiet identity and persistent action row;
 *    empty failed turns do not offer Copy/Branch actions.
 * 4. The complete greeting renders immediately without per-glyph choreography.
 */

const root = process.cwd();
const read = (relative: string) => readFileSync(join(root, relative), 'utf8');

const composerCss = read('src/styles/composer.css');
const chatCss = read('src/styles/chat.css');
const premiumCss = read('src/styles/premium.css');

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

const noop = () => {};

const renderDock = (overrides: Record<string, unknown> = {}) =>
  render(
    createElement(ComposerDock, {
      streaming: false,
      onSend: vi.fn(() => true),
      onStop: noop,
      extended: false,
      onExtendedChange: vi.fn(),
      ...overrides,
    }),
  );

describe('P2.1 — the + menu opens above the composer', () => {
  it('re-anchors the menu to the composer box instead of the rail trigger', () => {
    // While the command menu is open the trigger span stops being the
    // containing block, so `bottom: calc(100% + 8px)` resolves against the
    // composer box: the panel clears the input entirely.
    expect(composerCss).toMatch(
      /\.kv-composer-more:has\(> \.kv-composer-menu\)\s*\{\s*position:\s*static/,
    );
    expect(composerCss).toMatch(/\.kv-composer-menu\s*\{[^}]*bottom:\s*calc\(100% \+ 8px\)/);
    // The box is positioned, so it becomes that containing block.
    expect(composerCss).toMatch(/^\.kv-composer-box\s*\{[^}]*position:\s*relative/m);
  });

  it('shows a clear checkmark and active styling for all three mode toggles', () => {
    const idle = renderDock();
    fireEvent.click(screen.getByTestId('command-menu-trigger'));

    for (const id of ['popover-web-search', 'popover-deep-research', 'popover-think']) {
      const item = screen.getByTestId(id);
      // The checkmark column is always rendered so the label never jumps and
      // the active state reads at a glance.
      expect(item.querySelector('svg.lucide-check'), id).not.toBeNull();
      expect(item).toHaveAttribute('aria-checked', 'false');
    }
    idle.unmount();

    // When active, the item is unmistakably checked.
    const active = renderDock({ webSearch: true });
    fireEvent.click(screen.getByTestId('command-menu-trigger'));
    const webItem = screen.getByTestId('popover-web-search');
    expect(webItem).toHaveAttribute('aria-checked', 'true');
    expect(webItem.querySelector('svg.lucide-check')).not.toBeNull();
    active.unmount();

    // Active styling is brand-tinted, not a faint grey wash.
    expect(composerCss).toMatch(
      /\.kv-composer-menu-item\[aria-checked='true'\]\s*\{[^}]*var\(--brand\)/,
    );
    // The check itself paints in the brand color.
    expect(composerCss).toMatch(/\.kv-composer-menu-check\s*\{[^}]*color:\s*var\(--brand\)/);
  });
});

describe('P2.2 — the empty state mounts chips and the subtitle', () => {
  it('renders the starter chips and the welcome subtitle on the welcome screen', () => {
    render(<WorkspaceShell />);
    // Fresh sessions start on a seeded thread; New chat reveals the welcome.
    fireEvent.click(screen.getAllByRole('button', { name: /New thread/ })[0]);
    expect(screen.getByRole('heading', { name: 'What are you working on?' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Starter prompts' })).toBeInTheDocument();
    expect(screen.getByText('Draft, plan, or research with sources.')).toBeInTheDocument();
    // The subtitle is no longer display:none'd by the premium layer.
    expect(premiumCss).not.toMatch(/\.kv-shell \.kv-welcome-subtitle\s*\{[^}]*display:\s*none/);
  });

  it('fills the composer with the chosen starter prompt', async () => {
    render(<WorkspaceShell />);
    fireEvent.click(screen.getAllByRole('button', { name: /New thread/ })[0]);
    // The chip no longer injects: it opens a chooser, and only picking a
    // choice fills the composer (P2.2's "chosen starter prompt").
    fireEvent.click(screen.getByRole('button', { name: 'Compare sources' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /solid-state batteries/i }));
    await waitFor(() => {
      const textarea = screen.getByLabelText('Message Kavora') as HTMLTextAreaElement;
      expect(textarea.value).toContain('solid-state batteries');
    });
  });
});

describe('P2.3 — assistant identity and quiet action row', () => {
  const messages = [
    { id: 'u1', role: 'user' as const, content: 'Hello' },
    { id: 'a1', role: 'assistant' as const, content: 'Hi there.', status: 'complete' as const },
  ];

  it('labels assistant turns with a subtle avatar and model name', () => {
    const { container } = render(
      createElement(MessageList, { messages, busy: false, onRevise: noop, onBranch: noop }),
    );
    const identity = container.querySelector('.assistant-turn .kv-msg-identity');
    expect(identity).not.toBeNull();
    expect(identity?.querySelector('.kv-msg-avatar')).not.toBeNull();
    expect(identity?.textContent).toContain('Kavora');
  });

  it('keeps completed-answer actions visible without hover, but omits them on an empty error', () => {
    const base = /(^|\n)\s*\.response-actions\.kv-msg-actions\s*\{/;
    const blockStart = base.exec(chatCss);
    expect(blockStart).not.toBeNull();
    const start = chatCss.indexOf('{', blockStart!.index);
    const block = chatCss.slice(start + 1, chatCss.indexOf('}', start));
    expect(block).toMatch(/opacity:\s*1/);

    render(
      createElement(MessageList, {
        messages: [
          messages[0],
          {
            id: 'a-error',
            role: 'assistant',
            content: '',
            status: 'error',
            error: { code: 'rate_limited', message: 'Try again shortly.' },
          },
        ],
        busy: false,
        onRevise: noop,
        onBranch: noop,
      }),
    );
    expect(screen.queryByRole('button', { name: 'Copy response' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Branch conversation' })).toBeNull();
  });
});

describe('P2.4 — welcome greeting entrance', () => {
  it('keeps one complete accessible sentence without per-glyph reveal markup', () => {
    const { container } = render(createElement(WelcomeGreeting, { animate: false }));
    const greeting = container.querySelector('.kv-typewriter-greeting');
    expect(greeting).not.toBeNull();
    expect(greeting?.getAttribute('aria-label')).toBe('What are you working on?');
    expect(greeting?.getAttribute('data-animated')).toBe('false');
    expect(greeting).toHaveTextContent('What are you working on?');
    expect(greeting?.querySelectorAll('.kv-greeting-letter')).toHaveLength(0);
    expect(greeting?.getAttribute('data-complete')).toBe('true');
    expect(container.querySelector('.kv-typewriter-cursor')).toBeNull();
  });
});
