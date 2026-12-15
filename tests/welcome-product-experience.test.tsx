// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { WelcomeShowcase } from '@/app/welcome/welcome-showcase';
import { LandingCodeDemo, TechnologyRail } from '@/app/welcome/welcome-details';

describe('welcome product examples', () => {
  it('labels the staged workflow and switches content', () => {
    render(<WelcomeShowcase />);
    expect(screen.getByText('Illustrative workflow · not a live execution')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Analyze' }));
    expect(screen.getByRole('button', { name: 'Analyze' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Analysis outline')).toBeInTheDocument();
    expect(screen.queryByText('Review summary')).not.toBeInTheDocument();
  });
  it('shows one static technology list', () => {
    render(<TechnologyRail />);
    expect(screen.getAllByText('GitHub')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Pause motion' })).not.toBeInTheDocument();
  });
  it('copies the source while the preview is selected', async () => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable:true, value:{writeText} });
    try {
      render(<LandingCodeDemo />);
      fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
      fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
      await waitFor(() => expect(screen.getByText('Copied')).toBeInTheDocument());
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining('<h1>Ready to launch</h1>'));
    } finally {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });
});
