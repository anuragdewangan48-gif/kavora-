'use client';

import { SettingsCard } from '../SettingsCard';
import { SettingsHeader } from '../SettingsHeader';
import { DeleteAllChats } from './DeleteAllChats';

export function PrivacySection() {
  return (
    <div className="kv-settings-page">
      <SettingsHeader title="Privacy" backHref="/settings" />
      <div className="kv-settings-cards">
        <SettingsCard label="Danger zone">
          <DeleteAllChats />
        </SettingsCard>
      </div>
    </div>
  );
}
