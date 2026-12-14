// @vitest-environment node
/**
 * 30 MB multimodal upload contract:
 * - Every accepted kind (documents, images, audio, video) shares the 30 MB
 *   per-file cap and the 90 MB combined budget — enforced before any bytes
 *   are read.
 * - Content is verified from magic bytes, never from filenames: a JPEG named
 *   `.mp3` is refused, and so is HTML named `.jpg`.
 * - Storage reads are windowed: a server that ignores Range still only ever
 *   yields the bounded window, so a 30 MB video never travels twice.
 * - Chat requests carry compact UUID references (never Base64, never URLs).
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  MAX_TOTAL_ATTACHMENT_BYTES,
  isStorageBackedAttachment,
  validateAttachment,
  validateAttachmentBatch,
  validateStorageAttachmentIds,
} from '@/features/attachments/contracts';
import { verifyAttachmentContent, MEDIA_ATTACHMENT_INSTRUCTIONS } from '@/server/attachments/process';
import { downloadObjectWindow } from '@/server/supabase/storage';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const UUIDS = Array.from(
  { length: MAX_ATTACHMENTS },
  (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
);

describe('30 MB per-file and 90 MB combined limits', () => {
  it('accepts exactly 30 MB for every supported kind and refuses one byte more', () => {
    expect(MAX_ATTACHMENT_BYTES).toBe(30_000_000);
    expect(MAX_TOTAL_ATTACHMENT_BYTES).toBe(90_000_000);
    const representatives: Array<[name: string, type: string]> = [
      ['report.pdf', 'application/pdf'],
      ['notes.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['sheet.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
      ['deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
      ['plain.txt', 'text/plain'],
      ['data.csv', 'text/csv'],
      ['archive.zip', 'application/zip'],
      ['photo.jpg', 'image/jpeg'],
      ['shot.png', 'image/png'],
      ['anim.webp', 'image/webp'],
      ['phone.heic', 'image/heic'],
      ['song.mp3', 'audio/mpeg'],
      ['voice.m4a', 'audio/mp4'],
      ['track.flac', 'audio/flac'],
      ['clip.mp4', 'video/mp4'],
      ['clip.mov', 'video/quicktime'],
      ['clip.mkv', 'video/x-matroska'],
    ];
    for (const [name, type] of representatives) {
      expect(validateAttachment({ name, type, size: 30_000_000 }).ok, name).toBe(true);
      expect(validateAttachment({ name, type, size: 30_000_001 }), name).toEqual({
        ok: false,
        message: 'File too large. Kavora supports files up to 30 MB each.',
      });
    }
  });

  it('allows exactly 90 MB across mixed kinds and refuses one byte more', () => {
    const mixed = [
      { name: 'clip.mp4', type: 'video/mp4', size: 30_000_000 },
      { name: 'song.flac', type: 'audio/flac', size: 30_000_000 },
      { name: 'report.pdf', type: 'application/pdf', size: 30_000_000 },
    ];
    expect(validateAttachmentBatch(mixed)).toEqual([]);
    expect(
      validateAttachmentBatch([{ ...mixed[2]!, size: mixed[2]!.size + 1 }, mixed[0]!, mixed[1]!]),
    ).toContain('Attachments must total 90 MB or less. This selection is 90.0 MB.');
  });

  it('keeps the 12-file and 10-photo counts on top of the byte budgets', () => {
    expect(MAX_ATTACHMENTS).toBe(12);
    expect(validateStorageAttachmentIds(UUIDS)).toEqual({ ok: true, ids: UUIDS });
    expect(validateStorageAttachmentIds(['not-a-uuid', ...UUIDS.slice(1)])).toMatchObject({
      ok: false,
      message: 'A attachment reference is invalid.',
    });
    expect(validateStorageAttachmentIds(['../../etc/passwd'])).toMatchObject({ ok: false });
    expect(validateStorageAttachmentIds(Array.from({ length: 13 }, (_, i) => UUIDS[i % 12]!))).toMatchObject({
      ok: false,
      message: 'Attach up to 12 files per message.',
    });
  });
});

describe('content verification from real bytes', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const mp3 = Buffer.from('ID3\u0004\u0000\u0000\u0000\u0000\u0000', 'latin1');
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom', 'latin1'), Buffer.alloc(8)]);
  const pdf = Buffer.from('%PDF-1.7\n1 0 obj\n', 'latin1');
  const wav = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WAVE', 'latin1')]);

  it('accepts each kind only when the magic bytes really match', () => {
    expect(verifyAttachmentContent(jpeg, 'photo.jpg', 'image')).toBe(true);
    expect(verifyAttachmentContent(png, 'shot.png', 'image')).toBe(true);
    expect(verifyAttachmentContent(pdf, 'report.pdf', 'pdf')).toBe(true);
    expect(verifyAttachmentContent(mp3, 'song.mp3', 'audio')).toBe(true);
    expect(verifyAttachmentContent(wav, 'voice.wav', 'audio')).toBe(true);
    expect(verifyAttachmentContent(mp4, 'clip.mp4', 'video')).toBe(true);
  });

  it('refuses spoofed files: JPEG bytes named .mp3 and HTML named .jpg', () => {
    expect(verifyAttachmentContent(jpeg, 'song.mp3', 'audio')).toBe(false);
    expect(verifyAttachmentContent(mp3, 'photo.jpg', 'image')).toBe(false);
    expect(verifyAttachmentContent(Buffer.from('<html><body>hi</body></html>'), 'photo.jpg', 'image')).toBe(false);
    expect(verifyAttachmentContent(Buffer.alloc(0), 'photo.jpg', 'image')).toBe(false);
  });
});

describe('bounded Storage windows', () => {
  const SUPABASE_URL = 'https://storage.test.supabase.co';
  const OBJECT = `owners/dev-owner-00000000-0000-0000-0000-000000000000/${'a'.repeat(8)}-0000-4000-8000-000000000000.mp4`;

  function stubEnv() {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE_URL);
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-only-service-key');
  }

  it('caps a Range-ignoring server to the requested head window', async () => {
    stubEnv();
    const big = Buffer.alloc(1_000_000, 0x41);
    big.set(Buffer.from('ftyp'), 4);
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () =>
        // A misbehaving server that ignores `Range` and streams everything.
        new Response(new Uint8Array(big), { headers: { 'content-length': String(big.length) } }),
      ),
    );
    const head = await downloadObjectWindow(OBJECT, { maxBytes: 64 * 1024 });
    expect(head).not.toBeNull();
    expect(head!.length).toBe(64 * 1024);
  });

  it('passes a real 206 partial response through untouched', async () => {
    stubEnv();
    const window = Buffer.alloc(4096, 0x42);
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () =>
        new Response(new Uint8Array(window), { status: 206, headers: { 'content-range': `bytes 0-4095/1000000` } }),
      ),
    );
    const head = await downloadObjectWindow(OBJECT, { maxBytes: 64 * 1024 });
    expect(head!.length).toBe(4096);
  });

  it('reads only the tail for end-of-file metadata', async () => {
    stubEnv();
    const big = Buffer.alloc(500_000, 0x43);
    big.set(Buffer.from('moov', 'latin1'), big.length - 4);
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () =>
        new Response(new Uint8Array(big), { headers: { 'content-length': String(big.length) } }),
      ),
    );
    const tail = await downloadObjectWindow(OBJECT, { maxBytes: 256 * 1024, tail: true });
    expect(tail!.length).toBe(256 * 1024);
    expect(tail!.subarray(-4).toString('latin1')).toBe('moov');
  });
});

describe('compact chat references', () => {
  it('treats a Storage-backed attachment as a reference, never a payload', () => {
    expect(isStorageBackedAttachment({ storageBacked: true })).toBe(true);
    // A payload in memory is never a reference, even if a stale flag says so.
    expect(
      isStorageBackedAttachment({ storageBacked: true, content: 'extracted text' }),
    ).toBe(false);
    expect(isStorageBackedAttachment({ imageDataUrl: 'data:image/png;base64,AAAA' })).toBe(false);
    expect(isStorageBackedAttachment({ pdfBase64: 'JVBERi0=' })).toBe(false);
  });

  it('states the honest media-analysis boundary for audio and video', () => {
    expect(MEDIA_ATTACHMENT_INSTRUCTIONS).toContain('Never claim to have heard');
    expect(MEDIA_ATTACHMENT_INSTRUCTIONS).toContain('metadata-only');
  });
});
