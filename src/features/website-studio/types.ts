export type StudioMode = 'preview' | 'visual' | 'code';
export type StudioDevice = 'desktop' | 'tablet' | 'mobile';
export type StudioFileLanguage =
  'html' | 'css' | 'javascript' | 'markdown' | 'json' | 'typescript' | 'jsx';

/**
 * How a project is run:
 * - `static` (default): the sandboxed srcDoc preview, scripts off/on in-frame.
 * - `todo`: a first-party app template whose own script runs interactively.
 * - `dev`: a Node project (package.json + dev script) run for real inside a
 *   WebContainer; the preview comes from its dev server.
 */
export type StudioProjectKind = 'static' | 'todo' | 'dev';

export interface StudioFile {
  path: string;
  content: string;
  language: StudioFileLanguage;
}

export interface WebsiteProject {
  id: string;
  name: string;
  files: StudioFile[];
  createdAt: string;
  updatedAt: string;
  kind?: StudioProjectKind;
}

export interface StudioVersion {
  id: string;
  label: string;
  createdAt: string;
  project: WebsiteProject;
}

export interface StudioLibrary {
  version: 1;
  activeProjectId: string;
  projects: WebsiteProject[];
  versions: Record<string, StudioVersion[]>;
}

export interface StudioStyleValues {
  color: string;
  backgroundColor: string;
  fontSize: string;
  padding: string;
  borderRadius: string;
  textAlign: string;
}

export type StudioStyleProperty = keyof StudioStyleValues;

export interface StudioSelection {
  id: string;
  tag: string;
  text: string;
  filePath: string;
  styles: StudioStyleValues;
  hasMarkup?: boolean;
}

export interface StudioElementDescriptor {
  id: string;
  tag: string;
  text: string;
  filePath: string;
  hasMarkup?: boolean;
}

export interface StudioFileUpdate {
  path: string;
  content: string;
}

export interface StudioChangeSummary {
  path: string;
  additions: number;
  deletions: number;
}

export interface StudioDiffLine {
  type: 'context' | 'addition' | 'deletion';
  text: string;
}

export interface StudioFileDiff {
  path: string;
  lines: StudioDiffLine[];
  truncated: boolean;
}

export const DEFAULT_STUDIO_STYLES: StudioStyleValues = {
  color: 'inherit',
  backgroundColor: 'transparent',
  fontSize: 'inherit',
  padding: '0px',
  borderRadius: '0px',
  textAlign: 'left',
};
