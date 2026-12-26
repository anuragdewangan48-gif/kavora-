import { normalizeStudioProject } from './model';
import type { WebsiteProject } from './types';

export const STUDIO_SHARE_MAX_TOKEN_LENGTH = 32_000;
export const STUDIO_SHARE_PATH = '/studio/share';

export class StudioShareTooLargeError extends Error {
  constructor() {
    super('This website is too large for a share link. Download the HTML instead.');
    this.name = 'StudioShareTooLargeError';
  }
}

type SharedProjectPayload = {
  v: 1;
  name: string;
  files: Array<{ path: string; content: string }>;
};

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(token: string): Uint8Array {
  const padded = token.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function payloadFor(project: WebsiteProject): SharedProjectPayload {
  return {
    v: 1,
    name: project.name,
    files: project.files
      .filter((file) => ['index.html', 'styles.css', 'script.js'].includes(file.path))
      .map((file) => ({ path: file.path, content: file.content })),
  };
}

export function encodeStudioShareToken(project: WebsiteProject): string {
  const bytes = new TextEncoder().encode(JSON.stringify(payloadFor(project)));
  const token = toBase64Url(bytes);
  if (token.length > STUDIO_SHARE_MAX_TOKEN_LENGTH) throw new StudioShareTooLargeError();
  return token;
}

export function decodeStudioShareToken(token: string): WebsiteProject | null {
  if (!token || token.length > STUDIO_SHARE_MAX_TOKEN_LENGTH || !/^[A-Za-z0-9_-]+$/.test(token)) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(fromBase64Url(token)));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const payload = value as Partial<SharedProjectPayload>;
    if (payload.v !== 1 || typeof payload.name !== 'string' || !Array.isArray(payload.files)) return null;
    const project = normalizeStudioProject({
      id: 'shared-website',
      name: payload.name,
      files: payload.files,
      createdAt: '1970-01-01T00:00:00.000Z',
      updatedAt: '1970-01-01T00:00:00.000Z',
    });
    return project ? { ...project, name: payload.name.slice(0, 120) } : null;
  } catch {
    return null;
  }
}

export function createStudioShareUrl(project: WebsiteProject, origin: string): string {
  const base = new URL(origin);
  if (base.protocol !== 'https:' && base.protocol !== 'http:') throw new Error('Invalid preview origin.');
  const url = new URL(STUDIO_SHARE_PATH, base.origin);
  url.hash = `site=${encodeStudioShareToken(project)}`;
  return url.toString();
}

export function readStudioShareToken(hash: string): string | null {
  const match = /(?:^#|&)site=([A-Za-z0-9_-]+)/.exec(hash);
  return match?.[1] ?? null;
}
