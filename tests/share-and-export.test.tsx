import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceShell } from '@/components/layout/WorkspaceShell';

const downloadTextFile = vi.fn();
vi.mock('@/lib/session-io', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/session-io')>();
  return {
    ...actual,
    downloadTextFile: (...args: Parameters<typeof actual.downloadTextFile>) =>
      downloadTextFile(...args),
  };
});

beforeEach(() => {
  localStorage.clear();
  downloadTextFile.mockClear();
  (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mockClear();
});

beforeAll(() => {
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
    configurable: true,
  });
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

describe('thread share and export', () => {
  it('copies a share link from the thread menu', async () => {
    render(<WorkspaceShell />);
    openMenu('Options for Product launch roadmap');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy share link' }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalled());
    const link = (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(link).toMatch(/\/share#t=[A-Za-z0-9_-]+$/);
  });

  it('downloads a Markdown export from the thread menu', async () => {
    render(<WorkspaceShell />);
    openMenu('Options for Product launch roadmap');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Export as Markdown' }));
    expect(downloadTextFile).toHaveBeenCalledTimes(1);
    const [filename, content, mimeType] = downloadTextFile.mock.calls[0] as [
      string,
      string,
      string,
    ];
    expect(filename).toMatch(/\.md$/);
    expect(mimeType).toContain('text/markdown');
    expect(content).toContain('# Product launch roadmap');
    expect(content).toContain('## User');
  });

  it('exports the active thread from the command palette', async () => {
    render(<WorkspaceShell />);
    fireEvent.click(screen.getByRole('button', { name: 'Open quick search' }));
    const search = await screen.findByRole('combobox');
    fireEvent.change(search, { target: { value: 'Export thread' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(downloadTextFile).toHaveBeenCalledTimes(1);
  });

  it('does not intercept browser history keys', () => {
    render(<WorkspaceShell />);
    expect(fireEvent.keyDown(window, { key: 'ArrowDown', altKey: true })).toBe(true);
    expect(
      screen.getByRole('heading', { level: 2, name: 'Product launch roadmap' }),
    ).toBeInTheDocument();
  });
});
