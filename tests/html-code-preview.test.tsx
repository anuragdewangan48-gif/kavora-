// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MemoizedMarkdown } from '@/components/chat/MemoizedMarkdown';

describe('HTML code preview', () => {
  it('switches between code and an isolated iframe without stacking the views', async () => {
    const html = '<button>Last row</button><script>document.title = "preview";</script>';
    const { container } = render(<MemoizedMarkdown content={'```html\n' + html + '\n```'} />);
    const code = screen.getByRole('button', { name: 'Code' });
    const preview = screen.getByRole('button', { name: 'Preview' });
    expect(code).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTitle('HTML preview')).not.toBeInTheDocument();
    const raw = container.querySelector('pre code')?.textContent;
    expect(raw).toContain(html);

    fireEvent.click(preview);
    const frame = screen.getByTitle('HTML preview');
    expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
    expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(frame.getAttribute('srcdoc')).toContain("default-src 'none'");
    expect(frame.getAttribute('srcdoc')).toContain(html);
    expect(container.querySelector('pre')).toBeNull();
    expect(preview).toHaveAttribute('aria-pressed', 'true');

    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument());
      expect(writeText).toHaveBeenCalledWith(raw);
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }

    fireEvent.click(code);
    expect(screen.queryByTitle('HTML preview')).not.toBeInTheDocument();
    expect(container.querySelector('pre code')?.textContent).toBe(raw);
  });

  it('does not offer a preview for non-HTML code', () => {
    render(<MemoizedMarkdown content={'```python\nprint(42)\n```'} />);
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Preview' })).not.toBeInTheDocument();
  });
});
