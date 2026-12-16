import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceShell } from '@/components/layout/WorkspaceShell';
import { STORAGE_KEY, parseWorkspace } from '@/lib/workspace-storage';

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
beforeEach(() => localStorage.clear());
afterEach(() => vi.useRealTimers());
const startThread = () => fireEvent.click(screen.getAllByRole('button', { name: /New thread/ })[0]);

describe('editorial conversation workspace', () => {
  it('sends a message, streams a local response and supports stopping', async () => {
    render(<WorkspaceShell />);
    startThread();
    fireEvent.change(screen.getByRole('textbox', { name: 'Message Kavora' }), {
      target: { value: 'Help me build a roadmap' },
    });
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(screen.getByLabelText('Your message')).toHaveTextContent('Help me build a roadmap');
    expect(screen.getByRole('button', { name: 'Stop response' })).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(120));
    expect(screen.getByLabelText('Kavora response')).toHaveTextContent('Begin with a clear');
    fireEvent.click(screen.getByRole('button', { name: 'Stop response' }));
    expect(screen.getByText('Response stopped. Regenerate to try again.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
  });
  it('expands and collapses the illustrative Thought Process trace', () => {
    render(<WorkspaceShell />);
    const summary = screen.getByText(/Show progress/);
    const details = summary.closest('details')!;
    expect(details.open).toBe(false);
    expect(summary.textContent).toContain('Show progress');
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    expect(
      screen.getByText('Separate discovery, delivery, and learning milestones.'),
    ).toBeVisible();
    fireEvent.click(summary);
    expect(details.open).toBe(false);
  });
  it('does not expose the retired Artifact Panel', () => {
    render(<WorkspaceShell />);
    expect(
      screen.queryByRole('button', { name: 'Open in Artifact Panel' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: 'Artifact Panel' })).not.toBeInTheDocument();
  });
  it('shows a clean composer without starter cards in an empty thread', () => {
    render(<WorkspaceShell />);
    startThread();
    expect(screen.getByRole('textbox', { name: 'Message Kavora' })).toHaveAttribute(
      'placeholder',
      'Message Kavora…',
    );
    expect(screen.queryByRole('region', { name: 'Starter prompts' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review repo' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Responses stream from Kavora/)).not.toBeInTheDocument();
    expect(screen.queryByText(/tokens$/)).not.toBeInTheDocument();
  });
  it('keeps the same composer when the first message starts a conversation', () => {
    render(<WorkspaceShell />);
    startThread();
    const input = screen.getByRole('textbox', { name: 'Message Kavora' });
    expect(input.closest('main')).toHaveClass('is-empty');
    fireEvent.change(input, { target: { value: 'Hello Kavora' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(screen.getByRole('textbox', { name: 'Message Kavora' })).toBe(input);
    expect(input.closest('main')).toHaveClass('has-messages');
    fireEvent.click(screen.getByRole('button', { name: 'Stop response' }));
  });
  it('persists conversations across remounts; fresh empty chat on initial load', async () => {
    const first = render(<WorkspaceShell />);
    startThread();
    fireEvent.change(screen.getByRole('textbox', { name: 'Message Kavora' }), {
      target: { value: 'Remember this local draft' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    fireEvent.click(screen.getByRole('button', { name: 'Stop response' }));
    await waitFor(() =>
      expect(localStorage.getItem(STORAGE_KEY)).toContain('Remember this local draft'),
    );
    first.unmount();
    render(<WorkspaceShell />);
    // Fresh empty chat: no conversation auto-selected on remount
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Message Kavora' })).toBeInTheDocument(),
    );
    // But the conversation is preserved in storage and can be reopened
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY)!) as {
      conversations: Record<string, { content: string }[]>;
    };
    const contents = Object.values(stored.conversations)
      .flat()
      .map((m) => m.content);
    expect(contents).toContain('Remember this local draft');
  });
  it('finishes streaming without exposing the retired artifact panel', () => {
    render(<WorkspaceShell />);
    startThread();
    vi.useFakeTimers();
    fireEvent.change(screen.getByRole('textbox', { name: 'Message Kavora' }), {
      target: { value: 'Write a typed roadmap for a small product launch.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    act(() => vi.advanceTimersByTime(15000));
    expect(screen.queryByRole('button', { name: 'Stop response' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Open in Artifact Panel' }),
    ).not.toBeInTheDocument();
  });
  it('rejects invalid persisted workspace data', () => {
    expect(parseWorkspace('{broken')).toBeNull();
    expect(parseWorkspace(JSON.stringify({ version: 1, threads: [{}] }))).toBeNull();
  });
});
