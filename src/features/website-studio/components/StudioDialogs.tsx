'use client';

import { useMemo, useState } from 'react';
import { Download, ExternalLink, History, Share2, Upload } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { createStudioShareUrl } from '../share';
import { copyStudioText, downloadStudioHtml, formatStudioDate } from '../io';
import type { StudioVersion, WebsiteProject } from '../types';

export function StudioHistoryDialog({
  open,
  onOpenChange,
  versions,
  onRestore,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  versions: StudioVersion[];
  onRestore: (id: string) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="studio-dialog studio-history-dialog">
        <DialogHeader>
          <DialogTitle>
            <History aria-hidden="true" /> Version history
          </DialogTitle>
          <DialogDescription>
            Restore any saved version instantly. Restoring creates a new version, so Undo remains
            available.
          </DialogDescription>
        </DialogHeader>
        <div className="studio-history-list">
          {versions.length === 0 ? (
            <p className="studio-muted">No saved versions yet.</p>
          ) : (
            versions.map((version, index) => (
              <div className="studio-history-row" key={version.id}>
                <div>
                  <strong>{version.label}</strong>
                  <span>
                    {formatStudioDate(version.createdAt)} · {version.project.files.length} files
                  </span>
                </div>
                {index === 0 && <span className="studio-version-badge">Latest</span>}
                <Button variant="outline" size="sm" onClick={() => onRestore(version.id)}>
                  Restore
                </Button>
              </div>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function StudioShareDialog({
  open,
  onOpenChange,
  project,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: WebsiteProject;
}) {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'error'>('idle');
  const result = useMemo(() => {
    if (!open || typeof window === 'undefined') return { url: '', error: '' };
    try {
      return { url: createStudioShareUrl(project, window.location.origin), error: '' };
    } catch (cause) {
      return {
        url: '',
        error: cause instanceof Error ? cause.message : 'This project cannot be shared as a link.',
      };
    }
  }, [open, project]);

  const copy = async () => {
    if (!result.url) return;
    try {
      await copyStudioText(result.url);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('error');
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="studio-dialog">
        <DialogHeader>
          <DialogTitle>
            <Share2 aria-hidden="true" /> Share a sandboxed preview
          </DialogTitle>
          <DialogDescription>
            The project is encoded in the URL fragment and rendered in an isolated preview. This is
            not a public deployment.
          </DialogDescription>
        </DialogHeader>
        {result.error ? (
          <p className="studio-field-error" role="alert">
            {result.error}
          </p>
        ) : (
          <div className="studio-share-fields">
            <label htmlFor="studio-share-url">Preview link</label>
            <div className="studio-share-url-row">
              <input
                id="studio-share-url"
                readOnly
                value={result.url}
                onFocus={(event) => event.target.select()}
              />
              <Button variant="outline" onClick={() => void copy()}>
                {copyStatus === 'copied'
                  ? 'Copied'
                  : copyStatus === 'error'
                    ? 'Copy failed'
                    : 'Copy link'}
              </Button>
            </div>
            {copyStatus === 'error' && (
              <p className="studio-field-error" role="alert">
                Copy failed. Select the link and copy it manually.
              </p>
            )}
          </div>
        )}
        <DialogFooter>
          {result.url && (
            <a
              className="studio-button studio-button-secondary"
              href={result.url}
              target="_blank"
              rel="noreferrer"
            >
              <ExternalLink aria-hidden="true" /> Open preview
            </a>
          )}
          <Button onClick={() => onOpenChange(false)}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function StudioPublishDialog({
  open,
  onOpenChange,
  onExport,
  onShare,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onExport: () => void;
  onShare: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="studio-dialog">
        <DialogHeader>
          <DialogTitle>
            <Upload aria-hidden="true" /> Publish options
          </DialogTitle>
          <DialogDescription>
            No public deployment target is connected. You can still export a self-contained website
            or share an isolated preview link.
          </DialogDescription>
        </DialogHeader>
        <div className="studio-publish-status">
          <span className="studio-status-dot" aria-hidden="true" /> Local export and sharing are
          ready; no deployment will be created.
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onExport}>
            <Download aria-hidden="true" /> Export HTML
          </Button>
          <Button onClick={onShare}>
            <Share2 aria-hidden="true" /> Share preview
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export type StudioProjectTemplateChoice = 'blank' | 'todo' | 'dev';

const TEMPLATES: Array<{ id: StudioProjectTemplateChoice; title: string; description: string }> = [
  {
    id: 'blank',
    title: 'Blank website',
    description: 'A clean static site: index.html, styles.css, script.js.',
  },
  {
    id: 'todo',
    title: 'Tasks — To-Do app',
    description:
      'Fully working to-do list with lists, priorities, subtasks and animated completion. Runs interactively in the preview.',
  },
  {
    id: 'dev',
    title: 'Web app (Vite)',
    description:
      'A real Node project. Boot the terminal, npm install, and run the Vite dev server in your browser.',
  },
];

export function StudioProjectDialog({
  open,
  onOpenChange,
  mode,
  project,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: 'new' | 'rename';
  project: WebsiteProject;
  onSubmit: (name: string, template?: StudioProjectTemplateChoice) => boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="studio-dialog">
        <DialogHeader>
          <DialogTitle>{mode === 'new' ? 'Create a project' : 'Rename website'}</DialogTitle>
          <DialogDescription>
            {mode === 'new'
              ? 'Start blank, from the working To-Do app, or as a real Node project.'
              : 'Choose a clear name for this browser project.'}
          </DialogDescription>
        </DialogHeader>
        <ProjectDialogForm
          key={`${mode}:${project.id}`}
          mode={mode}
          initialName={mode === 'rename' ? project.name : ''}
          onSubmit={onSubmit}
          onOpenChange={onOpenChange}
        />
      </DialogContent>
    </Dialog>
  );
}

function ProjectDialogForm({
  mode,
  initialName,
  onSubmit,
  onOpenChange,
}: {
  mode: 'new' | 'rename';
  initialName: string;
  onSubmit: (name: string, template?: StudioProjectTemplateChoice) => boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [name, setName] = useState(initialName);
  const [template, setTemplate] = useState<StudioProjectTemplateChoice>('blank');
  const [error, setError] = useState('');
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!onSubmit(name, template)) {
      setError(
        mode === 'new'
          ? 'Enter a name and keep the project limit in mind.'
          : 'Enter a project name.',
      );
      return;
    }
    onOpenChange(false);
  };
  return (
    <form className="studio-project-form" onSubmit={submit}>
      <label htmlFor="studio-project-name">Project name</label>
      <input
        id="studio-project-name"
        value={name}
        onChange={(event) => setName(event.target.value)}
        maxLength={120}
        autoFocus
        placeholder="My website"
      />
      {mode === 'new' && (
        <fieldset className="studio-template-picker">
          <legend>Template</legend>
          {TEMPLATES.map((item) => (
            <label
              key={item.id}
              className={`studio-template-option${template === item.id ? ' is-active' : ''}`}
            >
              <input
                type="radio"
                name="studio-template"
                value={item.id}
                checked={template === item.id}
                onChange={() => setTemplate(item.id)}
              />
              <span>
                <strong>{item.title}</strong>
                <small>{item.description}</small>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {error && (
        <p className="studio-field-error" role="alert">
          {error}
        </p>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button type="submit">{mode === 'new' ? 'Create project' : 'Save name'}</Button>
      </DialogFooter>
    </form>
  );
}

export function exportStudioHtml(project: WebsiteProject): void {
  downloadStudioHtml(project);
}
