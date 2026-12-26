'use client';

import { useState } from 'react';
import { FileCode2, FileText, FolderOpen, Plus, X } from 'lucide-react';
import type { StudioFile, WebsiteProject } from '../types';

interface StudioExplorerProps {
  project: WebsiteProject;
  activeFile: string;
  onSelectFile: (path: string) => void;
  onAddFile: (path: string) => boolean;
}

function FileIcon({ file }: { file: StudioFile }) {
  return file.language === 'markdown' ? <FileText aria-hidden="true" /> : <FileCode2 aria-hidden="true" />;
}

export function StudioExplorer({ project, activeFile, onSelectFile, onAddFile }: StudioExplorerProps) {
  const [adding, setAdding] = useState(false);
  const [path, setPath] = useState('');
  const [error, setError] = useState('');

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (onAddFile(path)) {
      setPath('');
      setAdding(false);
      setError('');
      onSelectFile(path.trim().replace(/^\.\//, ''));
    } else {
      setError('Use a unique project-relative .html, .css, .js, or .md filename.');
    }
  };

  return (
    <div className="studio-explorer">
      <div className="studio-panel-section-heading">
        <span><FolderOpen aria-hidden="true" /> Project files</span>
        <button
          type="button"
          className="studio-icon-button studio-icon-button-small"
          aria-label={adding ? 'Cancel new file' : 'Add project file'}
          onClick={() => { setAdding((value) => !value); setError(''); }}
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
          {error && <p className="studio-field-error" role="alert">{error}</p>}
          <button type="submit" className="studio-button studio-button-primary">Add file</button>
        </form>
      )}
      <nav className="studio-file-list" aria-label="Project files">
        {project.files.map((file) => (
          <button
            type="button"
            key={file.path}
            className="studio-file-row"
            aria-current={file.path === activeFile ? 'page' : undefined}
            onClick={() => onSelectFile(file.path)}
          >
            <FileIcon file={file} />
            <span>{file.path}</span>
            <span className="studio-file-language">{file.language}</span>
          </button>
        ))}
      </nav>
      <div className="studio-explorer-note">
        <span className="studio-status-dot" aria-hidden="true" />
        Stored in this browser
      </div>
    </div>
  );
}
