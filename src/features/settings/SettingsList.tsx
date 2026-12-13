'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import {
  BrainCircuit,
  CircleHelp,
  CreditCard,
  Database,
  Download,
  LogIn,
  LogOut,
  MessageSquareText,
  Mic,
  Palette,
  ShieldCheck,
  Trash2,
  Type,
  User,
  type LucideIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { SettingsCard } from './SettingsCard';
import { SettingsHeader } from './SettingsHeader';
import { SettingsRow } from './SettingsRow';
import { SettingsSearch } from './SettingsSearch';
import { BottomSheet, SheetOption } from './BottomSheet';
import { signOut, useSettings } from './use-settings';
import {
  RESPONSE_STYLE_OPTIONS,
  responseStyleLabel,
  themeLabel,
  type ResponseStyle,
} from './settings-schema';

interface SearchEntry {
  id: string;
  label: string;
  keywords: string;
  href: string;
  icon: LucideIcon;
}

/** Every row across every section, for live search. */
const SEARCH_INDEX: SearchEntry[] = [
  {
    id: 'profile',
    label: 'Profile',
    keywords: 'profile name display name account',
    href: '/settings/profile',
    icon: User,
  },
  {
    id: 'display-name',
    label: 'Display name',
    keywords: 'display name profile rename',
    href: '/settings/profile',
    icon: User,
  },
  {
    id: 'plan',
    label: 'Plan and usage',
    keywords: 'plan usage billing subscription free',
    href: '/settings/plan',
    icon: CreditCard,
  },
  {
    id: 'auth',
    label: 'Sign in',
    keywords: 'sign in sign out login logout account',
    href: '/settings/profile',
    icon: LogIn,
  },
  {
    id: 'personalize',
    label: 'Personalize Kavora',
    keywords: 'personalize tone instructions memory custom instructions',
    href: '/settings/personalize',
    icon: MessageSquareText,
  },
  {
    id: 'appearance',
    label: 'Appearance',
    keywords: 'appearance theme dark light system',
    href: '/settings/appearance',
    icon: Palette,
  },
  {
    id: 'theme',
    label: 'Theme',
    keywords: 'theme dark light system mode',
    href: '/settings/appearance',
    icon: Palette,
  },
  {
    id: 'text-size',
    label: 'Text size',
    keywords: 'text size font size small large',
    href: '/settings/appearance',
    icon: Type,
  },
  {
    id: 'response-style',
    label: 'Response style',
    keywords: 'response style concise balanced detailed tone',
    href: '/settings/personalize',
    icon: MessageSquareText,
  },
  {
    id: 'thinking-search',
    label: 'Thinking and search',
    keywords: 'thinking search extended thinking web search',
    href: '/settings/chat',
    icon: BrainCircuit,
  },
  {
    id: 'extended-thinking',
    label: 'Default extended thinking',
    keywords: 'extended thinking reasoning deep',
    href: '/settings/chat',
    icon: BrainCircuit,
  },
  {
    id: 'web-search',
    label: 'Default web search',
    keywords: 'web search default search internet',
    href: '/settings/chat',
    icon: BrainCircuit,
  },
  {
    id: 'voice',
    label: 'Voice',
    keywords: 'voice microphone speak listening',
    href: '/settings/voice',
    icon: Mic,
  },
  {
    id: 'data',
    label: 'Data controls',
    keywords: 'data export delete chats markdown',
    href: '/settings/data',
    icon: Database,
  },
  {
    id: 'export',
    label: 'Export chat as Markdown',
    keywords: 'export markdown download chat save',
    href: '/settings/data',
    icon: Download,
  },
  {
    id: 'delete',
    label: 'Delete all chats',
    keywords: 'delete all chats remove history clear reset',
    href: '/settings/data',
    icon: Trash2,
  },
  {
    id: 'privacy',
    label: 'Privacy',
    keywords: 'privacy data storage where stored',
    href: '/settings/privacy',
    icon: ShieldCheck,
  },
  {
    id: 'about',
    label: 'About and help',
    keywords: 'about help version',
    href: '/settings/about',
    icon: CircleHelp,
  },
];

