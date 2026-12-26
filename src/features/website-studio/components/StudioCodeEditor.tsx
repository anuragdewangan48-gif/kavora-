'use client';

import { useState } from 'react';
import { Check, Copy, FileCode2 } from 'lucide-react';
import { MAX_STUDIO_FILE_CONTENT } from '../model';
import { copyStudioText } from '../io';
import type { WebsiteProject } from '../types';

interface StudioCodeEditorProps {
  project: WebsiteProject;
  activeFile: string;
  onFileChange: (path: string, content: string) => boolean;
}

export function StudioCodeEditor({ project, activeFile, onFileChange }: StudioCodeEditorProps) {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'error'>('idle');
  const file = project.files.find((entry) => entry.path === activeFile) ?? project.files[0];
  if (!file) return null;
  const lineCount = file.content.split('\n').length;

  const copy = async () => {
    try {
      await copyStudioText(file.content);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('error');
    }
  };

  return (
    <section className="studio-code-editor" aria-label="Project code editor" data-studio-code-editor>
      <header className="studio-code-toolbar">
        <div className="studio-code-file">
          <FileCode2 aria-hidden="true" />
          <span>{file.path}</span>
          <span className="studio-muted">{file.language}</span>
        </div>
        <div className="studio-code-actions">
          <span className="studio-muted">{lineCount} lines</span>
          <button type="button" className="studio-text-button" onClick={() => void copy()}>
            {copyStatus === 'copied' ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
            {copyStatus === 'copied' ? 'Copied' : copyStatus === 'error' ? 'Copy failed' : 'Copy file'}
          </button>
        </div>
      </header>
      <div className="studio-code-scroll">
        <textarea
          className="studio-code-input"
          aria-label={`Code for ${file.path}`}
          value={file.content}
          maxLength={MAX_STUDIO_FILE_CONTENT}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(event) => onFileChange(file.path, event.target.value)}
        />
      </div>
      <footer className="studio-code-footer">
        <span className="studio-save-dot" aria-hidden="true" />
        Changes save locally and update the preview immediately.
      </footer>
    </section>
  );
}
