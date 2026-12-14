import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  filesToAttachments,
  MAX_UPLOAD_BATCH_BYTES,
  planUploadBatches,
  uploadAttachments,
} from '@/features/attachments/client';
import { MAX_ATTACHMENT_BYTES, MAX_TOTAL_ATTACHMENT_BYTES } from '@/features/attachments/contracts';

afterEach(() => vi.restoreAllMocks());

describe('client attachment size validation', () => {
  it('rejects a file over 30 MB before FileReader performs Base64 conversion', async () => {
    expect(MAX_ATTACHMENT_BYTES).toBe(30_000_000);
    const file = new File([new Uint8Array(1)], 'large.txt', { type: 'text/plain' });
    Object.defineProperty(file, 'size', { value: MAX_ATTACHMENT_BYTES + 1 });
    const readAsDataURL = vi.spyOn(FileReader.prototype, 'readAsDataURL');

    await expect(filesToAttachments([file])).rejects.toThrow(
      'File too large. Kavora supports files up to 30 MB each.',
    );
    expect(readAsDataURL).not.toHaveBeenCalled();
  });

  it('rejects a combined selection over 90 MB before encoding any file', async () => {
    expect(MAX_TOTAL_ATTACHMENT_BYTES).toBe(90_000_000);
    const makeFile = (name: string, size: number) => {
      const file = new File([new Uint8Array(1)], name, { type: 'text/plain' });
      Object.defineProperty(file, 'size', { value: size });
      return file;
    };
    const files = [
      makeFile('one.txt', 30_000_000),
      makeFile('two.txt', 30_000_000),
      makeFile('three.txt', 30_000_000),
      makeFile('four.txt', 1),
    ];
    expect(files.reduce((total, file) => total + file.size, 0)).toBe(MAX_TOTAL_ATTACHMENT_BYTES + 1);
    const readAsDataURL = vi.spyOn(FileReader.prototype, 'readAsDataURL');

    await expect(uploadAttachments(files)).rejects.toThrow(
      'Attachments must total 90 MB or less.',
    );
    expect(readAsDataURL).not.toHaveBeenCalled();
  });

  it('splits a selection into request-sized Base64 batches', () => {
    const files = [
      new File([new Uint8Array(2 * 1024 * 1024)], 'one.txt', { type: 'text/plain' }),
      new File([new Uint8Array(2 * 1024 * 1024)], 'two.txt', { type: 'text/plain' }),
    ];

    expect(files.reduce((total, file) => total + file.size, 0)).toBe(4 * 1024 * 1024);
    // The legacy Base64 path pins a 3 MB request budget per batch so a batch
    // always fits under the 4 MiB request cap after Base64 expansion.
    expect(MAX_UPLOAD_BATCH_BYTES).toBe(3_000_000);
    expect(planUploadBatches(files)).toEqual([[files[0]], [files[1]]]);
  });
});