function initialsFor(displayName: string): string {
  const parts = displayName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'K';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

export function SettingsList() {
  const { data, user, update, refreshUser } = useSettings();
  const [query, setQuery] = useState('');
  const [styleSheetOpen, setStyleSheetOpen] = useState(false);

  const displayName = user?.displayName ?? 'Guest';
  const normalizedQuery = query.trim().toLowerCase();
  const results = useMemo(() => {
    if (!normalizedQuery) return [];
    return SEARCH_INDEX.filter((entry) =>
      `${entry.label} ${entry.keywords}`.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery]);

  const handleSignOut = async () => {
    await signOut();
    refreshUser();
    toast.success('Signed out');
  };

  const pickResponseStyle = (style: ResponseStyle) => {
    update({ chat: { responseStyle: style } });
    setStyleSheetOpen(false);
  };

  return (
    <div className="kv-settings-page">
      <SettingsHeader title="Settings" backHref="/" />
      <SettingsSearch value={query} onChange={setQuery} />

      {normalizedQuery ? (
        results.length > 0 ? (
          <div className="kv-settings-cards">
            <SettingsCard label="Search results">
              {results.map((entry) => (
                <SettingsRow
                  key={entry.id}
                  label={entry.label}
                  icon={entry.icon}
                  href={entry.href}
                />
              ))}
            </SettingsCard>
          </div>
        ) : (
          <p className="kv-settings-empty" role="status">
            No settings found
          </p>
        )
      ) : (
        <div className="kv-settings-cards">
          <SettingsCard label="Account">
            <SettingsRow
              label="Profile"
              value={displayName}
              avatarInitials={initialsFor(displayName)}
              href="/settings/profile"
            />
            <SettingsRow label="Plan and usage" icon={CreditCard} href="/settings/plan" />
            {user ? (
              <SettingsRow
                label="Sign out"
                value={user.email ?? undefined}
                icon={LogOut}
                onClick={() => void handleSignOut()}
              />
            ) : (
              <SettingsRow label="Sign in" icon={LogIn} href="/settings/profile" />
            )}
          </SettingsCard>

          <SettingsCard label="Personalize">
            <Link
              href="/settings/personalize"
              className="kv-settings-feature"
              aria-label="Personalize Kavora"
            >
              <span className="kv-settings-feature-title">Personalize Kavora</span>
              <span className="kv-settings-feature-subtitle">Tone and instructions</span>
            </Link>
          </SettingsCard>

          <SettingsCard label="Preferences">
            <SettingsRow
              label="Appearance"
              value={themeLabel(data.appearance.theme)}
              icon={Palette}
              href="/settings/appearance"
            />
            <SettingsRow
              label="Response style"
              value={responseStyleLabel(data.chat.responseStyle)}
              icon={MessageSquareText}
              onClick={() => setStyleSheetOpen(true)}
            />
            <SettingsRow label="Thinking and search" icon={BrainCircuit} href="/settings/chat" />
            <SettingsRow label="Voice" icon={Mic} href="/settings/voice" />
            <SettingsRow label="Data controls" icon={Database} href="/settings/data" />
            <SettingsRow label="Privacy" icon={ShieldCheck} href="/settings/privacy" />
            <SettingsRow label="About and help" icon={CircleHelp} href="/settings/about" />
          </SettingsCard>
        </div>
      )}

      <div className="kv-settings-fade" aria-hidden="true" />
      <BottomSheet
        open={styleSheetOpen}
        onClose={() => setStyleSheetOpen(false)}
        title="Response style"
        listRole="radiogroup"
      >
        {RESPONSE_STYLE_OPTIONS.map((option) => (
          <SheetOption
            key={option.value}
            label={option.label}
            selected={data.chat.responseStyle === option.value}
            onSelect={() => pickResponseStyle(option.value)}
          />
        ))}
      </BottomSheet>
    </div>
  );
}
