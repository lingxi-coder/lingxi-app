import { registerTeamsCatalog } from '../../../../packages/teams/i18n';
import { text as en } from '../../../../packages/teams/i18n/en.generated';
import { text as ja } from '../../../../packages/teams/i18n/ja.generated';
import { text as ko } from '../../../../packages/teams/i18n/ko.generated';
import { text as simplified } from '../../../../packages/teams/i18n/zh-Hans.generated';
import { text as traditional } from '../../../../packages/teams/i18n/zh-Hant.generated';

export const testingLocales = { en, ja, ko, 'zh-Hans': simplified, 'zh-Hant': traditional } as const;
for (const locale of Object.keys(testingLocales) as Array<keyof typeof testingLocales>) {
  registerTeamsCatalog(locale, testingLocales[locale]);
}
