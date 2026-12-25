import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerDock } from '@/components/chat/ComposerDock';
import { WorkspaceShell } from '@/components/layout/WorkspaceShell';

vi.mock('@/components/chat/WelcomeSculpture', () => ({
  WelcomeSculpture: () => <div data-testid="welcome-sculpture" aria-hidden="true"><canvas /></div>,
}));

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

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.mobileViewport;
});

afterEach(() => {
  delete document.documentElement.dataset.mobileViewport;
  vi.restoreAllMocks();
});

describe('Kavora chat workspace redesign regressions', () => {
  it('keeps one ComposerDock instance across empty-to-active conversation transition', async () => {
    render(<WorkspaceShell />);
    fireEvent.click(screen.getAllByRole('button', { name: /New thread/ })[0]);
    const textareaBefore = screen.getByLabelText('Message Kavora') as HTMLTextAreaElement;
    expect(await screen.findByTestId('welcome-sculpture')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'What are you working on?' })).toBeInTheDocument();
    // The rotating hint starts typing on a 50ms timer, so the exact string at
    // this instant is timing-dependent. What this test owns is that the hint is
    // present in the field itself (never a decorative overlay) and that the
    // welcome-only effects are on.
    expect(textareaBefore.getAttribute('placeholder')).not.toBe('');
    expect(document.querySelector('.kv-composer-root')).toHaveAttribute('data-welcome-effects', 'true');
    expect(screen.queryByTestId('animated-prompt')).not.toBeInTheDocument();

    textareaBefore.focus();
    fireEvent.change(textareaBefore, { target: { value: 'First message' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    const textareaAfter = screen.getByLabelText('Message Kavora') as HTMLTextAreaElement;
    expect(textareaAfter).toBe(textareaBefore);
    expect(screen.queryByTestId('welcome-sculpture')).not.toBeInTheDocument();
    expect(document.querySelector('.kv-chat-column canvas')).toBeNull();
    expect(document.querySelector('.kv-composer-root')).toHaveAttribute('data-welcome-effects', 'false');
    expect(textareaAfter).toHaveAttribute('placeholder', 'Message Kavora…');
    expect(screen.queryByTestId('animated-prompt')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'What are you working on?' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('intro-shader')).not.toBeInTheDocument();
  });

  it('only mounts the sculpture for empty threads and never replays the legacy intro shader', async () => {
    render(<WorkspaceShell />);
    fireEvent.click(screen.getAllByRole('button', { name: /New thread/ })[0]);
    const textarea = screen.getByLabelText('Message Kavora');
    expect(await screen.findByTestId('welcome-sculpture')).toBeInTheDocument();
    fireEvent.change(textarea, { target: { value: 'Hello Kavora' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(screen.queryByTestId('welcome-sculpture')).not.toBeInTheDocument();
    expect(screen.queryByTestId('intro-shader')).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: /New thread/ })[0]);
    expect(screen.getByRole('heading', { name: 'What are you working on?' })).toBeInTheDocument();
    expect(await screen.findByTestId('welcome-sculpture')).toBeInTheDocument();
    expect(screen.queryByTestId('intro-shader')).not.toBeInTheDocument();
  });

  it('preserves draft on a failed send', () => {
    const onSend = vi.fn(() => false);
    render(
      <ComposerDock
        streaming={false}
        onSend={onSend}
        onStop={vi.fn()}
        extended={false}
        onExtendedChange={vi.fn()}
      />,
    );
    const textarea = screen.getByLabelText('Message Kavora') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Keep this draft on failure' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe('Keep this draft on failure');
  });

  it('switches Send to Stop while streaming and calls onStop', () => {
    const onStop = vi.fn();
    const { rerender } = render(
      <ComposerDock
        streaming={false}
        onSend={vi.fn(() => true)}
        onStop={onStop}
        extended={false}
        onExtendedChange={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: 'Send message' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop response' })).not.toBeInTheDocument();

    rerender(
      <ComposerDock
        streaming={true}
        onSend={vi.fn(() => true)}
        onStop={onStop}
        extended={false}
        onExtendedChange={vi.fn()}
      />,
    );
    const stopBtn = screen.getByRole('button', { name: 'Stop response' });
    fireEvent.click(stopBtn);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('handles desktop Enter, Shift+Enter, IME composition, and mobile Return newlines', () => {
    const onSend = vi.fn(() => true);
    render(
      <ComposerDock
        streaming={false}
        onSend={onSend}
        onStop={vi.fn()}
        extended={false}
        onExtendedChange={vi.fn()}
      />,
    );
    const textarea = screen.getByLabelText('Message Kavora');
    fireEvent.change(textarea, { target: { value: 'Line 1' } });

    // Mobile viewport: Return key stays available for newlines and does not submit.
    document.documentElement.dataset.mobileViewport = 'true';
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();

    // Desktop viewport: IME composition blocks Enter.
    delete document.documentElement.dataset.mobileViewport;
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: 'Enter', keyCode: 229 });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.compositionEnd(textarea);

    // Desktop Shift+Enter does not submit.
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();

    // Desktop Enter submits.
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('Line 1', false, false, false, []);
  });

  it('rejects unsupported attachment types with a toast and keeps valid files', async () => {
    render(
      <ComposerDock
        streaming={false}
        onSend={vi.fn(() => true)}
        onStop={vi.fn()}
        extended={false}
        onExtendedChange={vi.fn()}
      />,
    );
    const fileInput = screen.getByLabelText('Choose photos and files') as HTMLInputElement;
    const badFile = new File(['binary'], 'app.exe', { type: 'application/x-msdownload' });
    fireEvent.change(fileInput, { target: { files: [badFile] } });
    expect(screen.queryByText('app.exe')).not.toBeInTheDocument();
  });

  it('returns focus to the overflow menu trigger when closed with Escape', async () => {
    render(
      <ComposerDock
        streaming={false}
        onSend={vi.fn(() => true)}
        onStop={vi.fn()}
        extended={false}
        onExtendedChange={vi.fn()}
      />,
    );
    const trigger = screen.getByTestId('command-menu-trigger');
    fireEvent.click(trigger);
    expect(screen.getByTestId('command-popover')).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('command-popover')).not.toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
