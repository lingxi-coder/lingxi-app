import { teamsText } from './i18n.js';

/** The text for a failed Dataset request: Core's HTTP statuses arrive as these codes. */
export function datasetErrorText(code: string, locale: string, fallback?: string): string {
  const t = teamsText(locale);
  switch (code) {
    case 'DATA_CONFLICT': return t('tw_dsw_error_conflict');
    case 'INVALID_DATA_REQUEST': return t('tw_dsw_error_invalid');
    case 'DATA_ACCESS_REQUIRED': return t('tw_dsw_error_access');
    case 'DATA_NOT_FOUND': return t('tw_dsw_error_missing');
    case 'DATA_QUOTA': return t('tw_dsw_error_quota');
    case 'DATA_BACKFILL_REQUIRED': return t('tw_dsw_error_backfill');
    case 'INVALID_SESSION': case 'SIGN_IN_REQUIRED': return t('tw_error_access_changed');
    default: return fallback ?? t('tw_dsw_error_unavailable');
  }
}
