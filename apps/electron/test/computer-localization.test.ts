import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ComputerAccessRequestDto } from '@lingxi/bridge-client';
import { ComputerAccessPrompt } from '../src/renderer/components/ComputerAccessPrompt';
import { DeviceRows } from '../src/renderer/components/BotDesktop';
import { phases, type Target } from '../src/shared/botDesktop';
import { ComputerUse } from '../src/renderer/components/settings/pages/ComputerUse';
import { BrowserSettings } from '../src/renderer/components/settings/pages/ComputerUseBrowser';
import { computerCatalog } from '../src/renderer/i18n/computerCatalog';
import { DESKTOP_LOCALES, LANGUAGE_STORAGE_KEY, loadLocaleCatalog, translate, type DesktopLocale } from '../src/renderer/i18n/locale';
import { Theme } from '../src/renderer/theme/ThemeContext';
import { tokens } from '../src/renderer/theme/tokens';
import type { ComputerSettingsSnapshot } from '../src/shared/computerSettings';

(globalThis as { React?: typeof React }).React = React;
before(async () => { await Promise.all(DESKTOP_LOCALES.map(loadLocaleCatalog)); });

function renderInLocale(locale: DesktopLocale, element: React.ReactElement): string {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (key: string) => key === LANGUAGE_STORAGE_KEY ? locale : null },
  });
  try {
    return renderToStaticMarkup(React.createElement(Theme.Provider, { value: tokens(true) }, element));
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
}

const request: ComputerAccessRequestDto = {
  request_id: 1, reason: 'Keep this user-provided reason intact', apps: [{ label: 'Preview' }],
  tier: 'read', clipboard_read: true, clipboard_write: true, system_key_combos: true,
};

test('computer and browser settings render localized copy and preserve app/user content in every supported language', () => {
  const controller = { state: null, pending: false, error: null, refresh: async () => {}, execute: async () => false };
  for (const locale of DESKTOP_LOCALES) {
    const settings = renderInLocale(locale, React.createElement(ComputerUse));
    assert.ok(settings.includes(`<h1>${translate('desktop_computer_title', locale)}</h1>`), locale);
    assert.ok(settings.includes(translate('desktop_computer_add_installed_app', locale)), locale);
    assert.ok(settings.includes(translate('desktop_computer_browser_title', locale)), locale);
    const browser = renderInLocale(locale, React.createElement(BrowserSettings, { settings: controller, onBack: () => {} }));
    assert.ok(browser.includes(translate('desktop_computer_website_permissions', locale)), locale);
    assert.ok(browser.includes(translate('desktop_computer_full_cdp_description', locale)), locale);
    assert.ok(browser.includes(translate('desktop_computer_downloads_scope', locale)), locale);
    const prompt = renderInLocale(locale, React.createElement(ComputerAccessPrompt, {
      request, onSubmit: () => {}, onDeny: () => {}, onOpenSystemSettings: () => {},
    }));
    assert.ok(prompt.includes(translate('desktop_computer_allow_prompt', locale, 'Preview')), locale);
    assert.ok(prompt.includes(request.reason), locale);
    assert.ok(prompt.includes(translate('desktop_computer_clipboard_read', locale)), locale);
    assert.doesNotMatch(prompt, /desktop_computer_|%1\$s/);
    if (locale !== 'en') {
      assert.doesNotMatch(settings, /Manage how LingXi uses other applications/);
      assert.doesNotMatch(browser, /Choose default permissions and add exceptions/);
      assert.doesNotMatch(prompt, /Allowing LingXi to use apps/);
    }
  }
});

test('Bot device controls and the embedded policy use the Computer Use catalog in all five languages', () => {
  for (const locale of DESKTOP_LOCALES) {
    const settings = renderInLocale(locale, React.createElement(ComputerUse, { embedded: true }));
    assert.doesNotMatch(settings, /<h1|desktop_computer_/);
    for (const key of ['shared_scope', 'add_installed_app', 'new_app_permission', 'browser_title']) {
      assert.ok(settings.includes(translate('desktop_computer_' + key, locale)), key);
    }
    const statuses: Target['status'][] = ['ready', 'offline', 'connecting', 'pairing', 'unavailable', 'unsupported', 'disabled'];
    const targets = phases.map((phase, i) => ({
      id: i ? 'device-' + i : 'local', name: 'Mac', phase, status: statuses[i % statuses.length]!,
      allowed: i % 2 === 0, runId: 'run', blocked: 2, observeOnly: i % 2 === 0,
    }));
    const controls = renderInLocale(locale, React.createElement(DeviceRows, {
      view: { remote: 'online', revision: 0, targets }, locale, edit: true, pending: false, send() {},
    }));
    assert.ok(controls.includes(translate('desktop_computer_device_local', locale)));
    assert.ok(controls.includes(translate('desktop_computer_confirm_actions', locale)));
    assert.ok(controls.includes(translate('desktop_computer_stop_task', locale)));
    assert.doesNotMatch(controls, /desktop_computer_|%1\$[ds]|undefined/);
  }
});

test('browser instructions use the confirmed browser and extension page in all five languages', () => {
  const state: ComputerSettingsSnapshot = {
    revision: 'edge', enabled: true, apps: [],
    browser: { selectedBrowser: 'edge', history: 'ask', siteTools: false, fullCdp: false, defaultBrowsing: 'ask', defaultDownloads: 'ask', sites: [] },
    browserStatus: { browserId: 'edge', installed: true, connected: false, extensionDirectory: '/test/extension' },
    capabilities: { computer: true, browser: true, lockedUse: false, excel: false },
  };
  const settings = { state, pending: false, error: null, refresh: async () => {}, execute: async () => false };
  for (const locale of DESKTOP_LOCALES) {
    const markup = renderInLocale(locale, React.createElement(BrowserSettings, { settings, onBack: () => {} }));
    assert.ok(markup.includes('Microsoft Edge'), locale);
    assert.ok(markup.includes('edge://extensions'), locale);
    assert.doesNotMatch(markup, /chrome:\/\/extensions|%\d+\$s|desktop_computer_/);
  }
});

test('computer copy supplies all five languages and keeps format arguments consistent', () => {
  for (const [key, values] of Object.entries(computerCatalog)) {
    const placeholders = (value: string) => [...value.matchAll(/%\d+\$[sd]/g)].map(match => match[0]).sort();
    for (const locale of DESKTOP_LOCALES) {
      assert.ok(values[locale]?.trim(), `${key}: ${locale}`);
      assert.deepEqual(placeholders(values[locale]!), placeholders(values.en!), `${key}: ${locale}`);
    }
  }
});
