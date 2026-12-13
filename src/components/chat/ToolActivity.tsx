'use client';
import { CheckCircle2, Loader2, XCircle } from 'lucide-react';
import type { MessageToolActivity } from '@/types/workspace';

/**
 * A fixed, human verb per provider. This is UI copy, never provider text: the
 * label a frame carries is already safe, and this table only decides how the
 * *running* state reads ("Checking GitHub…").
 */
const PROVIDER_VERBS: Readonly<Record<string, string>> = {
  github: 'Checking GitHub',
  linear: 'Checking Linear',
  supabase: 'Checking Supabase',
  vercel: 'Checking Vercel',
  figma: 'Checking Figma',
  notion: 'Checking Notion',
  slack: 'Checking Slack',
};

const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  github: 'GitHub',
  linear: 'Linear',
  supabase: 'Supabase',
  vercel: 'Vercel',
  figma: 'Figma',
  notion: 'Notion',
  slack: 'Slack',
  plugin: 'Connected app',
};

/** "Checking GitHub…" — the running headline for one tool activity. */
export function runningToolLabel(activity: MessageToolActivity): string {
  const verb = PROVIDER_VERBS[activity.provider];
  const name = PROVIDER_NAMES[activity.provider] ?? activity.provider;
  // A provider we have no verb for still gets a named line, never a bare sweep.
  return `${verb ?? `Checking ${name}`}…`;
}

const providerName = (provider: string) => PROVIDER_NAMES[provider] ?? provider;

/**
 * The live activity line shown while a connected plugin runs.
 *
 * It replaces the generic thinking sweep (one active indicator at a time), stays
 * plain readable content rather than a second live region, and animates only a
 * transform so it costs nothing per frame.
 */
export function ToolActivityLine({ activity }: { activity: MessageToolActivity }) {
  return (
    <div
      className="kv-tool-activity"
      data-tool-activity="running"
      data-streaming-indicator="true"
      data-provider={activity.provider}
    >
      <Loader2 className="kv-tool-activity-spinner" aria-hidden="true" focusable="false" />
      <span className="kv-tool-activity-label">{runningToolLabel(activity)}</span>
      <span className="kv-tool-activity-detail">{activity.label}</span>
    </div>
  );
}

/**
 * The completed (and failed) plugin calls of a turn, rendered inside the
 * existing "Show progress" disclosure so a finished answer can still be
 * inspected without adding chrome to the reading surface.
 */
export function ToolActivitySteps({ activities }: { activities: readonly MessageToolActivity[] }) {
  if (activities.length === 0) return null;
  return (
    <ol className="kv-tool-steps">
      {activities.map((activity) => (
        <li
          key={`${activity.name}-${activity.label}`}
          className="kv-tool-step"
          data-tool-step-state={activity.state}
        >
          {activity.state === 'failed' ? (
            <XCircle className="kv-tool-step-icon" aria-hidden="true" focusable="false" />
          ) : activity.state === 'skipped' ? (
            <Loader2 className="kv-tool-step-icon" aria-hidden="true" focusable="false" />
          ) : (
            <CheckCircle2 className="kv-tool-step-icon" aria-hidden="true" focusable="false" />
          )}
          <span className="kv-tool-step-label">
            {activity.label}
            {activity.state === 'failed' && activity.reason && (
              <span className="kv-tool-step-reason">{activity.reason}</span>
            )}
          </span>
          <span className="kv-tool-step-meta">
            {activity.state === 'failed'
              ? 'Failed'
              : activity.state === 'skipped'
                ? 'Skipped'
                : 'Done'}
            {activity.durationMs !== undefined ? ` · ${activity.durationMs} ms` : ''}
          </span>
          <span className="sr-only">{providerName(activity.provider)}</span>
        </li>
      ))}
    </ol>
  );
}
