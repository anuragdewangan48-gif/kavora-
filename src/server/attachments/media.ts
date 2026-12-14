/**
 * Bounded audio/video metadata parsing.
 *
 * These parsers work on a head window (and, for containers that keep their
 * index at the end, a tail window) of at most `MEDIA_METADATA_WINDOW_BYTES`
 * each. They never buffer a whole 30 MB file, never throw, and never invent a
 * value they could not actually read: every field is optional and absent when
 * the bytes did not contain it.
 *
 * They exist so Kavora can describe an audio or video attachment honestly —
 * container, duration, dimensions, tags — without claiming any content was
 * heard or watched.
 */
import { MAX_EXTRACTED_TEXT_CHARS, MEDIA_METADATA_WINDOW_BYTES } from '@/features/attachments/contracts';
import { transcriptionFailureNote, type TranscribeFailure } from './transcribe';

export type MediaMetadata = {
  container?: string;
  durationSeconds?: number;
  width?: number;
  height?: number;
  sampleRate?: number;
  channels?: number;
  bitrateKbps?: number;
  tags?: { title?: string; artist?: string; album?: string };
};

function clampInt(value: number | undefined, min: number, max: number): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const rounded = Math.round(value);
  return rounded >= min && rounded <= max ? rounded : undefined;
}

function clampDuration(seconds: number | undefined): number | undefined {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  // Ten hours is far beyond any reasonable attachment; bigger means a parse bug.
  return seconds <= 36_000 ? Math.round(seconds * 100) / 100 : undefined;
}

