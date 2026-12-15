import { Locale, Region } from '../utils/locale';
import { IconGlobe } from './Icons';

interface LanguageToggleProps {
  locale: Locale;
  onLocaleChange: (locale: Locale) => void;
  region: Region;
  onRegionChange: (region: Region) => void;
}

export function LanguageToggle({
  locale,
  onLocaleChange,
  region,
  onRegionChange,
}: LanguageToggleProps) {
  return (
    <div className="control-group" role="group" aria-label={locale === 'zh' ? '语言和地区' : 'Language and region'}>
      <button className="control-chip" type="button" aria-label={locale === 'zh' ? 'Switch to English' : '切换为中文'} onClick={() => onLocaleChange(locale === 'en' ? 'zh' : 'en')}>
        <IconGlobe width={16} height={16} />
        <span>{locale === 'en' ? '中文' : 'EN'}</span>
      </button>
      <div className="segmented-control" aria-label="Region switch">
        <button
          type="button"
          aria-pressed={region === 'global'}
          className={region === 'global' ? 'active' : ''}
          onClick={() => onRegionChange('global')}
        >
          Global
        </button>
        <button
          type="button"
          aria-pressed={region === 'china'}
          className={region === 'china' ? 'active' : ''}
          onClick={() => onRegionChange('china')}
        >
          中国
        </button>
      </div>
    </div>
  );
}
