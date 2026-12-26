import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceShell } from '@/components/layout/WorkspaceShell';

// Each test starts from the seeded fixtures, not whatever a previous test's
// debounced persistence happened to write: a hydrated snapshot intentionally
// resets the active thread, which would leak selections between tests.
beforeEach(() => {
  localStorage.clear();
});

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
function openMenu(label: string) {
  fireEvent.pointerDown(screen.getByRole('button', { name: label }), { button: 0, ctrlKey: false });
}
describe('workspace shell', () => {
  it('enters an empty private workspace and restores normal history on exit', async () => {
    render(<WorkspaceShell />);
    await screen.findByRole('button', { name: 'Start private chat' });
    fireEvent.change(screen.getByRole('textbox', { name: 'Message Kavora' }), {
      target: { value: 'Normal unsent draft' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Start private chat' }));
    expect(screen.getByRole('button', { name: 'Exit private chat' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByText(/Not saved to history or synced/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'More options' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Web Search' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Product launch roadmap' })).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: 'Message Kavora' }), {
      target: { value: 'Unsent secret' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Exit private chat' }));
    expect(screen.getByRole('textbox', { name: 'Message Kavora' })).toHaveValue(
      'Normal unsent draft',
    );
    expect(
      await screen.findByRole('button', { name: 'Product launch roadmap' }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Start private chat' }));
    expect(screen.getByRole('textbox', { name: 'Message Kavora' })).toHaveValue('');
    fireEvent(window, new Event('pagehide'));
    expect(screen.getByRole('button', { name: 'Start private chat' })).toBeInTheDocument();
  });
  it('toggles the sidebar with its button', () => {
    render(<WorkspaceShell />);
    fireEvent.click(screen.getByRole('button', { name: 'Close sidebar' }));
    // The collapsed rail is still visible and focusable, so it must remain in
    // the accessibility tree: hiding it with aria-hidden while keeping its
    // buttons tabbable strands keyboard focus in content screen readers skip
    // (WCAG 4.1.2). A plain (non-hidden) role query must find it.
    const collapsedNav = screen.getByRole('navigation', { name: 'Threads' });
    expect(collapsedNav.parentElement).not.toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New thread' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }));
    expect(screen.getByRole('button', { name: 'Close sidebar' })).toBeInTheDocument();
  });
  it('switches models through the custom dropdown', async () => {
    render(<WorkspaceShell />);
    openMenu('Select model');
    fireEvent.click(await screen.findByRole('menuitem', { name: /Gemini 3.5 Flash-Lite/ }));
    expect(screen.getByRole('button', { name: 'Select model' })).toHaveTextContent(
      'Gemini 3.5 Flash-Lite',
    );
  });
  it('searches threads and selects a result with the keyboard', async () => {
    render(<WorkspaceShell />);
    fireEvent.click(screen.getByRole('button', { name: 'Search threads' }));
    const search = await screen.findByRole('combobox');
    fireEvent.change(search, { target: { value: 'mountains' } });
    expect(screen.getAllByRole('option')).toHaveLength(1);
    fireEvent.keyDown(search, { key: 'Enter' });
    // The brand owns the page's single h1; the active thread is an h2.
    expect(
      screen.getByRole('heading', { level: 2, name: 'Weekend in the mountains' }),
    ).toBeInTheDocument();
  });
  it('renames and deletes a thread', async () => {
    render(<WorkspaceShell />);
    openMenu('Options for Product launch roadmap');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    const input = await screen.findByLabelText('Thread title');
    fireEvent.change(input, { target: { value: 'A better roadmap' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { level: 2, name: 'A better roadmap' }),
      ).toBeInTheDocument(),
    );
    openMenu('Options for A better roadmap');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    expect(screen.queryByRole('button', { name: 'A better roadmap' })).not.toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 2, name: 'Start a new thread' }),
    ).toBeInTheDocument();
  });
  it('exposes exactly one h1, owned by the brand, for search engines', () => {
    const { container } = render(<WorkspaceShell />);
    const h1s = container.querySelectorAll('h1');
    expect(h1s).toHaveLength(1);
    expect(h1s[0]?.textContent?.trim()).toBe('Kavora AI');
  });
});
