// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { SharedStudioPreview } from '@/features/website-studio/components/SharedStudioPreview';
import { createDefaultProject } from '@/features/website-studio/fixtures';
import { encodeStudioShareToken } from '@/features/website-studio/share';

afterEach(() => { window.location.hash = ''; });

describe('shared Studio preview route', () => {
  it('decodes a fragment project into an isolated read-only preview', async () => {
    const project = createDefaultProject();
    window.location.hash = `site=${encodeStudioShareToken(project)}`;
    render(<SharedStudioPreview nonce="share-nonce" />);
    const frame = await screen.findByTitle('North & Form isolated website preview');
    expect(frame).toHaveAttribute('sandbox', '');
    expect(frame.getAttribute('srcdoc')).not.toContain('share-nonce');
    expect(frame.getAttribute('srcdoc')).not.toContain('kavora-studio-select');
    expect(screen.getByText('Not a public deployment')).toBeInTheDocument();
  });

  it('shows an honest error for a malformed fragment', async () => {
    window.location.hash = 'site=not-a-valid-token';
    render(<SharedStudioPreview />);
    expect(await screen.findByText('Preview link unavailable')).toBeInTheDocument();
  });
});
