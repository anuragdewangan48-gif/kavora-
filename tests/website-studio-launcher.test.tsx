import { fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceShell } from '@/components/layout/WorkspaceShell';
import { WebsiteStudioLauncher } from '@/features/website-studio/components/WebsiteStudioLauncher';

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

describe('Website Studio launcher', () => {
  it('is a compact, clearly labelled link to the website builder', () => {
    render(<WebsiteStudioLauncher />);

    const link = screen.getByRole('link', { name: 'Build a website — open Website Studio' });
    expect(link).toHaveAttribute('href', '/studio');
    expect(link).toHaveClass('website-studio-launcher');
    expect(link).toHaveTextContent('Build a website');
    expect(link.querySelector('.website-studio-launcher-description')).toBeNull();
    expect(link.querySelector('.website-studio-logo')).toBeInTheDocument();
    expect(link.querySelectorAll('svg')).toHaveLength(1);
  });

  it('is available from the empty Kavora welcome screen', async () => {
    render(<WorkspaceShell />);
    fireEvent.click(screen.getAllByRole('button', { name: /New thread/ })[0]);

    const link = await screen.findByRole('link', {
      name: 'Build a website — open Website Studio',
    });
    expect(link).toHaveAttribute('href', '/studio');
    expect(screen.getByRole('heading', { name: 'What are you working on?' })).toBeInTheDocument();
    expect(document.querySelector('.website-studio-welcome-logo')).not.toBeInTheDocument();
  });
});
