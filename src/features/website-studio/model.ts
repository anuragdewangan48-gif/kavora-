import { parse, serialize, type DefaultTreeAdapterMap } from 'parse5';
import {
  createBlankProject,
  createDefaultProject,
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_TIMESTAMP,
} from './fixtures';
import {
  DEFAULT_STUDIO_STYLES,
  type StudioChangeSummary,
  type StudioDiffLine,
  type StudioFileDiff,
  type StudioElementDescriptor,
  type StudioFile,
  type StudioFileLanguage,
  type StudioFileUpdate,
  type StudioLibrary,
  type StudioProjectKind,
  type StudioSelection,
  type StudioStyleProperty,
  type StudioStyleValues,
  type StudioVersion,
  type WebsiteProject,
} from './types';

export const STUDIO_STORAGE_KEY = 'kavora.website-studio.v1';
export const MAX_STUDIO_FILE_CONTENT = 200_000;
export const MAX_STUDIO_FILES = 40;
export const MAX_STUDIO_VERSIONS = 8;
export const MAX_STUDIO_PROJECTS = 24;

const TEXT_TAGS = new Set(['a', 'button', 'h1', 'h2', 'h3', 'h4', 'label', 'li', 'p', 'span']);
const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);
const NON_ELEMENT_TAGS = new Set([
  'base',
  'body',
  'circle',
  'defs',
  'ellipse',
  'filter',
  'foreignObject'.toLowerCase(),
  'g',
  'head',
  'html',
  'image',
  'line',
  'lineargradient'.toLowerCase(),
  'link',
  'meta',
  'path',
  'polygon',
  'polyline',
  'radialgradient'.toLowerCase(),
  'rect',
  'script',
  'stop',
  'style',
  'svg',
  'title',
  'use',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function boundedText(value: unknown, max = 200): value is string {
  return typeof value === 'string' && value.length <= max;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function decodeText(value: string): string {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function plainText(value: string): string {
  return decodeText(value.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

export function languageForPath(path: string): StudioFileLanguage | null {
  const extension = path.split('.').pop()?.toLowerCase();
  if (extension === 'html' || extension === 'htm') return 'html';
  if (extension === 'css') return 'css';
  if (extension === 'js' || extension === 'mjs') return 'javascript';
  if (extension === 'md' || extension === 'markdown') return 'markdown';
  if (extension === 'json') return 'json';
  if (extension === 'ts' || extension === 'tsx') return 'typescript';
  if (extension === 'jsx') return 'jsx';
  return null;
}

/** Core entry files the preview builder wires together by name. */
export const STUDIO_CORE_FILES = new Set(['index.html', 'styles.css', 'script.js']);

const STUDIO_PROJECT_KINDS = new Set(['static', 'todo', 'dev']);

export function studioProjectKind(project: WebsiteProject): StudioProjectKind {
  return project.kind && STUDIO_PROJECT_KINDS.has(project.kind) ? project.kind : 'static';
}

/** A dev project is a Node project: it carries a package.json with a dev script. */
export function isStudioDevProject(project: WebsiteProject): boolean {
  if (studioProjectKind(project) === 'dev') return true;
  const pkg = getStudioFile(project, 'package.json');
  if (!pkg) return false;
  try {
    const parsed: unknown = JSON.parse(pkg.content);
    return isRecord(parsed) && isRecord(parsed.scripts) && typeof parsed.scripts.dev === 'string';
  } catch {
    return false;
  }
}

/** File paths are project-relative, never URLs or filesystem paths. */
export function normalizeStudioFilePath(value: string): string | null {
  const path = value.trim().replace(/^\.\//, '');
  if (
    !path ||
    path.length > 120 ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('//') ||
    path.split('/').some((part) => !part || part === '.' || part === '..') ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(path) ||
    !languageForPath(path)
  ) {
    return null;
  }
  return path;
}

export function createStudioFile(pathValue: string, content = ''): StudioFile | null {
  const path = normalizeStudioFilePath(pathValue);
  const language = path ? languageForPath(path) : null;
  if (!path || !language || content.length > MAX_STUDIO_FILE_CONTENT) return null;
  return { path, content, language };
}

export function getStudioFile(project: WebsiteProject, path: string): StudioFile | undefined {
  return project.files.find((file) => file.path === path);
}

export function normalizeStudioProject(value: unknown): WebsiteProject | null {
  if (!isRecord(value)) return null;
  if (
    !boundedText(value.id, 120) ||
    !value.id.trim() ||
    !boundedText(value.name, 120) ||
    !value.name.trim() ||
    !boundedText(value.createdAt, 80) ||
    !boundedText(value.updatedAt, 80) ||
    !Array.isArray(value.files) ||
    value.files.length === 0 ||
    value.files.length > MAX_STUDIO_FILES
  ) {
    return null;
  }
  const paths = new Set<string>();
  const files: StudioFile[] = [];
  for (const entry of value.files) {
    if (!isRecord(entry) || typeof entry.content !== 'string') return null;
    if (entry.content.length > MAX_STUDIO_FILE_CONTENT) return null;
    const path = typeof entry.path === 'string' ? normalizeStudioFilePath(entry.path) : null;
    const language = path ? languageForPath(path) : null;
    if (!path || !language || paths.has(path)) return null;
    paths.add(path);
    files.push({ path, content: entry.content, language });
  }
  if (!paths.has('index.html')) return null;
  const kind =
    typeof value.kind === 'string' && STUDIO_PROJECT_KINDS.has(value.kind)
      ? (value.kind as StudioProjectKind)
      : undefined;
  return {
    id: value.id,
    name: value.name,
    files,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(kind ? { kind } : {}),
  };
}

function normalizeVersion(value: unknown): StudioVersion | null {
  if (!isRecord(value) || !boundedText(value.id, 120) || !boundedText(value.label, 160)) {
    return null;
  }
  if (!boundedText(value.createdAt, 80)) return null;
  const project = normalizeStudioProject(value.project);
  if (!project) return null;
  return { id: value.id, label: value.label, createdAt: value.createdAt, project };
}

export function parseStudioLibrary(raw: string): StudioLibrary | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (
      !isRecord(value) ||
      value.version !== 1 ||
      !boundedText(value.activeProjectId, 120) ||
      !Array.isArray(value.projects) ||
      value.projects.length === 0 ||
      value.projects.length > MAX_STUDIO_PROJECTS ||
      !isRecord(value.versions)
    ) {
      return null;
    }
    const projects = value.projects
      .map(normalizeStudioProject)
      .filter((project): project is WebsiteProject => Boolean(project));
    if (projects.length !== value.projects.length) return null;
    const ids = new Set(projects.map((project) => project.id));
    if (ids.size !== projects.length || !ids.has(value.activeProjectId)) return null;
    const versions: Record<string, StudioVersion[]> = {};
    for (const [projectId, entries] of Object.entries(value.versions)) {
      if (!ids.has(projectId) || !Array.isArray(entries)) continue;
      versions[projectId] = entries
        .slice(0, MAX_STUDIO_VERSIONS)
        .map(normalizeVersion)
        .filter((version): version is StudioVersion => Boolean(version));
    }
    return { version: 1, activeProjectId: value.activeProjectId, projects, versions };
  } catch {
    return null;
  }
}

export function createDefaultLibrary(): StudioLibrary {
  const project = createDefaultProject();
  const initialVersion: StudioVersion = {
    id: 'version-initial',
    label: 'Initial project',
    createdAt: DEFAULT_PROJECT_TIMESTAMP,
    project,
  };
  return {
    version: 1,
    activeProjectId: DEFAULT_PROJECT_ID,
    projects: [project],
    versions: { [project.id]: [initialVersion] },
  };
}

export function createEmptyLibraryProject(name: string, id: string, now: string): StudioLibrary {
  const project = createBlankProject(name, id, now);
  return {
    version: 1,
    activeProjectId: id,
    projects: [project],
    versions: {
      [id]: [{ id: `version-${id}-initial`, label: 'Initial project', createdAt: now, project }],
    },
  };
}

export function cloneStudioProject(project: WebsiteProject): WebsiteProject {
  return { ...project, files: project.files.map((file) => ({ ...file })) };
}

export function touchStudioProject(
  project: WebsiteProject,
  files = project.files,
  now = new Date().toISOString(),
): WebsiteProject {
  return { ...project, files, updatedAt: now };
}

export function updateStudioProjectFile(
  project: WebsiteProject,
  path: string,
  content: string,
  now = new Date().toISOString(),
): WebsiteProject {
  const file = createStudioFile(path, content);
  if (!file || !getStudioFile(project, path)) return project;
  return touchStudioProject(
    project,
    project.files.map((entry) => (entry.path === path ? file : entry)),
    now,
  );
}

export function addStudioProjectFile(
  project: WebsiteProject,
  pathValue: string,
  content = '',
  now = new Date().toISOString(),
): WebsiteProject | null {
  const file = createStudioFile(pathValue, content);
  if (!file || getStudioFile(project, file.path) || project.files.length >= MAX_STUDIO_FILES)
    return null;
  return touchStudioProject(project, [...project.files, file], now);
}

/**
 * Rename a non-core file. Core files (index.html/styles.css/script.js) are
 * wired together by name in the preview builder, so they keep their names;
 * renaming one would silently unstyle or unscript the preview.
 */
export function renameStudioProjectFile(
  project: WebsiteProject,
  path: string,
  nextPathValue: string,
  now = new Date().toISOString(),
): WebsiteProject | null {
  if (STUDIO_CORE_FILES.has(path)) return null;
  const nextPath = normalizeStudioFilePath(nextPathValue);
  if (!nextPath || nextPath === path || STUDIO_CORE_FILES.has(nextPath)) return null;
  const file = getStudioFile(project, path);
  if (!file || getStudioFile(project, nextPath)) return null;
  const language = languageForPath(nextPath);
  if (!language) return null;
  return touchStudioProject(
    project,
    project.files.map((entry) =>
      entry.path === path ? { path: nextPath, content: entry.content, language } : entry,
    ),
    now,
  );
}

/** Delete a non-core file. Returns null for core or unknown files. */
export function deleteStudioProjectFile(
  project: WebsiteProject,
  path: string,
  now = new Date().toISOString(),
): WebsiteProject | null {
  if (STUDIO_CORE_FILES.has(path) || !getStudioFile(project, path)) return null;
  return touchStudioProject(
    project,
    project.files.filter((entry) => entry.path !== path),
    now,
  );
}

const RAW_TEXT_BLOCK_PATTERN =
  /<(script|style|textarea|title|xmp|iframe|noembed|noframes)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;

function maskRawText(html: string): string {
  return html
    .replace(RAW_TEXT_BLOCK_PATTERN, (block) => block.replace(/[^\r\n]/g, ' '))
    .replace(/<!--[\s\S]*?(?:-->|$)/g, (block) => block.replace(/[^\r\n]/g, ' '));
}

/**
 * Add stable, editor-only hooks to visible HTML elements. Existing hooks are
 * preserved, so repeated preview renders never invalidate the inspector.
 */
export function ensureStudioIds(html: string): string {
  const rawBlocks: string[] = [];
  const protectBlock = (block: string) => {
    const index = rawBlocks.push(block) - 1;
    return `\u0000STUDIO_RAW_${index}\u0000`;
  };
  const protectedHtml = html
    .replace(RAW_TEXT_BLOCK_PATTERN, protectBlock)
    .replace(/<!--[\s\S]*?(?:-->|$)/g, protectBlock);
  let counter = 0;
  const transformed = protectedHtml.replace(
    /<([a-zA-Z][\w-]*)\b([^<>]*)>/g,
    (match, rawTag: string, attributes: string) => {
      const tag = rawTag.toLowerCase();
      if (NON_ELEMENT_TAGS.has(tag) || /\bdata-studio-id\s*=/.test(attributes)) return match;
      if (VOID_TAGS.has(tag) && /\/\s*>$/.test(match)) return match;
      const existingId = /\bid\s*=\s*["']([A-Za-z0-9_-]+)["']/i.exec(attributes)?.[1];
      const id = existingId ? `${tag}-${existingId}` : `${tag}-${counter++}`;
      return `<${rawTag}${attributes} data-studio-id="${id}">`;
    },
  );
  return transformed.replace(
    /\u0000STUDIO_RAW_(\d+)\u0000/g,
    (_, index: string) => rawBlocks[Number(index)] ?? '',
  );
}

export function stripStudioIds(html: string): string {
  const rawBlocks: string[] = [];
  const protectBlock = (block: string) => {
    const index = rawBlocks.push(block) - 1;
    return `\u0000STUDIO_RAW_${index}\u0000`;
  };
  const protectedHtml = html
    .replace(RAW_TEXT_BLOCK_PATTERN, protectBlock)
    .replace(/<!--[\s\S]*?(?:-->|$)/g, protectBlock);
  const stripped = protectedHtml
    .replace(/\sdata-studio-id\s*=\s*(["'])[\w-]+\1/gi, '')
    .replace(/\sdata-studio-selected\s*=\s*(["'])true\1/gi, '');
  return stripped.replace(
    /\u0000STUDIO_RAW_(\d+)\u0000/g,
    (_, index: string) => rawBlocks[Number(index)] ?? '',
  );
}

interface ElementBounds {
  tag: string;
  openStart: number;
  openEnd: number;
  closeStart: number;
  closeEnd: number;
  inner: string;
}

function findElementBounds(html: string, id: string): ElementBounds | null {
  const searchable = maskRawText(html);
  const safeId = escapeRegExp(id);
  const idPattern = new RegExp(`\\bdata-studio-id\\s*=\\s*(["'])${safeId}\\1`, 'i');
  const openingPattern = /<([a-zA-Z][\w-]*)\b[^>]*>/g;
  let opening: RegExpExecArray | null = null;
  for (const match of searchable.matchAll(openingPattern)) {
    if (idPattern.test(match[0])) {
      opening = match;
      break;
    }
  }
  if (!opening || opening.index === undefined) return null;
  const tag = opening[1].toLowerCase();
  const openStart = opening.index;
  const openEnd = openStart + opening[0].length;
  if (VOID_TAGS.has(tag)) {
    return { tag, openStart, openEnd, closeStart: openEnd, closeEnd: openEnd, inner: '' };
  }
  const tokenPattern = /<\/?([a-zA-Z][\w-]*)\b[^>]*>/g;
  tokenPattern.lastIndex = openEnd;
  let depth = 1;
  for (const match of searchable.matchAll(tokenPattern)) {
    if (match.index === undefined || match[1].toLowerCase() !== tag) continue;
    const closing = match[0].startsWith('</');
    const selfClosing = /\/\s*>$/.test(match[0]);
    if (closing) depth -= 1;
    else if (!selfClosing) depth += 1;
    if (depth === 0) {
      const closeStart = match.index;
      const closeEnd = closeStart + match[0].length;
      return {
        tag,
        openStart,
        openEnd,
        closeStart,
        closeEnd,
        inner: html.slice(openEnd, closeStart),
      };
    }
  }
  return null;
}

export function describeStudioElement(
  htmlValue: string,
  id: string,
): StudioElementDescriptor | null {
  const html = ensureStudioIds(htmlValue);
  const bounds = findElementBounds(html, id);
  if (!bounds) return null;
  return {
    id,
    tag: bounds.tag,
    text: plainText(maskRawText(bounds.inner)).slice(0, 500),
    filePath: 'index.html',
    hasMarkup: /<[a-zA-Z][^>]*>/.test(bounds.inner),
  };
}

export function canEditStudioText(tag: string): boolean {
  return TEXT_TAGS.has(tag.toLowerCase());
}

export function updateStudioElementText(
  project: WebsiteProject,
  id: string,
  text: string,
  now = new Date().toISOString(),
): WebsiteProject {
  if (text.length > 5000) return project;
  const htmlFile = getStudioFile(project, 'index.html');
  if (!htmlFile) return project;
  const html = ensureStudioIds(htmlFile.content);
  const bounds = findElementBounds(html, id);
  if (!bounds || !TEXT_TAGS.has(bounds.tag)) return project;
  // A plain-text field cannot faithfully represent nested inline elements.
  // Require the Code editor instead of silently flattening their structure.
  if (/<[a-zA-Z][^>]*>/.test(bounds.inner)) return project;
  const nextHtml = `${html.slice(0, bounds.openEnd)}${escapeHtml(text)}${html.slice(bounds.closeStart)}`;
  return updateStudioProjectFile(project, 'index.html', nextHtml, now);
}

function cssProperty(property: StudioStyleProperty): string {
  return property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

function validStyleValue(property: StudioStyleProperty, value: string): string | null {
  const normalized = value.trim();
  if (!normalized || normalized.length > 100 || /[;{}<>"']/.test(normalized)) return null;
  if (['inherit', 'initial', 'unset'].includes(normalized)) return normalized;
  if (property === 'textAlign') {
    return ['left', 'right', 'center', 'justify', 'start', 'end'].includes(normalized)
      ? normalized
      : null;
  }
  if (property === 'color' || property === 'backgroundColor') {
    return /^(?:#[\da-f]{3,8}|[a-z]+|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%deg]+\)|var\(--[a-z0-9-]+\)|transparent)$/i.test(
      normalized,
    )
      ? normalized
      : null;
  }
  return /^-?\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw)?$/.test(normalized) ? normalized : null;
}

function readStudioRule(css: string, id: string): Partial<Record<StudioStyleProperty, string>> {
  const pattern = new RegExp(
    `\\[data-studio-id=["']${escapeRegExp(id)}["']\\]\\s*\\{([^}]*)\\}`,
    'i',
  );
  const match = pattern.exec(css);
  if (!match) return {};
  const result: Partial<Record<StudioStyleProperty, string>> = {};
  for (const declaration of match[1].split(';')) {
    const colon = declaration.indexOf(':');
    if (colon < 0) continue;
    const name = declaration.slice(0, colon).trim();
    const value = declaration.slice(colon + 1).trim();
    const property = (Object.keys(DEFAULT_STUDIO_STYLES) as StudioStyleProperty[]).find(
      (key) => cssProperty(key) === name,
    );
    if (property) result[property] = value;
  }
  return result;
}

function removeStudioRule(css: string, id: string): string {
  const pattern = new RegExp(
    `\\n?\\[data-studio-id=["']${escapeRegExp(id)}["']\\]\\s*\\{[^}]*\\}\\s*`,
    'gi',
  );
  return css.replace(pattern, '\n');
}

export function applyStudioStyles(
  project: WebsiteProject,
  id: string,
  styles: Partial<StudioStyleValues>,
  now = new Date().toISOString(),
): WebsiteProject {
  const htmlFile = getStudioFile(project, 'index.html');
  const cssFile = getStudioFile(project, 'styles.css');
  if (!htmlFile || !cssFile) return project;
  const html = ensureStudioIds(htmlFile.content);
  if (!findElementBounds(html, id)) return project;
  const current = readStudioRule(cssFile.content, id);
  const next: Partial<Record<StudioStyleProperty, string>> = { ...current };
  for (const [key, value] of Object.entries(styles) as Array<[StudioStyleProperty, string]>) {
    const normalized = validStyleValue(key, value);
    if (normalized) next[key] = normalized;
  }
  const declarations = (Object.keys(DEFAULT_STUDIO_STYLES) as StudioStyleProperty[])
    .filter((property) => next[property])
    .map((property) => `  ${cssProperty(property)}: ${next[property]};`)
    .join('\n');
  if (!declarations) return project;
  const css = `${removeStudioRule(cssFile.content, id).trimEnd()}\n\n/* Kavora Studio visual override · ${id} */\n[data-studio-id="${id}"] {\n${declarations}\n}\n`;
  const withHtml =
    html === htmlFile.content ? project : updateStudioProjectFile(project, 'index.html', html, now);
  return updateStudioProjectFile(withHtml, 'styles.css', css, now);
}

export function defaultSelectionFromDescriptor(
  descriptor: StudioElementDescriptor,
  styles: Partial<StudioStyleValues> = {},
): StudioSelection {
  return { ...descriptor, styles: { ...DEFAULT_STUDIO_STYLES, ...styles } };
}

/** Validate values crossing the sandboxed iframe message boundary. */
export function isStudioStyleValueValid(property: StudioStyleProperty, value: string): boolean {
  return validStyleValue(property, value) !== null;
}

export function sanitizeStudioStyleValues(value: unknown): StudioStyleValues {
  const result = { ...DEFAULT_STUDIO_STYLES };
  if (!isRecord(value)) return result;
  for (const property of Object.keys(DEFAULT_STUDIO_STYLES) as StudioStyleProperty[]) {
    const candidate = value[property];
    if (typeof candidate !== 'string') continue;
    const normalized = validStyleValue(property, candidate);
    if (normalized) result[property] = normalized;
  }
  return result;
}

const STANDALONE_CSP = `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob: https:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'; frame-src 'none'`;

// The interactive runtime executes the project's own JavaScript inside the
// sandboxed iframe, but every network channel stays closed: no fetch, no
// XHR, no WebSocket, no navigation, no plugin content.
const INTERACTIVE_CSP = `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob: https:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'; frame-src 'none'`;

const PREVIEW_REMOVED_TAGS = new Set([
  'applet',
  'base',
  'embed',
  'frame',
  'frameset',
  'iframe',
  'object',
  'script',
]);

const PREVIEW_URL_ATTRIBUTES = new Set([
  'action',
  'data',
  'formaction',
  'href',
  'poster',
  'src',
  'xlink:href',
]);

type PreviewNode = DefaultTreeAdapterMap['node'];
type PreviewElement = DefaultTreeAdapterMap['element'];

function isPreviewElement(node: PreviewNode): node is PreviewElement {
  return 'tagName' in node && typeof node.tagName === 'string';
}

function hasPreviewRefresh(node: PreviewElement): boolean {
  return (
    node.tagName.toLowerCase() === 'meta' &&
    node.attrs.some(
      (attribute) =>
        attribute.name.toLowerCase() === 'http-equiv' &&
        attribute.value.trim().toLowerCase() === 'refresh',
    )
  );
}

function sanitizePreviewElement(node: PreviewElement): void {
  node.attrs = node.attrs.filter((attribute) => {
    const name = attribute.name.toLowerCase();
    if (name.startsWith('on') || name === 'nonce' || name === 'srcdoc') return false;
    if (
      PREVIEW_URL_ATTRIBUTES.has(name) &&
      /^(?:javascript|data:text\/html|data:application\/xhtml\+xml):/i.test(attribute.value.trim())
    ) {
      return false;
    }
    return true;
  });
}

function sanitizePreviewTree(node: PreviewNode, allowScripts = false): void {
  if ('childNodes' in node) {
    node.childNodes = node.childNodes.filter((child) => {
      if (!isPreviewElement(child)) {
        sanitizePreviewTree(child, allowScripts);
        return true;
      }
      const tag = child.tagName.toLowerCase();
      const blocked = PREVIEW_REMOVED_TAGS.has(tag) || hasPreviewRefresh(child);
      // The interactive runtime may run inline project scripts; every other
      // executable element stays removed and event handlers stay stripped.
      if (blocked && !(allowScripts && tag === 'script')) return false;
      sanitizePreviewElement(child);
      sanitizePreviewTree(child, allowScripts);
      return true;
    });
  }
  // Template contents are a separate document fragment in parse5.
  if (isPreviewElement(node) && 'content' in node) sanitizePreviewTree(node.content, allowScripts);
}

/** Remove executable content before an untrusted project enters an iframe. */
function sanitizePreviewHtml(html: string, allowScripts = false): string {
  const document = parse(html);
  sanitizePreviewTree(document, allowScripts);
  return serialize(document);
}

function safePreviewNonce(nonce?: string): string | undefined {
  return nonce && /^[A-Za-z0-9+/=_-]+$/.test(nonce) ? nonce : undefined;
}

function previewCsp(nonce?: string): string {
  const safeNonce = safePreviewNonce(nonce);
  const scriptPolicy = safeNonce ? `'nonce-${safeNonce}'` : "'none'";
  return `default-src 'none'; script-src ${scriptPolicy}; style-src 'unsafe-inline'; img-src data: blob: https:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'; frame-src 'none'`;
}

export const STUDIO_SELECTION_SCRIPT = String.raw`
(() => {
  const editing = true;
  const selectedAttribute = 'data-studio-selected';
  const paint = (id) => {
    document.querySelectorAll('[' + selectedAttribute + ']').forEach((element) => element.removeAttribute(selectedAttribute));
    if (!id) return;
    document.querySelectorAll('[data-studio-id="' + id + '"]').forEach((element) => element.setAttribute(selectedAttribute, 'true'));
  };
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || !event.data || event.data.type !== 'kavora-studio-selection') return;
    paint(typeof event.data.id === 'string' ? event.data.id : null);
  });
  if (!editing) return;
  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-studio-id]') : null;
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    const id = target.getAttribute('data-studio-id');
    if (!id) return;
    const style = getComputedStyle(target);
    window.parent.postMessage({
      type: 'kavora-studio-select',
      id,
      tag: target.tagName.toLowerCase(),
      text: (target.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 500),
      styles: {
        color: style.color,
        backgroundColor: style.backgroundColor,
        fontSize: style.fontSize,
        padding: style.padding,
        borderRadius: style.borderRadius,
        textAlign: style.textAlign
      }
    }, '*');
    paint(id);
  }, true);
})();`;

function injectBefore(html: string, tag: string, content: string): string {
  const pattern = new RegExp(`</${tag}\\s*>`, 'i');
  if (pattern.test(html)) {
    return html.replace(pattern, (match) => `${content}${match}`);
  }
  return tag === 'body' ? `${html}${content}` : `${content}${html}`;
}

function escapeRuntimeScript(content: string): string {
  return content.replace(/<\/script/gi, '<\\/script');
}

function styleContent(content: string): string {
  return content.replace(/<\/style/gi, '<\\/style');
}

function documentWithAssets(
  project: WebsiteProject,
  options: { editing?: boolean; standalone?: boolean; interactive?: boolean; nonce?: string } = {},
): string {
  const htmlFile = getStudioFile(project, 'index.html');
  if (!htmlFile) return '';
  const standalone = options.standalone === true;
  const css = getStudioFile(project, 'styles.css')?.content ?? '';
  const js = getStudioFile(project, 'script.js')?.content ?? '';
  const interactive = !standalone && !options.editing && options.interactive === true;
  let html = standalone
    ? stripStudioIds(htmlFile.content)
    : sanitizePreviewHtml(ensureStudioIds(htmlFile.content), interactive);
  const safeNonce = standalone || !options.editing ? undefined : safePreviewNonce(options.nonce);
  // All policies are fixed strings and safePreviewNonce excludes quotes.
  const policy = standalone
    ? STANDALONE_CSP
    : interactive
      ? INTERACTIVE_CSP
      : previewCsp(safeNonce);
  const csp = `<meta http-equiv="Content-Security-Policy" content="${policy}">`;
  html = html.replace(/^(<!doctype\s+html>)/i, (match) => `${match}${csp}`);
  if (!/^<!doctype/i.test(html)) html = `${csp}${html}`;
  const editorStyle =
    options.editing && !standalone
      ? `<style data-studio-editor>[data-studio-id]:hover{outline:1px solid #7ea6ff!important;outline-offset:3px!important;cursor:pointer}[data-studio-selected=true]{outline:2px solid #7ea6ff!important;outline-offset:3px!important}</style>`
      : '';
  const styleTag = `<style data-studio-styles>${styleContent(css)}</style>${editorStyle}`;
  html = injectBefore(html, 'head', styleTag);
  // Project JavaScript is portable-export content in the strict preview. The
  // only script allowed in an editing preview is Kavora's own selection
  // runtime; the interactive runtime may additionally execute script.js.
  const runtime = standalone
    ? js
    : options.editing
      ? STUDIO_SELECTION_SCRIPT
      : interactive
        ? js
        : '';
  const nonceAttribute =
    !standalone && !interactive && safeNonce && runtime ? ` nonce="${escapeHtml(safeNonce)}"` : '';
  const scriptTag = runtime
    ? `<script${nonceAttribute} data-studio-runtime>${escapeRuntimeScript(runtime)}</script>`
    : '';
  if (scriptTag) html = injectBefore(html, 'body', scriptTag);
  return html;
}

/** Strictly isolated preview. Project scripts are removed; only the trusted editor runtime may run. */
export function buildStudioPreviewDocument(
  project: WebsiteProject,
  editing = false,
  nonce?: string,
): string {
  return documentWithAssets(project, { editing, nonce });
}

/**
 * Interactive, still network-isolated preview. The project's own JavaScript
 * (inline scripts and script.js) executes inside the sandboxed iframe with all
 * network channels closed; event-handler attributes and dangerous URLs stay
 * stripped, and editor metadata/selection runtime are never injected.
 */
export function buildInteractiveStudioPreviewDocument(project: WebsiteProject): string {
  return documentWithAssets(project, { interactive: true });
}

/** A portable, static site with editor metadata and editor runtime removed. */
export function buildStandaloneStudioHtml(project: WebsiteProject): string {
  return documentWithAssets(project, { standalone: true });
}

export function slugifyStudioName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return slug || 'kavora-website';
}

export function summarizeStudioChanges(
  before: WebsiteProject,
  after: WebsiteProject,
): StudioChangeSummary[] {
  const paths = new Set([
    ...before.files.map((file) => file.path),
    ...after.files.map((file) => file.path),
  ]);
  return [...paths].flatMap((path) => {
    const oldLines = getStudioFile(before, path)?.content.split('\n') ?? [];
    const newLines = getStudioFile(after, path)?.content.split('\n') ?? [];
    let additions = 0;
    let deletions = 0;
    const max = Math.max(oldLines.length, newLines.length);
    for (let index = 0; index < max; index += 1) {
      if (oldLines[index] === newLines[index]) continue;
      if (oldLines[index] === undefined) additions += 1;
      else if (newLines[index] === undefined) deletions += 1;
      else {
        additions += 1;
        deletions += 1;
      }
    }
    return additions || deletions ? [{ path, additions, deletions }] : [];
  });
}

export function applyStudioFileUpdates(
  project: WebsiteProject,
  updates: StudioFileUpdate[],
  now = new Date().toISOString(),
): WebsiteProject {
  let next = project;
  for (const update of updates) {
    const path = normalizeStudioFilePath(update.path);
    if (!path || update.content.length > MAX_STUDIO_FILE_CONTENT) continue;
    if (getStudioFile(next, path)) next = updateStudioProjectFile(next, path, update.content, now);
    else {
      const file = createStudioFile(path, update.content);
      if (file && next.files.length < MAX_STUDIO_FILES)
        next = touchStudioProject(next, [...next.files, file], now);
    }
  }
  return next;
}

const MAX_STUDIO_DIFF_LINES = 120;

/**
 * Produce a bounded, human-readable before/after preview. The common prefix
 * and suffix provide context while the changed middle is shown as removals
 * followed by additions; long AI responses remain safe to render.
 */
export function createStudioDiff(before: WebsiteProject, after: WebsiteProject): StudioFileDiff[] {
  const paths = [
    ...new Set([...before.files.map((file) => file.path), ...after.files.map((file) => file.path)]),
  ];
  return paths.flatMap((path) => {
    const oldLines = getStudioFile(before, path)?.content.split('\n') ?? [];
    const newLines = getStudioFile(after, path)?.content.split('\n') ?? [];
    if (oldLines.join('\n') === newLines.join('\n')) return [];
    let prefix = 0;
    while (
      prefix < oldLines.length &&
      prefix < newLines.length &&
      oldLines[prefix] === newLines[prefix]
    )
      prefix += 1;
    let suffix = 0;
    while (
      suffix < oldLines.length - prefix &&
      suffix < newLines.length - prefix &&
      oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    )
      suffix += 1;
    const oldMiddle = oldLines.slice(prefix, oldLines.length - suffix);
    const newMiddle = newLines.slice(prefix, newLines.length - suffix);
    const lines: StudioDiffLine[] = [
      ...oldLines
        .slice(Math.max(0, prefix - 2), prefix)
        .map((text) => ({ type: 'context' as const, text })),
      ...oldMiddle.map((text) => ({ type: 'deletion' as const, text })),
      ...newMiddle.map((text) => ({ type: 'addition' as const, text })),
      ...newLines.slice(newLines.length - Math.min(suffix, 2)).map((text) => ({
        type: 'context' as const,
        text,
      })),
    ];
    return [
      {
        path,
        lines: lines.slice(0, MAX_STUDIO_DIFF_LINES),
        truncated: lines.length > MAX_STUDIO_DIFF_LINES,
      },
    ];
  });
}

export function createStudioVersion(
  project: WebsiteProject,
  label: string,
  id: string,
  now: string,
): StudioVersion {
  return { id, label, createdAt: now, project: cloneStudioProject(project) };
}
