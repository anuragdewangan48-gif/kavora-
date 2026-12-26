'use client';

import { useEffect, useMemo, useRef } from 'react';
import {
  buildInteractiveStudioPreviewDocument,
  buildStudioPreviewDocument,
  describeStudioElement,
  getStudioFile,
  sanitizeStudioStyleValues,
} from '../model';
import type { StudioDevice, StudioSelection, WebsiteProject } from '../types';

interface StudioPreviewProps {
  project: WebsiteProject;
  device: StudioDevice;
  editing: boolean;
  /** Run the project's own JavaScript in the sandboxed frame (no network). */
  interactive?: boolean;
  selectedId?: string | null;
  onSelect?: (selection: StudioSelection) => void;
  nonce?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/** A sandboxed, opaque-origin document. Only this frame can select elements. */
export function StudioPreview({
  project,
  device,
  editing,
  interactive = false,
  selectedId = null,
  onSelect,
  nonce,
}: StudioPreviewProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const document = useMemo(
    () => (interactive && !editing ? buildInteractiveStudioPreviewDocument(project) : buildStudioPreviewDocument(project, editing, nonce)),
    [project, editing, interactive, nonce],
  );

  const paintSelection = useMemo(
    () => (id: string | null) => {
      frameRef.current?.contentWindow?.postMessage(
        { type: 'kavora-studio-selection', id },
        '*',
      );
    },
    [],
  );

  useEffect(() => {
    paintSelection(selectedId);
  }, [paintSelection, selectedId, document]);

  useEffect(() => {
    if (!editing || !onSelect) return;
    const receiveSelection = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow || !isRecord(event.data)) return;
      if (event.data.type !== 'kavora-studio-select' || typeof event.data.id !== 'string') return;
      if (!/^[A-Za-z0-9_-]{1,120}$/.test(event.data.id)) return;
      const html = getStudioFile(project, 'index.html')?.content;
      if (!html) return;
      const descriptor = describeStudioElement(html, event.data.id);
      if (!descriptor) return;
      onSelect({
        ...descriptor,
        styles: sanitizeStudioStyleValues(event.data.styles),
      });
    };
    window.addEventListener('message', receiveSelection);
    return () => window.removeEventListener('message', receiveSelection);
  }, [editing, onSelect, project]);

  return (
    <div className={`studio-preview-stage studio-preview-device-${device}`} data-studio-preview={device}>
      <iframe
        ref={frameRef}
        className="studio-preview-frame"
        title={`${project.name} ${interactive ? 'interactive website preview' : 'isolated website preview'}`}
        sandbox={editing || interactive ? 'allow-scripts' : ''}
        referrerPolicy="no-referrer"
        srcDoc={document}
        onLoad={() => paintSelection(selectedId)}
      />
    </div>
  );
}
