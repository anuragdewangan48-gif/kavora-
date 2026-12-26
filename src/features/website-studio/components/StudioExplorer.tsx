'use client';

import { useState } from 'react';
import { FileCode2, FileText, FolderOpen, Pencil, Plus, Trash2, X } from 'lucide-react';
import { STUDIO_CORE_FILES } from '../model';
import type { StudioFile, WebsiteProject } from '../types';

interface StudioExplorerProps {
  project: WebsiteProject;
  activeFile: string;
  onSelectFile: (path: string) => void;
  onAddFile: (path: string) => boolean;
  onRenameFile?: (path: string, nextPath: string) => boolean;
  onDeleteFile?: (path: string) => boolean;
}

function FileIcon({ file }: { file: StudioFile }) {
  return file.language === 'markdown' ? (
    <FileText aria-hidden="true" />
  ) : (
    <FileCode2 aria-hidden="true" />
  );
}

export function StudioExplorer({
  project,
  activeFile,
  onSelectFile,
  onAddFile,
  onRenameFile,
  onDeleteFile,
}: StudioExplorerProps) {
  const [adding, setAdding] = useState(false);
  const [path, setPath] = useState('');
  const [error, setError] = useState('');
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renameError, setRenameError] = useState('');
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (onAddFile(path)) {
      setPath('');
      setAdding(false);
      setError('');
      onSelectFile(path.trim().replace(/^\.\//, ''));
    } else {
      setError(
        'Use a unique project-relative .html, .css, .js, .md, .json, .ts, .tsx, or .jsx filename.',
      );
    }
  };

  const startRename = (filePath: string) => {
    setRenaming(filePath);
    setRenameValue(filePath);
    setRenameError('');
    setConfirmingDelete(null);
  };

  const submitRename = (filePath: string) => {
    if (!onRenameFile) return;
    const next = renameValue.trim().replace(/^\.\//, '');
    if (next === filePath) {
      setRenaming(null);
      return;
    }
    if (onRenameFile(filePath, next)) {
      setRenaming(null);
      setRenameError('');
      if (filePath === activeFile) onSelectFile(next);
    } else {
      setRenameError('Use a unique, valid filename (core files keep their names).');
    }
  };

  const confirmDelete = (filePath: string) => {
    if (!onDeleteFile) return;
    if (onDeleteFile(filePath)) {
      setConfirmingDelete(null);
      if (filePath === activeFile) onSelectFile('index.html');
    }
  };

  return (
    <div className="studio-explorer">
      <div className="studio-panel-section-heading">
        <span>
          <FolderOpen aria-hidden="true" /> Project files
        </span>
        <button
          type="button"
          className="studio-icon-button studio-icon-button-small"
          aria-label={adding ? 'Cancel new file' : 'Add project file'}
          onClick={() => {
            setAdding((value) => !value);
            setError('');
          }}
        >
          {adding ? <X aria-hidden="true" /> : <Plus aria-hidden="true" />}
        </button>
      </div>
      {adding && (
        <form className="studio-new-file-form" onSubmit={submit}>
          <label htmlFor="studio-new-file">New filename</label>
          <input
            id="studio-new-file"
            value={path}
            onChange={(event) => setPath(event.target.value)}
            placeholder="about.html"
            autoFocus
          />
          {error && (
            <p className="studio-field-error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" className="studio-button studio-button-primary">
            Add file
          </button>
        </form>
      )}
      <nav className="studio-file-list" aria-label="Project files">
        {project.files.map((file) => {
          const isCore = STUDIO_CORE_FILES.has(file.path);
          const coreTitle = isCore
            ? 'Core project file — the preview is wired to this name'
            : undefined;
          if (renaming === file.path) {
            return (
              <form
                key={file.path}
                className="studio-file-rename-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  submitRename(file.path);
                }}
              >
                <input
                  aria-label={`Rename ${file.path}`}
                  value={renameValue}
                  autoFocus
                  onChange={(event) => setRenameValue(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      setRenaming(null);
                      setRenameError('');
                    }
                  }}
                />
                <button
                  type="submit"
                  className="studio-button studio-button-primary studio-button-small"
                >
                  Rename
                </button>
                <button
                  type="button"
                  className="studio-icon-button studio-icon-button-small"
                  aria-label="Cancel rename"
                  onClick={() => {
                    setRenaming(null);
                    setRenameError('');
                  }}
                >
                  <X aria-hidden="true" />
                </button>
                {renameError && (
                  <p className="studio-field-error" role="alert">
                    {renameError}
                  </p>
                )}
              </form>
            );
          }
          return (
            <div key={file.path} className="studio-file-row-wrap">
              <button
                type="button"
                className="studio-file-row"
                aria-current={file.path === activeFile ? 'page' : undefined}
                onClick={() => onSelectFile(file.path)}
              >
                <FileIcon file={file} />
                <span>{file.path}</span>
                <span className="studio-file-language">{file.language}</span>
              </button>
              {onRenameFile && !isCore && (
                <button
                  type="button"
                  className="studio-icon-button studio-icon-button-small studio-file-action"
                  aria-label={`Rename ${file.path}`}
                  title={`Rename ${file.path}`}
                  onClick={() => startRename(file.path)}
                >
                  <Pencil aria-hidden="true" />
                </button>
              )}
              {onDeleteFile && !isCore && confirmingDelete !== file.path && (
                <button
                  type="button"
                  className="studio-icon-button studio-icon-button-small studio-file-action"
                  aria-label={`Delete ${file.path}`}
                  title={`Delete ${file.path}`}
                  onClick={() => setConfirmingDelete(file.path)}
                >
                  <Trash2 aria-hidden="true" />
                </button>
              )}
              {isCore && (
                <span className="studio-core-badge" title={coreTitle}>
                  core
                </span>
              )}
              {confirmingDelete === file.path && (
                <span className="studio-delete-confirm" role="alert">
                  <span>Delete this file?</span>
                  <button
                    type="button"
                    className="studio-button studio-button-danger studio-button-small"
                    onClick={() => confirmDelete(file.path)}
                  >
                    Delete
                  </button>
                  <button
                    type="button"
                    className="studio-icon-button studio-icon-button-small"
                    aria-label="Keep file"
                    onClick={() => setConfirmingDelete(null)}
                  >
                    <X aria-hidden="true" />
                  </button>
                </span>
              )}
            </div>
          );
        })}
      </nav>
      <div className="studio-explorer-note">
        <span className="studio-status-dot" aria-hidden="true" />
        Stored in this browser
      </div>
    </div>
  );
}
