import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DesktopLocale } from '../../src/renderer/i18n/locale';
import { Theme } from '../../src/renderer/theme/ThemeContext';
import { tokens } from '../../src/renderer/theme/tokens';
import { withDesktopLocale } from './language';

export function renderInLocale(locale: DesktopLocale, element: React.ReactElement): string {
  return withDesktopLocale(locale, () =>
    renderToStaticMarkup(React.createElement(Theme.Provider, { value: tokens(true) }, element)),
  );
}