/** `mm:ss` (or `h:mm:ss`) label for a duration; empty string when unknown. */
export function formatDuration(seconds: number | undefined): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
    : `${minutes}:${String(secs).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// MP3
// ---------------------------------------------------------------------------

const MPEG_BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG_BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MPEG_SAMPLE_RATES = [
  [44100, 48000, 32000],
  [22050, 24000, 16000],
  [11025, 12000, 8000],
];

function readSyncSafe(bytes: Buffer, offset: number): number {
  if (offset + 4 > bytes.length) return -1;
  return (
    ((bytes[offset]! & 0x7f) << 21) |
    ((bytes[offset + 1]! & 0x7f) << 14) |
    ((bytes[offset + 2]! & 0x7f) << 7) |
    (bytes[offset + 3]! & 0x7f)
  );
}

function parseId3Tags(head: Buffer): { skip: number; truncated?: boolean; tags?: MediaMetadata['tags'] } {
  if (head.length < 10 || head.subarray(0, 3).toString('latin1') !== 'ID3') return { skip: 0 };
  const version = head[3]!;
  const size = readSyncSafe(head, 6);
  // A tag larger than the bounded window means the first frame header is not
  // visible: report the container honestly instead of scanning art for syncs.
  if (size <= 0 || size + 10 > head.length || size + 10 > MEDIA_METADATA_WINDOW_BYTES) {
    return { skip: 0, truncated: true };
  }
  const end = Math.min(head.length, size + 10);
  const tags: NonNullable<MediaMetadata['tags']> = {};
  let offset = 10;
  // v2.3 uses syncsafe frame sizes too; v2.4 fixed that. Both are close enough
  // for a bounded text-tag read, and a bad offset simply stops the scan.
  while (offset + 10 <= end) {
    const id = head.subarray(offset, offset + 4).toString('latin1');
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const frameSize =
      version >= 4 ? readSyncSafe(head, offset + 4) : head.readUInt32BE(offset + 4);
    if (!Number.isFinite(frameSize) || frameSize <= 0 || frameSize > 4096) break;
    const dataStart = offset + 10;
    if (dataStart + frameSize > end) break;
    if (id === 'TIT2' || id === 'TPE1' || id === 'TALB') {
      const data = head.subarray(dataStart + 1, dataStart + frameSize); // skip encoding byte
      const text = data.toString('utf8').replace(/\0+$/g, '').trim().slice(0, 200);
      if (text) {
        if (id === 'TIT2') tags.title = text;
        if (id === 'TPE1') tags.artist = text;
        if (id === 'TALB') tags.album = text;
      }
    }
    offset = dataStart + frameSize;
  }
  return { skip: size + 10, ...(Object.keys(tags).length ? { tags } : {}) };
}

function parseMp3(head: Buffer, totalBytes: number): MediaMetadata {
  const { skip, truncated, tags } = parseId3Tags(head);
  if (truncated) return { container: 'mp3', ...(tags ? { tags } : {}) };
  let offset = skip;
  while (offset + 4 <= head.length) {
    if (head[offset] === 0xff && (head[offset + 1]! & 0xe0) === 0xe0) break;
    offset += 1;
  }
  if (offset + 4 > head.length) return { container: 'mp3', ...(tags ? { tags } : {}) };
  const b1 = head[offset + 1]!;
  const b2 = head[offset + 2]!;
  const versionBits = (b1 >> 3) & 0x03; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
  const bitrateIndex = (b2 >> 4) & 0x0f;
  const sampleRateIndex = (b2 >> 2) & 0x03;
  if (versionBits === 1 || sampleRateIndex === 3) return { container: 'mp3', ...(tags ? { tags } : {}) };
  const mpegVersion = versionBits === 3 ? 0 : versionBits === 2 ? 1 : 2; // row in tables
  const sampleRate = MPEG_SAMPLE_RATES[mpegVersion]![sampleRateIndex]!;
  const bitrateKbps =
    mpegVersion === 0 ? MPEG_BITRATES_V1_L3[bitrateIndex]! : MPEG_BITRATES_V2_L3[bitrateIndex]!;
  const metadata: MediaMetadata = { container: 'mp3', sampleRate, ...(tags ? { tags } : {}) };
  // Xing/Info VBR header sits after the side info of the first frame.
  const sideInfo = mpegVersion === 0 ? (b1 & 0x06) === 0x00 ? 36 : 21 : (b1 & 0x06) === 0x00 ? 17 : 9;
  const xingOffset = offset + 4 + sideInfo;
  if (xingOffset + 12 <= head.length) {
    const marker = head.subarray(xingOffset, xingOffset + 4).toString('latin1');
    if (marker === 'Xing' || marker === 'Info') {
      const frames = head.readUInt32BE(xingOffset + 4);
      if (frames > 0) {
        const samplesPerFrame = mpegVersion === 0 ? 1152 : 576;
        metadata.durationSeconds = clampDuration((frames * samplesPerFrame) / sampleRate);
        if (bitrateKbps) metadata.bitrateKbps = bitrateKbps;
        return metadata;
      }
    }
  }
  if (bitrateKbps > 0) {
    const audioBytes = Math.max(0, totalBytes - skip);
    metadata.durationSeconds = clampDuration((audioBytes * 8) / (bitrateKbps * 1000));
    metadata.bitrateKbps = bitrateKbps;
  }
  return metadata;
}

// ---------------------------------------------------------------------------
// WAV / FLAC / OGG
// ---------------------------------------------------------------------------

function parseWav(head: Buffer): MediaMetadata {
  if (head.length < 44) return { container: 'wav' };
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let byteRate = 0;
  let dataBytes = 0;
  while (offset + 8 <= head.length) {
    const id = head.subarray(offset, offset + 4).toString('latin1');
    const size = head.readUInt32LE(offset + 4);
    if (id === 'fmt ' && offset + 8 + 16 <= head.length) {
      channels = head.readUInt16LE(offset + 10);
      sampleRate = head.readUInt32LE(offset + 12);
      byteRate = head.readUInt32LE(offset + 16);
    } else if (id === 'data') {
      dataBytes = size;
      break;
    }
    offset += 8 + size + (size % 2);
  }
  const metadata: MediaMetadata = { container: 'wav' };
  if (sampleRate > 0) metadata.sampleRate = sampleRate;
  if (channels > 0 && channels <= 32) metadata.channels = channels;
  if (byteRate > 0) {
    metadata.bitrateKbps = clampInt((byteRate * 8) / 1000, 1, 100_000);
    if (dataBytes > 0) metadata.durationSeconds = clampDuration(dataBytes / byteRate);
  }
  return metadata;
}

function parseFlac(head: Buffer): MediaMetadata {
  // 'fLaC' + one metadata-block header (4 B) + STREAMINFO (34 B)
  if (head.length < 42 || head.subarray(0, 4).toString('latin1') !== 'fLaC') return { container: 'flac' };
  const info = head.subarray(8, 42);
  const sampleRate = (info.readUIntBE(10, 3) >> 4) & 0xfffff;
  const channels = ((info.readUInt8(12) >> 1) & 0x07) + 1;
  const totalSamples = (info.readUIntBE(13, 3) & 0x0f) * 2 ** 32 + info.readUInt32BE(16);
  const metadata: MediaMetadata = { container: 'flac' };
  if (sampleRate > 0) metadata.sampleRate = sampleRate;
  if (channels <= 32) metadata.channels = channels;
  if (totalSamples > 0 && sampleRate > 0) metadata.durationSeconds = clampDuration(totalSamples / sampleRate);
  return metadata;
}

function parseOgg(head: Buffer): MediaMetadata {
  if (head.length < 58 || head.subarray(0, 4).toString('latin1') !== 'OggS') return { container: 'ogg' };
  const segmentCount = head[26]!;
  const payloadStart = 27 + segmentCount;
  const codec = head.subarray(payloadStart, payloadStart + 8).toString('latin1');
  const metadata: MediaMetadata = { container: 'ogg' };
  if (codec.startsWith('\x01vorbis')) {
    metadata.channels = head[payloadStart + 11];
    metadata.sampleRate = head.readUInt32LE(payloadStart + 12);
  } else if (codec.startsWith('OpusHead')) {
    metadata.channels = head[payloadStart + 9];
    // Opus always decodes at 48 kHz; the granule position needs the tail page.
    metadata.sampleRate = 48_000;
  }
  if (metadata.sampleRate && metadata.sampleRate > 0 && head.length > payloadStart) {
    // Best effort: granule of the first page only counts partial audio, so
    // duration is left unset rather than reported wrong.
    delete metadata.durationSeconds;
  }
  return metadata;
}

// ---------------------------------------------------------------------------
// ISO-BMFF (MP4 / MOV / M4A)
// ---------------------------------------------------------------------------

function walkIsoBmff(buffer: Buffer, visit: (type: string, payload: Buffer) => void, start = 0, end = buffer.length): void {
  let offset = start;
  while (offset + 8 <= end) {
    const size = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString('latin1');
    if (!/^[ -~]{4}$/.test(type)) return;
    let headerSize = 8;
    let payloadSize = size - 8;
    if (size === 1) {
      // 64-bit size; read the high/low pair (low bits are enough for our windows).
      if (offset + 16 > end) return;
      const high = buffer.readUInt32BE(offset + 8);
      const low = buffer.readUInt32BE(offset + 12);
      payloadSize = (high * 2 ** 32 + low) - 16;
      headerSize = 16;
    } else if (size === 0) {
      payloadSize = end - offset - 8;
    }
    if (payloadSize < 0 || offset + headerSize + payloadSize > end + 8) return;
    const payloadEnd = Math.min(end, offset + headerSize + payloadSize);
    visit(type, buffer.subarray(offset + headerSize, payloadEnd));
    if (size === 0) return;
    offset += headerSize + payloadSize;
  }
}

function parseIsoBuffer(buffer: Buffer, metadata: MediaMetadata): void {
  walkIsoBmff(buffer, (type, payload) => {
    if (type === 'ftyp' && !metadata.container) {
      metadata.container = payload.subarray(0, 4).toString('latin1').trim() || 'mp4';
    } else if (type === 'moov') {
      walkIsoBmff(payload, (childType, child) => {
        if (childType === 'mvhd' && child.length >= 16) {
          const version = child[0]!;
          const timescale =
            version === 1 && child.length >= 28 ? child.readUInt32BE(20) : child.readUInt32BE(12);
          const duration =
            version === 1 && child.length >= 32
              ? child.readUInt32BE(24) * 2 ** 32 + child.readUInt32BE(28)
              : child.readUInt32BE(16);
          if (timescale > 0 && duration > 0) {
            metadata.durationSeconds = clampDuration(duration / timescale);
          }
        } else if (childType === 'trak') {
          walkIsoBmff(child, (trakType, trak) => {
            if (trakType !== 'tkhd' || trak.length < 84) return;
            const version = trak[0]!;
            const widthOffset = version === 1 ? 88 : 76;
            if (trak.length < widthOffset + 8) return;
            const width = trak.readUInt32BE(widthOffset) / 65536;
            const height = trak.readUInt32BE(widthOffset + 4) / 65536;
            const w = clampInt(width, 1, 16_384);
            const h = clampInt(height, 1, 16_384);
            if (w && h) {
              metadata.width = w;
              metadata.height = h;
            }
          });
        }
      });
    }
  });
}

// ---------------------------------------------------------------------------
// EBML (WebM / MKV)
// ---------------------------------------------------------------------------

function readEbmlVint(buffer: Buffer, offset: number): { value: number; length: number; allOnes: boolean } | null {
  if (offset >= buffer.length) return null;
  const first = buffer[offset]!;
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || offset + length > buffer.length) return null;
  let value = first & (mask - 1);
  let allOnes = (first & (mask - 1)) === mask - 1;
  for (let index = 1; index < length; index += 1) {
    const byte = buffer[offset + index]!;
    value = value * 256 + byte;
    if (byte !== 0xff) allOnes = false;
  }
  return { value, length, allOnes };
}

const EBML_MASTER_IDS = new Set([
  0x18538067, // Segment
  0x1549a966, // Info
  0x1654ae6b, // Tracks
  0xae, // TrackEntry
  0xe0, // Video
  0xe1, // Audio
]);

function walkEbml(
  buffer: Buffer,
  start: number,
  end: number,
  visit: (id: number, payload: Buffer, unknownSize: boolean) => void,
  depth = 0,
): void {
  if (depth > 6) return;
  let offset = start;
  while (offset < end) {
    const idRead = readEbmlVint(buffer, offset);
    if (!idRead) return;
    const id = idRead.value;
    const sizeRead = readEbmlVint(buffer, offset + idRead.length);
    if (!sizeRead) return;
    const payloadStart = offset + idRead.length + sizeRead.length;
    const unknownSize = sizeRead.allOnes;
    const payloadEnd = unknownSize ? end : Math.min(end, payloadStart + sizeRead.value);
    if (payloadEnd < payloadStart || payloadStart > end) return;
    visit(id, buffer.subarray(payloadStart, payloadEnd), unknownSize);
    if (EBML_MASTER_IDS.has(id) && payloadEnd > payloadStart) {
      walkEbml(buffer, payloadStart, payloadEnd, visit, depth + 1);
    }
    if (unknownSize) return;
    offset = payloadEnd;
  }
}

function parseEbml(buffer: Buffer, metadata: MediaMetadata): void {
  if (buffer.length < 4 || buffer.readUInt32BE(0) !== 0x1a45dfa3) return;
  metadata.container = 'matroska';
  let timecodeScale = 1_000_000; // default: nanoseconds per tick
  walkEbml(buffer, 4, buffer.length, (id, payload, unknownSize) => {
    if (unknownSize && id !== 0x18538067) return;
    if (id === 0x2ad7b1 && payload.length >= 1) {
      timecodeScale = payload.length <= 8 ? Number(payload.readUIntBE(0, payload.length)) : timecodeScale;
    } else if (id === 0x4489 && payload.length >= 4 && payload.length <= 8) {
      const raw =
        payload.length === 4
          ? payload.readFloatBE(0)
          : payload.length === 8
            ? payload.readDoubleBE(0)
            : payload.readUIntBE(0, payload.length);
      metadata.durationSeconds = clampDuration((raw * timecodeScale) / 1e9);
    } else if (id === 0xb0 && payload.length >= 1) {
      metadata.width = clampInt(payload.readUIntBE(0, payload.length), 1, 16_384);
    } else if (id === 0xba && payload.length >= 1) {
      metadata.height = clampInt(payload.readUIntBE(0, payload.length), 1, 16_384);
    } else if (id === 0xb5 && payload.length >= 4) {
      metadata.sampleRate = clampInt(payload.readFloatBE(0), 1_000, 768_000);
    } else if (id === 0x9f && payload.length >= 1) {
      metadata.channels = clampInt(payload.readUIntBE(0, payload.length), 1, 32);
    }
  });
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

function looksLikeAudioContainer(mimeType: string): boolean {
  return mimeType.startsWith('audio/');
}

/**
 * Parse audio metadata from bounded head/tail windows. `totalBytes` is the
 * real object size (needed for CBR duration estimates); pass 0 when unknown.
 * Never throws; unknown fields are simply absent.
 */
export function parseAudioMetadata(
  head: Buffer,
  tail: Buffer,
  mimeType: string,
  totalBytes = 0,
): MediaMetadata {
  try {
    if (head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF') {
      return parseWav(head);
    }
    if (head.length >= 4 && head.subarray(0, 4).toString('latin1') === 'fLaC') {
      return parseFlac(head);
    }
    if (head.length >= 4 && head.subarray(0, 4).toString('latin1') === 'OggS') {
      return parseOgg(head);
    }
    if (head.length >= 12 && head.subarray(4, 8).toString('latin1') === 'ftyp') {
      const metadata: MediaMetadata = {};
      parseIsoBuffer(head, metadata);
      if (!metadata.durationSeconds && tail.length > head.length - 4096) parseIsoBuffer(tail, metadata);
      return { container: metadata.container ?? 'mp4', ...metadata };
    }
    if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) {
      const metadata: MediaMetadata = {};
      parseEbml(head, metadata);
      if (!metadata.durationSeconds) parseEbml(tail, metadata);
      return { container: metadata.container ?? 'matroska', ...metadata };
    }
    if (head.length >= 2 && head[0] === 0xff && (head[1]! & 0xe0) === 0xe0) {
      return (head[1]! & 0xf6) === 0xf0 ? { container: 'aac' } : parseMp3(head, totalBytes);
    }
    if (head.length >= 3 && head.subarray(0, 3).toString('latin1') === 'ID3') {
      return parseMp3(head, totalBytes);
    }
    return { container: looksLikeAudioContainer(mimeType) ? mimeType : undefined };
  } catch {
    return {};
  }
}

/**
 * Parse video metadata from bounded head/tail windows. Never throws; a file
 * whose index could not be read yields an honest partial result.
 */
export function parseVideoMetadata(head: Buffer, tail: Buffer, mimeType: string): MediaMetadata {
  try {
    if (head.length >= 12 && head.subarray(4, 8).toString('latin1') === 'ftyp') {
      const metadata: MediaMetadata = {};
      parseIsoBuffer(head, metadata);
      // Camera MP4s usually keep `moov` at the end of the file.
      if (!metadata.durationSeconds || (!metadata.width && !metadata.height)) {
        parseIsoBuffer(tail, metadata);
      }
      if (!metadata.container) metadata.container = 'mp4';
      return metadata;
    }
    if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) {
      const metadata: MediaMetadata = {};
      parseEbml(head, metadata);
      if (!metadata.durationSeconds || !metadata.width) parseEbml(tail, metadata);
      if (!metadata.container) metadata.container = 'matroska';
      return metadata;
    }
    if (head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF') {
      return { container: 'avi' };
    }
    return { container: mimeType.startsWith('video/') ? mimeType : undefined };
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Honest content description
// ---------------------------------------------------------------------------

const CONTAINER_LABELS: Record<string, string> = {
  mp4: 'MP4',
  mov: 'MOV',
  m4a: 'M4A',
  mp3: 'MP3',
  wav: 'WAV',
  flac: 'FLAC',
  ogg: 'OGG',
  aac: 'AAC',
  avi: 'AVI',
  matroska: 'Matroska/WebM',
};

export type MediaAttachmentOutcome = {
  /** `ready` when the attachment's usable content was produced; `partial` when only metadata could be read. */
  status: 'ready' | 'partial';
  content: string;
  provenance: Array<{ label: string; kind?: string }>;
  media: MediaMetadata & { transcript?: boolean };
};

function describeMetadata(name: string, kind: 'audio' | 'video', metadata: MediaMetadata): string {
  const container = metadata.container
    ? CONTAINER_LABELS[metadata.container] ?? metadata.container.toUpperCase()
    : 'unknown container';
  const parts: string[] = [container];
  if (metadata.width && metadata.height) parts.push(`${metadata.width}×${metadata.height}`);
  const duration = formatDuration(metadata.durationSeconds);
  if (duration) parts.push(`duration ${duration}`);
  if (metadata.bitrateKbps) parts.push(`${metadata.bitrateKbps} kbps`);
  if (metadata.sampleRate) {
    const khz = metadata.sampleRate / 1000;
    parts.push(`${Number.isInteger(khz) ? khz : khz.toFixed(1)} kHz`);
  }
  if (metadata.channels) parts.push(`${metadata.channels} channel${metadata.channels === 1 ? '' : 's'}`);
  const tags: string[] = [];
  if (metadata.tags?.title) tags.push(`"${metadata.tags.title.slice(0, 120)}"`);
  if (metadata.tags?.artist) tags.push(`by ${metadata.tags.artist.slice(0, 120)}`);
  if (metadata.tags?.album) tags.push(`(${metadata.tags.album.slice(0, 120)})`);
  const noun = kind === 'audio' ? 'Audio file' : 'Video file';
  return `[${noun} "${name}": ${parts.join(', ')}${tags.length ? `. Tags: ${tags.join(' ')}` : ''}.]`;
}

/**
 * Build the model-facing description of an audio/video attachment from facts
 * that were actually read. The wording is deliberately explicit about what was
 * NOT done (heard/watched/analyzed), so no prompt can turn metadata into a
 * claim of content analysis.
 */
export function describeMediaAttachment(input: {
  kind: 'audio' | 'video';
  name: string;
  metadata: MediaMetadata;
  transcript?: { ok: true; text: string } | { ok: false; reason: TranscribeFailure };
}): MediaAttachmentOutcome {
  const { kind, name, metadata } = input;
  const metaLine = describeMetadata(name, kind, metadata);
  const media: MediaMetadata & { transcript?: boolean } = { ...metadata };
  if (kind === 'video') {
    return {
      status: 'partial',
      content: [
        metaLine,
        '[Only file metadata was read. This video was not watched: no frames, visuals, or audio were extracted or analyzed, so nothing about its content is known beyond the metadata above.]',
      ].join('\n'),
      provenance: [{ label: `${name} · ${metadata.container ?? 'video'} metadata only`, kind: 'video' }],
      media,
    };
  }
  if (input.transcript?.ok) {
    media.transcript = true;
    const text = input.transcript.text.slice(0, Math.max(0, MAX_EXTRACTED_TEXT_CHARS - 1000));
    return {
      status: 'ready',
      content: [
        metaLine,
        'Transcript produced by a speech-to-text service (verbatim, may contain errors):',
        text,
      ].join('\n'),
      provenance: [{ label: `${name} · transcribed`, kind: 'audio' }],
      media,
    };
  }
  const reason = input.transcript ? transcriptionFailureNote(input.transcript.reason) : 'Transcription was not attempted.';
  return {
    status: 'partial',
    content: [
      metaLine,
      `[No transcript: ${reason} The model has NOT heard this audio — only the metadata above was read.]`,
    ].join('\n'),
    provenance: [{ label: `${name} · metadata only`, kind: 'audio' }],
    media,
  };
}
