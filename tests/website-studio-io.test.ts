// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultProject } from '@/features/website-studio/fixtures';
import { copyStudioText, downloadStudioHtml, downloadStudioProject } from '@/features/website-studio/io';

const createObjectURL = vi.fn<(blob: Blob) => string>(() => 'blob:studio-test');
const revokeObjectURL = vi.fn();
const click = vi.fn();

beforeEach(() => {
  vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(click);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  createObjectURL.mockClear();
  revokeObjectURL.mockClear();
  click.mockClear();
});

describe('Website Studio browser I/O', () => {
  it('downloads a self-contained HTML file and an editable project JSON', async () => {
    const project = createDefaultProject();
    downloadStudioHtml(project);
    downloadStudioProject(project);
    expect(createObjectURL).toHaveBeenCalledTimes(2);
    expect(click).toHaveBeenCalledTimes(2);
    const htmlBlob = createObjectURL.mock.calls[0]?.[0] as Blob;
    const jsonBlob = createObjectURL.mock.calls[1]?.[0] as Blob;
    expect(await htmlBlob.text()).toContain('<style data-studio-styles>');
    expect(await htmlBlob.text()).not.toContain('data-studio-id');
    expect(JSON.parse(await jsonBlob.text()).project.name).toBe('North & Form');
  });

  it('uses the browser clipboard for share links', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    await copyStudioText('https://example.test/studio/share#site=abc');
    expect(writeText).toHaveBeenCalledWith('https://example.test/studio/share#site=abc');
  });
});
