import { createStudioDiff } from '../model';
import type { WebsiteProject } from '../types';

export function StudioDiff({ before, after }: { before: WebsiteProject; after: WebsiteProject }) {
  const files = createStudioDiff(before, after);
  if (files.length === 0) {
    return <p className="studio-diff-empty">No file changes to preview.</p>;
  }
  return (
    <div className="studio-diff" aria-label="Change preview">
      {files.map((file) => (
        <section className="studio-diff-file" key={file.path}>
          <header><span>{file.path}</span><span>{file.truncated ? 'Preview truncated' : 'Changed file'}</span></header>
          <div className="studio-diff-lines">
            {file.lines.map((line, index) => (
              <div className={`studio-diff-line studio-diff-${line.type}`} key={`${index}:${line.text}`}>
                <span aria-hidden="true">{line.type === 'addition' ? '+' : line.type === 'deletion' ? '−' : ' '}</span>
                <code>{line.text || ' '}</code>
              </div>
            ))}
          </div>
          {file.truncated && <p className="studio-diff-note">Showing the first 120 diff lines. The full file is applied on acceptance.</p>}
        </section>
      ))}
    </div>
  );
}
