import { buildStandaloneStudioHtml, slugifyStudioName } from './model';
import type { WebsiteProject } from './types';

function saveBlob(content: string, type: string, filename: string): void {
  if (typeof document === 'undefined') throw new Error('Downloads are available in the browser.');
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** Download one portable HTML document with inline CSS and JavaScript. */
export function downloadStudioHtml(project: WebsiteProject): void {
  saveBlob(buildStandaloneStudioHtml(project), 'text/html;charset=utf-8', `${slugifyStudioName(project.name)}.html`);
}

/** Download the editable project, including files that are not in the page. */
export function downloadStudioProject(project: WebsiteProject): void {
  const payload = JSON.stringify({ version: 1, project }, null, 2);
  saveBlob(payload, 'application/json;charset=utf-8', `${slugifyStudioName(project.name)}.kavora.json`);
}

/** Clipboard API with a local selection fallback for non-secure preview origins. */
export async function copyStudioText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall through for browsers that deny clipboard access outside a gesture.
    }
  }
  if (typeof document === 'undefined') throw new Error('Clipboard access is unavailable.');
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.position = 'fixed';
  field.style.opacity = '0';
  document.body.append(field);
  field.select();
  const copied = document.execCommand('copy');
  field.remove();
  if (!copied) throw new Error('Copy failed. Select the link and copy it manually.');
}

export function formatStudioDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Unknown time';
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}
