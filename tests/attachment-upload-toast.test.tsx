import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AttachmentTray } from '@/components/chat/AttachmentTray';

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

import { toast } from 'sonner';

const toastError = vi.mocked(toast.error);

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('oversized attachment feedback', () => {
  it('shows the exact 30 MB limit toast for a file one byte over the per-file limit', async () => {
    render(<AttachmentTray attachments={[]} onChange={vi.fn()} />);
    const file = new File([new Uint8Array(1)], 'large.txt', { type: 'text/plain' });
    Object.defineProperty(file, 'size', { value: 30_000_001 });

    fireEvent.change(screen.getByLabelText('Choose photos and files'), {
      target: { files: [file] },
    });

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        'File too large. Kavora supports files up to 30 MB each.',
      ),
    );
    expect(screen.queryByText('large.txt')).not.toBeInTheDocument();
  });
});

describe('file picker open signal', () => {
  it('does not reopen the native picker when streaming disables and re-enables the tray', () => {
    const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    const props = {
      attachments: [],
      onChange: vi.fn(),
      openSignal: 1,
    };
    const { rerender } = render(<AttachmentTray {...props} disabled={false} />);

    expect(click).toHaveBeenCalledTimes(1);
    rerender(<AttachmentTray {...props} disabled />);
    rerender(<AttachmentTray {...props} disabled={false} />);

    expect(click).toHaveBeenCalledTimes(1);
  });
});

describe('photo counter and the 11th photo', () => {
  it('shows N / 10 photos and refuses the 11th photo with feedback, keeping the rest', async () => {
    vi.stubGlobal('XMLHttpRequest', class {
      upload = { onprogress: null };
      status = 503;
      responseText = JSON.stringify({ error: { message: 'Photo storage is not configured.' } });
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      abort() {}
      send() {
        setTimeout(() => this.onload?.(), 0);
      }
    });
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () =>
        Response.json(
          { error: { code: 'STORAGE_UNAVAILABLE', message: 'Photo storage is not configured.' } },
          { status: 503 },
        ),
      ),
    );
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: () => 'blob:test-preview',
      revokeObjectURL: () => {},
    });

    render(<AttachmentTray attachments={[]} onChange={vi.fn()} />);
    const input = screen.getByLabelText('Choose photos and files');
    expect(screen.queryByTestId('attachment-counts')).not.toBeInTheDocument();

    const ten = Array.from(
      { length: 10 },
      (_, index) => new File([new Uint8Array(16)], `photo-${index}.jpg`, { type: 'image/jpeg' }),
    );
    fireEvent.change(input, { target: { files: ten } });
    await waitFor(() =>
      expect(screen.getByTestId('attachment-counts')).toHaveTextContent('10 / 10 photos'),
    );
    expect(screen.getByTestId('attachment-counts')).toHaveTextContent('10 / 12 files');

    const eleventh = new File([new Uint8Array(16)], 'photo-11.jpg', { type: 'image/jpeg' });
    fireEvent.change(input, { target: { files: [eleventh] } });
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        'You can attach up to 10 photos per message. photo-11.jpg was not added.',
      ),
    );
    expect(screen.getByTestId('attachment-counts')).toHaveTextContent('10 / 10 photos');
    expect(screen.queryByText('photo-11.jpg')).not.toBeInTheDocument();
    expect(screen.getByText('photo-0.jpg')).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it('accepts a mixture of 10 photos and 2 documents', async () => {
    vi.stubGlobal('XMLHttpRequest', class {
      upload = { onprogress: null };
      status = 200;
      responseText = JSON.stringify({ attachments: [] });
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      abort() {}
      send() {
        setTimeout(() => this.onload?.(), 0);
      }
    });
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () =>
        Response.json({ error: { code: 'STORAGE_UNAVAILABLE', message: 'unavailable' } }, { status: 503 }),
      ),
    );
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: () => 'blob:test-preview',
      revokeObjectURL: () => {},
    });
    const twelve = [
      ...Array.from({ length: 10 }, (_, index) => new File([new Uint8Array(16)], `p-${index}.jpg`, { type: 'image/jpeg' })),
      new File([new Uint8Array(16)], 'notes.md', { type: 'text/markdown' }),
      new File([new Uint8Array(16)], 'report.pdf', { type: 'application/pdf' }),
    ];
    render(<AttachmentTray attachments={[]} onChange={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Choose photos and files'), { target: { files: twelve } });
    await waitFor(() =>
      expect(screen.getByTestId('attachment-counts')).toHaveTextContent('12 / 12 files'),
    );
    expect(screen.getByTestId('attachment-counts')).toHaveTextContent('10 / 10 photos');
    expect(toastError).not.toHaveBeenCalledWith(expect.stringContaining('Attach up to'));
    vi.unstubAllGlobals();
  });
});
