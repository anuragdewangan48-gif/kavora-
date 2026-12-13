'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  File,
  FileArchive,
  FileImage,
  FileSpreadsheet,
  FileText,
  Loader2,
  Presentation,
  RotateCcw,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  attachmentInputAccept,
  revokeAttachmentPreviews,
  uploadAttachments,
} from '@/features/attachments/client';
import {
  MAX_ATTACHMENTS,
  sanitizeAttachmentName,
  validateAttachment,
  validateAttachmentBatch,
  type AttachmentKind,
  type ProcessedAttachment,
} from '@/features/attachments/contracts';

type TrayStatus = 'uploading' | 'processing' | 'ready' | 'error';

type TrayItem = {
  id: string;
  file: File;
  name: string;
  kind: AttachmentKind;
  size: number;
  status: TrayStatus;
  progress: number;
  previewUrl?: string;
  processed?: ProcessedAttachment;
  error?: string;
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function FileKindIcon({ kind }: { kind: AttachmentKind }) {
  const className = 'h-4 w-4';
  if (kind === 'image') return <FileImage className={className} aria-hidden="true" />;
  if (kind === 'archive') return <FileArchive className={className} aria-hidden="true" />;
  if (kind === 'spreadsheet') return <FileSpreadsheet className={className} aria-hidden="true" />;
  if (kind === 'presentation') return <Presentation className={className} aria-hidden="true" />;
  if (kind === 'text') return <FileText className={className} aria-hidden="true" />;
  return <File className={className} aria-hidden="true" />;
}

function statusLabel(item: TrayItem): string {
  if (item.status === 'error') return item.error ?? 'Upload failed.';
  if (item.status === 'ready') {
    const processed = item.processed;
    const details = [
      formatBytes(item.size),
      processed?.pageCount
        ? `${processed.pageCount} page${processed.pageCount === 1 ? '' : 's'}`
        : '',
      processed?.slideCount
        ? `${processed.slideCount} slide${processed.slideCount === 1 ? '' : 's'}`
        : '',
      processed?.sheetNames?.length
        ? `${processed.sheetNames.length} sheet${processed.sheetNames.length === 1 ? '' : 's'}`
        : '',
      processed?.entryCount !== undefined ? `${processed.entryCount} entries` : '',
    ].filter(Boolean);
    return details.join(' · ');
  }
  if (item.status === 'uploading') return `Uploading ${Math.round(item.progress)}%`;
  return 'Extracting text and preparing images…';
}

export function AttachmentTray({
  attachments,
  onChange,
  onBusyChange,
  resetSignal = 0,
  openSignal = 0,
  disabled = false,
}: {
  attachments: ProcessedAttachment[];
  onChange: (attachments: ProcessedAttachment[]) => void;
  onBusyChange?: (busy: boolean) => void;
  /** Increment to clear every chip after a successful send. */
  resetSignal?: number;
  /** Increment to open the native file picker from a menu item. */
  openSignal?: number;
  disabled?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const lastHandledOpenSignal = useRef(0);
  const [items, setItems] = useState<TrayItem[]>([]);
  const [dragging, setDragging] = useState(false);
  const itemsRef = useRef<TrayItem[]>([]);
  const attachmentsRef = useRef(attachments);
  const onChangeRef = useRef(onChange);

  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    if (openSignal === 0 || openSignal === lastHandledOpenSignal.current) return;
    lastHandledOpenSignal.current = openSignal;
    if (disabled) return;
    input.current?.click();
  }, [openSignal, disabled]);

  const commit = useCallback((next: TrayItem[]) => {
    itemsRef.current = next;
    setItems(next);
    onChangeRef.current(
      next.flatMap((item) => (item.status === 'ready' && item.processed ? [item.processed] : [])),
    );
  }, []);

  useEffect(() => {
    if (resetSignal === 0) return;
    for (const item of itemsRef.current) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    // Syncing with the parent-driven reset signal requires one state write.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    commit([]);
  }, [resetSignal, commit]);

  const updateItem = useCallback(
    (id: string, patch: Partial<TrayItem>) => {
      const next = itemsRef.current.map((item) => (item.id === id ? { ...item, ...patch } : item));
      commit(next);
    },
    [commit],
  );

  const upload = useCallback(
    async (item: TrayItem) => {
      try {
        const [processed] = await uploadAttachments([item.file], {
          onProgress: ({ loaded, total }) => {
            updateItem(item.id, {
              status: 'uploading',
              progress: total ? (loaded / total) * 100 : 0,
            });
          },
        });
        if (!processed) throw new Error('The server returned no attachment data.');
        if (!itemsRef.current.some((candidate) => candidate.id === item.id)) return;
        updateItem(item.id, { status: 'ready', progress: 100, processed, error: undefined });
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        if (!itemsRef.current.some((candidate) => candidate.id === item.id)) return;
        updateItem(item.id, {
          status: 'error',
          error: error instanceof Error ? error.message : 'The file could not be processed.',
        });
      }
    },
    [updateItem],
  );

  const add = useCallback(
    async (files: File[]) => {
      const existing = itemsRef.current.length;
      const room = Math.max(0, MAX_ATTACHMENTS - existing);
      if (room === 0) {
        toast.error(`Attach up to ${MAX_ATTACHMENTS} files at once.`);
        return;
      }
      const accepted: TrayItem[] = [];
      const errors: string[] = [];
      for (const file of files.slice(0, room)) {
        const validation = validateAttachment(file);
        if (!validation.ok) {
          errors.push(validation.message);
          continue;
        }
        accepted.push({
          id: crypto.randomUUID(),
          file,
          name: sanitizeAttachmentName(file.name),
          kind: validation.kind,
          size: file.size,
          status: 'uploading',
          progress: 0,
          ...(file.type.startsWith('image/') ? { previewUrl: URL.createObjectURL(file) } : {}),
        });
      }
      if (files.length > room)
        errors.push(`Only ${room} more file${room === 1 ? '' : 's'} can be attached.`);
      const batchErrors = validateAttachmentBatch([
        ...itemsRef.current.map((item) => item.file),
        ...accepted.map((item) => item.file),
      ]);
      if (batchErrors.length) {
        for (const item of accepted)
          revokeAttachmentPreviews([
            {
              id: item.id,
              name: item.name,
              mimeType: item.file.type,
              size: item.size,
              kind: item.kind,
              status: 'error',
              previewUrl: item.previewUrl,
            },
          ]);
        toast.error(batchErrors[0] ?? 'Those files cannot be attached together.');
        return;
      }
      if (errors.length) toast.error(errors[0]!);
      if (accepted.length === 0) return;
      commit([...itemsRef.current, ...accepted]);
      for (const item of accepted) await upload(item);
    },
    [commit, upload],
  );

  useEffect(() => {
    onBusyChange?.(
      items.some((item) => item.status === 'uploading' || item.status === 'processing'),
    );
  }, [items, onBusyChange]);

  useEffect(
    () => () => {
      revokeAttachmentPreviews(
        itemsRef.current.map((item) => ({
          id: item.id,
          name: item.name,
          mimeType: item.file.type,
          size: item.size,
          kind: item.kind,
          status: 'ready',
          previewUrl: item.previewUrl,
        })),
      );
    },
    [],
  );

  useEffect(() => {
    const hasFiles = (event: DragEvent) =>
      Array.from(event.dataTransfer?.types ?? []).includes('Files');
    const onDragEnter = (event: DragEvent) => {
      if (!hasFiles(event) || disabled) return;
      event.preventDefault();
      setDragging(true);
    };
    const onDragOver = (event: DragEvent) => {
      if (hasFiles(event) && !disabled) event.preventDefault();
    };
    const onDragLeave = (event: DragEvent) => {
      if (!event.relatedTarget || (event.relatedTarget as Node).nodeType === 1) setDragging(false);
    };
    const onDrop = (event: DragEvent) => {
      if (!hasFiles(event) || disabled) return;
      event.preventDefault();
      setDragging(false);
      void add(Array.from(event.dataTransfer?.files ?? []));
    };
    document.addEventListener('dragenter', onDragEnter);
    document.addEventListener('dragover', onDragOver);
    document.addEventListener('dragleave', onDragLeave);
    document.addEventListener('drop', onDrop);
    return () => {
      document.removeEventListener('dragenter', onDragEnter);
      document.removeEventListener('dragover', onDragOver);
      document.removeEventListener('dragleave', onDragLeave);
      document.removeEventListener('drop', onDrop);
    };
  }, [add, disabled]);

  useEffect(() => {
    const paste = (event: ClipboardEvent) => {
      if (disabled) return;
      const files = Array.from(event.clipboardData?.files ?? []);
      if (files.length) {
        event.preventDefault();
        void add(files);
      }
    };
    document.addEventListener('paste', paste);
    return () => document.removeEventListener('paste', paste);
  }, [add, disabled]);

  function remove(id: string) {
    const item = itemsRef.current.find((candidate) => candidate.id === id);
    if (item?.previewUrl) URL.revokeObjectURL(item.previewUrl);
    commit(itemsRef.current.filter((candidate) => candidate.id !== id));
  }

  return (
    <div className="contents">
      <input
        ref={input}
        type="file"
        hidden
        className="!hidden focus:ring-0 focus:outline-none"
        multiple
        accept={attachmentInputAccept}
        aria-label="Choose photos and files"
        onChange={(event) => {
          void add(Array.from(event.target.files ?? []));
          event.currentTarget.value = '';
        }}
      />
      {items.length > 0 && (
        <div
          aria-label="Attached files"
          className="flex max-w-full gap-2 overflow-x-auto px-1 py-2"
        >
          {items.map((item) => (
            <div
              key={item.id}
              className="flex min-w-0 max-w-72 items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-sm"
              title={item.status === 'error' ? item.error : item.name}
            >
              {item.previewUrl && item.kind === 'image' ? (
                <img
                  src={item.previewUrl}
                  alt=""
                  className="h-9 w-9 shrink-0 rounded-lg object-cover"
                />
              ) : item.processed?.imageDataUrl ? (
                <img
                  src={item.processed.imageDataUrl}
                  alt=""
                  className="h-9 w-9 shrink-0 rounded-lg object-cover"
                />
              ) : (
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-[var(--muted)]">
                  <FileKindIcon kind={item.kind} />
                </span>
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{item.name}</span>
                <span
                  className={
                    item.status === 'error'
                      ? 'block truncate text-xs text-[var(--danger)]'
                      : 'block truncate text-xs text-[var(--muted-foreground)]'
                  }
                >
                  {statusLabel(item)}
                </span>
                {item.status === 'uploading' && (
                  <span className="mt-1 block h-1 overflow-hidden rounded-full bg-[var(--border)]">
                    <span
                      className="block h-full rounded-full bg-[var(--accent)] transition-[width]"
                      style={{ width: `${Math.max(4, item.progress)}%` }}
                    />
                  </span>
                )}
              </span>
              {item.status === 'uploading' && (
                <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
              )}
              {item.status === 'ready' && (
                <CheckCircle2
                  className="h-4 w-4 shrink-0 text-[var(--success)]"
                  aria-hidden="true"
                />
              )}
              {item.status === 'error' && (
                <button
                  type="button"
                  aria-label={`Retry ${item.name}`}
                  onClick={() => {
                    updateItem(item.id, { status: 'uploading', progress: 0, error: undefined });
                    void upload(item);
                  }}
                >
                  <RotateCcw className="h-4 w-4" aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                aria-label={`Remove ${item.name}`}
                onClick={() => remove(item.id)}
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}
      <div
        aria-hidden={!dragging}
        className={
          dragging
            ? 'fixed inset-4 z-50 grid place-items-center rounded-3xl border-2 border-dashed border-[var(--accent)] bg-[var(--surface)]/95 text-lg font-medium'
            : 'pointer-events-none fixed inset-0'
        }
      >
        {dragging ? 'Drop photos, documents, and archives here' : null}
      </div>
    </div>
  );
}
