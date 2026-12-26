// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { StudioPreview } from '@/features/website-studio/components/StudioPreview';
import { createDefaultProject } from '@/features/website-studio/fixtures';

describe('Studio preview message boundary', () => {
  it('accepts selections only from its own frame and validates computed styles', async () => {
    const onSelect = vi.fn();
    render(<StudioPreview project={createDefaultProject()} device="desktop" editing onSelect={onSelect} />);
    const frame = screen.getByTitle('North & Form isolated website preview') as HTMLIFrameElement;
    const event = new MessageEvent('message', {
      source: frame.contentWindow,
      data: {
        type: 'kavora-studio-select',
        id: 'hero-title',
        styles: { color: 'red; background-image: url(secret)', fontSize: '72px' },
      },
    });
    window.dispatchEvent(event);
    await waitFor(() => expect(onSelect).toHaveBeenCalledTimes(1));
    const selection = onSelect.mock.calls[0]?.[0] as { id: string; styles: { color: string; fontSize: string } };
    expect(selection.id).toBe('hero-title');
    expect(selection.styles.fontSize).toBe('72px');
    expect(selection.styles.color).not.toContain('secret');

    window.dispatchEvent(new MessageEvent('message', {
      source: null,
      data: { type: 'kavora-studio-select', id: 'hero-title' },
    }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});
