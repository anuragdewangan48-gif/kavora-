// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { StudioWorkspace } from '@/features/website-studio/components/StudioWorkspace';
import { STUDIO_STORAGE_KEY } from '@/features/website-studio/model';

beforeEach(() => localStorage.clear());

async function openStudio() {
  render(<StudioWorkspace nonce="test-nonce" />);
  await waitFor(() => expect(screen.queryByText('Opening Website Studio…')).not.toBeInTheDocument());
}

function desktopModes() {
  return within(document.querySelector('.studio-mode-switch') as HTMLElement);
}
function mobileNavigation() {
  return within(document.querySelector('.studio-mobile-nav') as HTMLElement);
}

describe('Website Studio workspace', () => {
  it('loads an isolated preview and synchronizes code edits back into it', async () => {
    await openStudio();
    const frame = screen.getByTitle('North & Form isolated website preview');
    expect(frame).toHaveAttribute('sandbox', '');
    expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(frame.getAttribute('srcdoc')).toContain("default-src 'none'");
    expect(frame.getAttribute('srcdoc')).not.toContain('kavora-studio-select');
    expect(frame.getAttribute('srcdoc')).not.toContain('nonce="test-nonce"');
    fireEvent.click(desktopModes().getByRole('button', { name: 'Visual Edit' }));
    const editingFrame = screen.getByTitle('North & Form isolated website preview');
    expect(editingFrame).toHaveAttribute('sandbox', 'allow-scripts');
    expect(editingFrame.getAttribute('srcdoc')).toContain('nonce="test-nonce"');
    fireEvent.click(desktopModes().getByRole('button', { name: 'Preview' }));

    fireEvent.click(desktopModes().getByRole('button', { name: 'Code' }));
    const editor = screen.getByRole('textbox', { name: 'Code for index.html' });
    fireEvent.change(editor, { target: { value: '<!doctype html><html><body><h1 data-studio-id="hero-title">Synchronized</h1></body></html>' } });
    expect((editor as HTMLTextAreaElement).value).toContain('Synchronized');
    fireEvent.click(desktopModes().getByRole('button', { name: 'Preview' }));
    expect(screen.getByTitle('North & Form isolated website preview').getAttribute('srcdoc')).toContain('Synchronized');
    await waitFor(() => expect(localStorage.getItem(STUDIO_STORAGE_KEY)).toContain('Synchronized'));
  });

  it('runs project JavaScript only after the Scripts toggle is switched on', async () => {
    await openStudio();
    // Default preview stays strict: no scripts, empty sandbox, no unsafe-inline.
    const strict = screen.getByTitle('North & Form isolated website preview');
    expect(strict).toHaveAttribute('sandbox', '');
    expect(strict.getAttribute('srcdoc')).toContain("script-src 'none'");
    expect(strict.getAttribute('srcdoc')).not.toContain('kavora-studio-select');

    fireEvent.click(screen.getByRole('button', { name: 'Scripts off' }));

    const live = screen.getByTitle('North & Form interactive website preview');
    expect(live).toHaveAttribute('sandbox', 'allow-scripts');
    expect(live.getAttribute('srcdoc')).toContain("script-src 'unsafe-inline'");
    expect(live.getAttribute('srcdoc')).toContain("connect-src 'none'");
    expect(live.getAttribute('srcdoc')).not.toContain('kavora-studio-select');
    expect(screen.getByRole('button', { name: 'Scripts on' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Scripts on' }));
    expect(screen.getByTitle('North & Form isolated website preview')).toHaveAttribute('sandbox', '');
  });

  it('uses dedicated mobile destinations and exposes project sharing', async () => {
    await openStudio();
    fireEvent.click(screen.getByRole('button', { name: 'Chat' }));
    expect(document.querySelector('.studio-workspace')).toHaveAttribute('data-mobile-panel', 'chat');
    fireEvent.click(mobileNavigation().getByRole('button', { name: 'Code' }));
    expect(screen.getByRole('textbox', { name: 'Code for index.html' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    await waitFor(() => expect((screen.getByLabelText('Preview link') as HTMLInputElement).value).toContain('/studio/share#site='));
  });

  it('restores a saved version and leaves an undo path', async () => {
    await openStudio();
    fireEvent.click(desktopModes().getByRole('button', { name: 'Code' }));
    const editor = screen.getByRole('textbox', { name: 'Code for index.html' });
    fireEvent.change(editor, { target: { value: '<!doctype html><html><body><h1>Changed</h1></body></html>' } });
    fireEvent.click(screen.getByRole('button', { name: 'Version history' }));
    const restoreButtons = await screen.findAllByRole('button', { name: 'Restore' });
    fireEvent.click(restoreButtons.at(-1)!);
    await waitFor(() => expect(screen.queryByText('Version history')).not.toBeInTheDocument());
    fireEvent.click(desktopModes().getByRole('button', { name: 'Preview' }));
    expect(screen.getByTitle('North & Form isolated website preview').getAttribute('srcdoc')).toContain('Spaces with');
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled();
  });
});
