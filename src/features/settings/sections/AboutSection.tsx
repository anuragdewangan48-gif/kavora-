import { SettingsCard } from '../SettingsCard';
import { SettingsHeader } from '../SettingsHeader';
import { SettingsRow } from '../SettingsRow';

export function AboutSection({ version }: { version: string }) {
  return (
    <div className="kv-settings-page">
      <SettingsHeader title="About and help" backHref="/settings" />
      <div className="kv-settings-cards">
        <SettingsCard label="About">
          <SettingsRow label="Version" value={version} />
        </SettingsCard>
        <p className="kv-settings-note">
          Kavora is a focused workspace for live chat and web search.
        </p>
      </div>
    </div>
  );
}
