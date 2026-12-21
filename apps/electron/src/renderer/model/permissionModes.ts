import { currentLocale, translate } from '../i18n/locale';

export interface PermissionModeOption {
  id: 'default' | 'auto' | 'bypassPermissions';
  label: string;
  shortLabel: string;
  description: string;
  icon: 'hand' | 'shieldCheck' | 'shieldAlert';
  danger?: boolean;
}

export const PERMISSION_MODE_OPTIONS: readonly PermissionModeOption[] = [
  { id: 'default', label: 'Ask for approval', shortLabel: 'Ask', description: 'Ask before edits, commands, and external actions', icon: 'hand' },
  { id: 'auto', label: 'Approve for me', shortLabel: 'Auto', description: 'Automatically approve safe actions and ask on risk', icon: 'shieldCheck' },
  { id: 'bypassPermissions', label: 'Full access', shortLabel: 'Full access', description: 'Unrestricted access to tools and files on this computer', icon: 'shieldAlert', danger: true },
];

/** Build display copy at render time so an interface-language change is reflected immediately. */
export function permissionModeOptions(locale = currentLocale()): readonly PermissionModeOption[] {
  const keys: Record<PermissionModeOption['id'], readonly [string, string, string]> = {
    default: ['desktop_chat_permission_ask', 'desktop_chat_permission_ask_short', 'desktop_chat_permission_ask_description'],
    auto: ['desktop_chat_permission_auto', 'composer_effort_auto', 'desktop_chat_permission_auto_description'],
    bypassPermissions: ['desktop_chat_permission_full', 'desktop_chat_permission_full', 'desktop_chat_permission_full_description'],
  };
  return PERMISSION_MODE_OPTIONS.map((option) => {
    const [label, shortLabel, description] = keys[option.id];
    return { ...option, label: translate(label, locale), shortLabel: translate(shortLabel, locale), description: translate(description, locale) };
  });
}
