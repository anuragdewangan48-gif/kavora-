import { memo } from 'react';
import { Check, ChevronDown, PanelLeftOpen, Shield } from 'lucide-react';
import { Button, DropdownMenu, MenuItem, Tooltip } from '@/components/ui';
import { models } from '@/config/models';
import { isAutomaticModelId, normalizeModelSelectionId } from '@/lib/models';
import type { Message } from '@/types/workspace';

type TopBarProps = {
  collapsed: boolean;
  modelId: string;
  toggle: () => void;
  selectModel: (id: string) => void;
  threadTitle?: string;
  /**
   * @deprecated Unused. Never read by TopBar and intentionally excluded from
   * the memo comparator. Kept optional only so existing callers type-check;
   * stop passing it and delete it in a follow-up.
   */
  messages?: Message[];
  showModelPicker?: boolean;
  openSearch?: () => void;
  privateMode?: boolean;
  onTogglePrivate?: () => void;
};

function areTopBarPropsEqual(prev: TopBarProps, next: TopBarProps): boolean {
  return (
    prev.collapsed === next.collapsed &&
    prev.modelId === next.modelId &&
    prev.threadTitle === next.threadTitle &&
    prev.showModelPicker === next.showModelPicker &&
    prev.openSearch === next.openSearch &&
    prev.privateMode === next.privateMode &&
    prev.onTogglePrivate === next.onTogglePrivate &&
    prev.toggle === next.toggle &&
    prev.selectModel === next.selectModel
  );
}

export const TopBar = memo(function TopBar({
  collapsed,
  modelId,
  toggle,
  selectModel,
  threadTitle,
  showModelPicker = true,
  privateMode = false,
  onTogglePrivate,
}: TopBarProps) {
  const normalizedModelId = normalizeModelSelectionId(modelId) ?? modelId;
  const selectedModel = models.find((model) => model.id === normalizedModelId);
  const automaticDefault = isAutomaticModelId(normalizedModelId);
  const activeModelName =
    selectedModel?.name ?? (automaticDefault ? 'Kavora' : `${modelId} (unavailable)`);
  return (
    <header
      className="topbar kv-topbar flex min-w-0 shrink-0 items-center justify-between gap-2 bg-[var(--bg)] pt-[env(safe-area-inset-top)]"
      aria-label="Workspace controls"
    >
      <div className="topbar-side flex shrink-0 items-center gap-1.5">
        <Tooltip label="Toggle sidebar">
          <Button
            className={`icon kv-icon-button ${collapsed ? '' : 'kv-mobile-only'}`}
            aria-label="Open sidebar"
            onClick={toggle}
          >
            <PanelLeftOpen className="h-4 w-4 shrink-0" aria-hidden="true" />
          </Button>
        </Tooltip>
        {showModelPicker && (
          <DropdownMenu
            trigger={
              <Button
                className="action kv-model-picker flex items-center"
                aria-label="Select model"
              >
                <span className="truncate">{activeModelName}</span>
                <ChevronDown className="kv-model-chevron h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              </Button>
            }
          >
            {models.map((m) => (
              <MenuItem key={m.id} onSelect={() => selectModel(m.id)}>
                <span className="kv-model-option">
                  <span className="kv-model-name">{m.name}</span>
                  <small>{m.description}</small>
                </span>
                {m.id === normalizedModelId && (
                  <Check className="kv-model-check h-4 w-4 shrink-0" aria-label="Selected" />
                )}
              </MenuItem>
            ))}
          </DropdownMenu>
        )}
        {!selectedModel && !automaticDefault && (
          <span role="status" className="kv-model-unavailable">
            Saved model unavailable; select another model to send.
          </span>
        )}
      </div>
      {threadTitle && (
        <span
          className="topbar-title min-w-0 flex-1 truncate text-center"
          data-testid="topbar-thread-title"
        >
          {threadTitle}
        </span>
      )}
      {onTogglePrivate && (
        <Button
          className="action kv-private-toggle flex items-center gap-2 px-3"
          aria-label={privateMode ? 'Exit private chat' : 'Start private chat'}
          aria-pressed={privateMode}
          onClick={onTogglePrivate}
        >
          <Shield className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{privateMode ? 'Exit private' : 'Private'}</span>
        </Button>
      )}
    </header>
  );
}, areTopBarPropsEqual);
