import { type CSSProperties } from 'react';
import { DESKTOP_LOCALES, type DesktopLocale, type LanguagePreference } from '../../../i18n/locale';
import { useI18n } from '../../../i18n/useI18n';
import { useT } from '../../../theme/ThemeContext';
import { Icon } from '../../Icon';
import { Card } from '../rows';
import type { PageContentProps } from '../SettingsScreen';
import './General.css';

const LANGUAGE_NAMES: Record<DesktopLocale, string> = {
  'zh-Hans': '简体中文', 'zh-Hant': '繁體中文', en: 'English', ja: '日本語', ko: '한국어',
};

const THEME_PREFERENCE_LABELS = {
  system: 'settings_appearance_system', light: 'settings_appearance_light', dark: 'settings_appearance_dark',
};

export function General({ bridge, onNavigate }: PageContentProps) {
  const { tr, locale, preference: language, setPreference } = useI18n();
  const t = useT();
  const settings = bridge.bootstrap?.settings;
  const projectCount = settings?.projects?.length ?? 0;
  const links = [
    { page: 'appearance', icon: 'sun', title: tr('settings_appearance'), detail: tr(THEME_PREFERENCE_LABELS[settings?.theme ?? 'system']) },
    { page: 'projects', icon: 'folder', title: tr('desktop_project_trust'), detail: tr('desktop_added_projects', projectCount) },
    { page: 'diagnostics', icon: 'activity', title: tr('desktop_diagnostics'), detail: tr('desktop_diagnostics_sub') },
    { page: 'about', icon: 'info', title: tr('settings_group_about'), detail: bridge.bootstrap?.versions?.app || tr('desktop_version_info') },
  ] as const;

  return (
    <div className="general-settings" style={{
      '--general-muted': t.text3,
      '--general-control': t.surfaceHover,
      '--general-divider': t.border,
    } as CSSProperties}>
      <Card>
        <label className="general-row">
          <span className="general-icon general-language-icon" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <circle cx="12" cy="12" r="9.5" />
              <ellipse cx="12" cy="12" rx="4" ry="9.5" />
              <path d="M2.5 12h19" />
            </svg>
          </span>
          <span>{tr('desktop_interface_language')}</span>
          <span className="general-language">
            <select value={language} onChange={event => void setPreference(event.target.value as LanguagePreference)}>
              <option value="">{tr('settings_appearance_system')}{!language && ` · ${LANGUAGE_NAMES[locale]}`}</option>
              {DESKTOP_LOCALES.map(id => <option key={id} value={id} lang={id}>{LANGUAGE_NAMES[id]}</option>)}
            </select>
            <svg aria-hidden="true" width="12" height="16" viewBox="0 0 12 16" fill="none"
              stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="m3 6 3-3 3 3m-6 4 3 3 3-3" />
            </svg>
          </span>
        </label>
      </Card>

      <Card title={tr('desktop_quick_links')}>
        {links.map(({ page, icon, title, detail }) => (
          <button type="button" key={page} className="general-row general-link" onClick={() => onNavigate(page)}>
            <span className={`general-icon general-${page}-icon`} aria-hidden="true">
              <Icon name={icon} size={16} stroke={1.9} />
            </span>
            <span>{title}</span>
            <span className="general-detail">{detail}</span>
            <Icon name="chevronR" size={14} color={t.text4} stroke={2} />
          </button>
        ))}
      </Card>
    </div>
  );
}
