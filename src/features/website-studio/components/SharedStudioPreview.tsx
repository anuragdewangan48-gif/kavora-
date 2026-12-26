'use client';

import Link from 'next/link';
import { useMemo, useState, useSyncExternalStore } from 'react';
import { Download, Monitor, Smartphone, Tablet } from 'lucide-react';
import { toast } from 'sonner';
import { downloadStudioHtml } from '../io';
import { decodeStudioShareToken, readStudioShareToken } from '../share';
import type { StudioDevice } from '../types';
import { StudioPreview } from './StudioPreview';

function subscribeToHash(onChange: () => void): () => void {
  window.addEventListener('hashchange', onChange);
  return () => window.removeEventListener('hashchange', onChange);
}
function getHashSnapshot(): string | null {
  return readStudioShareToken(window.location.hash);
}
function getServerSnapshot(): null {
  return null;
}

export function SharedStudioPreview({ nonce }: { nonce?: string }) {
  const token = useSyncExternalStore(subscribeToHash, getHashSnapshot, getServerSnapshot);
  const project = useMemo(() => (token ? decodeStudioShareToken(token) : null), [token]);
  const [device, setDevice] = useState<StudioDevice>('desktop');

  if (!project) {
    return (
      <div className="studio-workspace studio-loading" role="alert">
        <div className="studio-inspector-empty">
          <h1>Preview link unavailable</h1>
          <p>This link does not contain a valid website project. Ask the sender for a new link.</p>
          <Link className="studio-button studio-button-primary" href="/studio">Open Website Studio</Link>
        </div>
      </div>
    );
  }

  const exportHtml = () => {
    try {
      downloadStudioHtml(project);
      toast.success('Self-contained HTML downloaded.');
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : 'The HTML download could not be started.');
    }
  };

  return (
    <div className="studio-workspace studio-shared">
      <header className="studio-topbar">
        <div className="studio-brand-group">
          <Link href="/studio" className="studio-brand" aria-label="Open Kavora Website Studio"><span>Kavora</span><strong>Shared preview</strong></Link>
        </div>
        <div className="studio-canvas-context"><span className="studio-status-dot" aria-hidden="true" />{project.name} · read only</div>
        <div className="studio-topbar-actions">
          <button type="button" className="studio-action-button" aria-label="Export HTML" onClick={exportHtml}><Download aria-hidden="true" /><span>Export HTML</span></button>
          <Link className="studio-action-button studio-action-publish" href="/studio">Open Studio</Link>
        </div>
      </header>
      <div className="studio-body">
        <main className="studio-center">
          <div className="studio-canvas-toolbar">
            <div className="studio-device-switch" role="group" aria-label="Shared preview viewport">
              {([{ id: 'desktop', label: 'Desktop', icon: <Monitor aria-hidden="true" /> }, { id: 'tablet', label: 'Tablet', icon: <Tablet aria-hidden="true" /> }, { id: 'mobile', label: 'Mobile', icon: <Smartphone aria-hidden="true" /> }] as const).map((item) => (
                <button type="button" key={item.id} className={device === item.id ? 'is-active' : ''} aria-pressed={device === item.id} onClick={() => setDevice(item.id)}>{item.icon}<span>{item.label}</span></button>
              ))}
            </div>
            <div className="studio-canvas-context">Sandboxed preview · no storage or project scripts</div>
          </div>
          <div className="studio-preview-workspace"><StudioPreview project={project} device={device} editing={false} nonce={nonce} /></div>
          <footer className="studio-preview-footer"><span>Read-only fragment · project scripts disabled</span><span>Not a public deployment</span></footer>
        </main>
      </div>
    </div>
  );
}
