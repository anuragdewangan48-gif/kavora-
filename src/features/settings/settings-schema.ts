/**
 * Kavora user settings: shared types, defaults, merging, and the strict
 * validation schema used by the /api/settings route.
 *
 * The server owns the defaults; the client only ever sends partial patches.
 * Unknown keys are rejected everywhere.
 */

import { z } from 'zod';
import { MAX_SYSTEM_INSTRUCTIONS } from '@/lib/workspace-storage';

/** localStorage key for the instant-read settings cache. */
export const SETTINGS_CACHE_KEY = 'kavora.settings.v1';
/** Account-scoped recovery of unsynced edits across sign-out. */
export const pendingSettingsKey = (accountId: string) =>
  `${SETTINGS_CACHE_KEY}.pending.${accountId}`;

/** Maximum accepted request body size for PATCH /api/settings (8KB). */
export const SETTINGS_MAX_BODY_BYTES = 8 * 1024;

/** Upper bound for custom system instructions (mirrors workspace storage). */
export const SETTINGS_MAX_SYSTEM_INSTRUCTIONS = MAX_SYSTEM_INSTRUCTIONS;

export const THEME_VALUES = ['system', 'light', 'dark'] as const;
export const TEXT_SIZE_VALUES = ['small', 'default', 'large'] as const;
export const RESPONSE_STYLE_VALUES = ['concise', 'balanced', 'detailed'] as const;

export type ThemePreference = (typeof THEME_VALUES)[number];
export type TextSizePreference = (typeof TEXT_SIZE_VALUES)[number];
export type ResponseStyle = (typeof RESPONSE_STYLE_VALUES)[number];

export interface KavoraSettings {
  appearance: {
    theme: ThemePreference;
    textSize: TextSizePreference;
  };
  chat: {
    responseStyle: ResponseStyle;
    defaultExtendedThinking: boolean;
    webSearchDefault: boolean;
    deepResearchDefault: boolean;
    systemInstructions: string;
  };
}

/** Server-owned defaults. The client never invents its own. */
export const DEFAULT_SETTINGS: KavoraSettings = {
  appearance: { theme: 'light', textSize: 'default' },
  chat: {
    responseStyle: 'balanced',
    defaultExtendedThinking: false,
    webSearchDefault: false,
    deepResearchDefault: false,
    systemInstructions: '',
  },
};

/**
 * Strict patch schema: every field optional, unknown keys rejected at every
 * level. PATCH /api/settings validates request bodies against this.
 */
export const settingsPatchSchema = z.strictObject({
  appearance: z
    .strictObject({
      theme: z.enum(THEME_VALUES).optional(),
      textSize: z.enum(TEXT_SIZE_VALUES).optional(),
    })
    .optional(),
  chat: z
    .strictObject({
      responseStyle: z.enum(RESPONSE_STYLE_VALUES).optional(),
      defaultExtendedThinking: z.boolean().optional(),
      webSearchDefault: z.boolean().optional(),
      deepResearchDefault: z.boolean().optional(),
      systemInstructions: z.string().max(SETTINGS_MAX_SYSTEM_INSTRUCTIONS).optional(),
    })
    .optional(),
});

export type SettingsPatch = z.infer<typeof settingsPatchSchema>;

/** Settings reads and exports must agree on the legacy column precedence. */
export function storedSettingsData(row: { data?: unknown; settings?: unknown }): unknown {
  return row.settings ?? row.data ?? {};
}

/** Deep-merge a partial patch over a full settings object. */
export function mergeSettings(base: KavoraSettings, patch: SettingsPatch): KavoraSettings {
  return {
    appearance: { ...base.appearance, ...(patch.appearance ?? {}) },
    chat: { ...base.chat, ...(patch.chat ?? {}) },
  };
}

/**
 * Validate untrusted stored data (cache or database row) and merge it over
 * the server defaults. Malformed data falls back to the defaults.
 */
export function parseStoredSettings(data: unknown): KavoraSettings {
  const parsed = settingsPatchSchema.safeParse(data);
  if (!parsed.success) {
    return {
      appearance: { ...DEFAULT_SETTINGS.appearance },
      chat: { ...DEFAULT_SETTINGS.chat },
    };
  }
  return mergeSettings(DEFAULT_SETTINGS, parsed.data);
}

export const THEME_OPTIONS: ReadonlyArray<{ value: ThemePreference; label: string }> = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'System' },
];

export const TEXT_SIZE_OPTIONS: ReadonlyArray<{ value: TextSizePreference; label: string }> = [
  { value: 'small', label: 'Small' },
  { value: 'default', label: 'Default' },
  { value: 'large', label: 'Large' },
];

export const RESPONSE_STYLE_OPTIONS: ReadonlyArray<{ value: ResponseStyle; label: string }> = [
  { value: 'concise', label: 'Concise' },
  { value: 'balanced', label: 'Balanced' },
  { value: 'detailed', label: 'Detailed' },
];

export function themeLabel(theme: ThemePreference): string {
  return THEME_OPTIONS.find((option) => option.value === theme)?.label ?? 'System';
}

export function textSizeLabel(textSize: TextSizePreference): string {
  return TEXT_SIZE_OPTIONS.find((option) => option.value === textSize)?.label ?? 'Default';
}

export function responseStyleLabel(style: ResponseStyle): string {
  return RESPONSE_STYLE_OPTIONS.find((option) => option.value === style)?.label ?? 'Balanced';
}
