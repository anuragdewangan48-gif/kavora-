'use client';
import { Dialog as D, DropdownMenu as M, Tooltip as T, ScrollArea as S } from 'radix-ui';
import { X } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
export function Button(props: ComponentProps<'button'>) {
  return <button type="button" {...props} />;
}
export function Input(props: ComponentProps<'input'>) {
  return <input {...props} />;
}
export function Tooltip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <T.Provider delayDuration={300}>
      <T.Root>
        <T.Trigger asChild>{children}</T.Trigger>
        <T.Portal>
          <T.Content className="tooltip kv-tooltip" sideOffset={6}>
            {label}
          </T.Content>
        </T.Portal>
      </T.Root>
    </T.Provider>
  );
}
export function Dialog({
  open,
  onOpenChange,
  title,
  children,
  drawer = false,
  contentClassName = '',
  onOpenAutoFocus,
  onCloseAutoFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  children: ReactNode;
  drawer?: boolean;
  contentClassName?: string;
  /** Optional focus hook when the dialog opens (non-drawer dialogs). */
  onOpenAutoFocus?: (event: Event) => void;
  /** Optional focus hook when the dialog closes — e.g. to keep focus in a
   *  field the close just filled instead of returning it to the trigger. */
  onCloseAutoFocus?: (event: Event) => void;
}) {
  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <D.Overlay className="overlay kv-overlay" />
        <D.Content
          aria-describedby={undefined}
          className={`${drawer ? 'dialog drawer kv-dialog kv-drawer' : 'dialog kv-dialog'} ${contentClassName}`}
          onOpenAutoFocus={
            drawer
              ? (event) => {
                  // Autofocusing the tooltip-wrapped collapse button would open
                  // its tooltip and consume the first Escape intended to close
                  // the drawer. Start on the primary navigation action instead.
                  event.preventDefault();
                  const content = event.target;
                  if (content instanceof HTMLElement) {
                    content.querySelector<HTMLButtonElement>('.sidebar-new-thread')?.focus();
                  }
                }
              : onOpenAutoFocus
          }
          onCloseAutoFocus={onCloseAutoFocus}
        >
          <D.Title className={drawer ? 'sr-only' : 'dialog-title kv-dialog-title'}>{title}</D.Title>
          <D.Close asChild>
            <Button className="icon kv-icon-button dialog-close" aria-label="Close dialog">
              <X />
            </Button>
          </D.Close>
          {children}
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
export function DropdownMenu({ trigger, children, align = 'start', contentClassName = '' }: { trigger: ReactNode; children: ReactNode; align?: 'start' | 'center' | 'end'; contentClassName?: string }) {
  return (
    <M.Root>
      <M.Trigger asChild>{trigger}</M.Trigger>
      <M.Portal>
        <M.Content className={`menu kv-menu ${contentClassName}`} align={align} sideOffset={6} collisionPadding={12}>
          {children}
        </M.Content>
      </M.Portal>
    </M.Root>
  );
}
export function MenuItem({ children, onSelect, className = '', selected }: { children: ReactNode; onSelect: () => void; className?: string; selected?: boolean }) {
  return (
    <M.Item className={`menu-item kv-menu-item ${className}`} data-selected={selected ? 'true' : undefined} onSelect={onSelect}>
      {children}
    </M.Item>
  );
}
export function ScrollArea({ children }: { children: ReactNode }) {
  return (
    <S.Root className="scroll">
      <S.Viewport className="scroll-viewport kv-scroll-viewport">{children}</S.Viewport>
      <S.Scrollbar orientation="vertical" className="scrollbar kv-scrollbar">
        <S.Thumb className="scroll-thumb kv-scroll-thumb" />
      </S.Scrollbar>
    </S.Root>
  );
}
