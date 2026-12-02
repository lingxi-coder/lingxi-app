import { hasTeamsCatalog, registerTeamsCatalog, teamsLocale, type TeamsKey, type TeamsLocale } from '../../../../packages/teams/i18n';

const loading = new Map<TeamsLocale, Promise<void>>();
const importers = {
  en: () => import('../../../../packages/teams/i18n/en.generated.js'),
  'zh-Hans': () => import('../../../../packages/teams/i18n/zh-Hans.generated.js'),
  'zh-Hant': () => import('../../../../packages/teams/i18n/zh-Hant.generated.js'),
  ja: () => import('../../../../packages/teams/i18n/ja.generated.js'),
  ko: () => import('../../../../packages/teams/i18n/ko.generated.js'),
} satisfies Record<TeamsLocale, () => Promise<{ text: Readonly<Record<TeamsKey, string>> }>>;

export function loadTeamsCatalog(locale: string | null | undefined): Promise<void> {
  const resolved = teamsLocale(locale);
  if (hasTeamsCatalog(resolved)) return Promise.resolve();
  const active = loading.get(resolved);
  if (active) return active;
  const pending = importers[resolved]().then(({ text }) => {
    registerTeamsCatalog(resolved, text);
  }).finally(() => loading.delete(resolved));
  loading.set(resolved, pending);
  return pending;
}
