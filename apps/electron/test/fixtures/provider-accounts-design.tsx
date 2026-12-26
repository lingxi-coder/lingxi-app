import '../../src/renderer/global.css';
import '../../src/renderer/components/settings/pages/ProviderAccounts.css';
import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import { ProviderCredentials } from '../../src/renderer/components/settings/pages/ProviderCredentials';
import { Theme } from '../../src/renderer/theme/ThemeContext';
import { tokens } from '../../src/renderer/theme/tokens';
import { setLanguagePreference } from '../../src/renderer/i18n/useI18n';
import { fixtureAccountSnapshot } from './provider-accounts-mock';
import type { ProviderAccountCommand, ProviderAccountsApi, ProviderSignInProgress } from '../../src/shared/providerAccounts';

// Entirely synthetic: this fixture never opens a browser or accesses native storage.
await setLanguagePreference('zh-Hans');
let state = fixtureAccountSnapshot(['openai-chatgpt', 'openai']);
state.accounts[0].displayName = '日常使用'; state.accounts[1].displayName = '备用 API';
state.scopedHealth = [
  { accountId: state.accounts[1].accountId, identityGeneration: 1, scopeKind: 'model', scopeId: 'fixture-live', reason: 'rate_limited', unavailableUntilMs: Date.now() + 3600000 },
  { accountId: state.accounts[1].accountId, identityGeneration: 1, scopeKind: 'model', scopeId: 'fixture-stale', reason: 'rate_limited', unavailableUntilMs: 1 },
];
state.modelEntitlements = [{ accountId: state.accounts[0].accountId, identityGeneration: 1, modelId: 'gpt-5', status: 'confirmed', observedAtMs: 0 }, { accountId: state.accounts[1].accountId, identityGeneration: 1, modelId: 'gpt-5', status: 'forbidden', observedAtMs: 0 }];
let pending: { request: ProviderAccountCommand; resolve: () => void; reject: (error: Error) => void } | undefined;
const signInListeners = new Set<(event: ProviderSignInProgress & { operationId: number }) => void>();
let delivery: { resolve: () => void; reject: (error: Error) => void } | undefined;
let releaseReorder: (() => void) | undefined;
let calls: ProviderAccountCommand[] = [];
let lastCredential: string | undefined;
let failSnapshot = false;
let identityReads = 0;
const queried = new Set<string>();
const api: ProviderAccountsApi = {
  accountLimits: async key => {
    queried.add(key.id);
    if (key.id === state.accounts[3]?.accountId) return { status: 'needs_auth' };
    if (key.id !== state.accounts[0].accountId || key.scope !== state.storeScope || key.generation !== 1) throw new Error('Wrong quota identity');
    return { shortWindow: { durationMins: 300, usedPercent: 0, resetsAt: null },
      week: { usedPercent: 68, resetsAt: Date.now() + 3600000 }, month: null };
  },
  onSignInProgress: callback => {
    signInListeners.add(callback);
    return () => { signInListeners.delete(callback); };
  },
  displayIdentities: async () => {
    identityReads++;
    return [
      { accountId: state.accounts[0].accountId, identityGeneration: 1, name: '林晓', email: 'lin@example.org' },
      { accountId: state.accounts[1].accountId, identityGeneration: 1, email: 'research@example.org' },
      ...(state.accounts[3] ? [{ accountId: state.accounts[3].accountId, identityGeneration: 1, name: '林晓', email: 'lin.work@example.org' }] : []),
      ...(state.accounts[2] ? [{ accountId: state.accounts[2].accountId, identityGeneration: 1, name: 'Ada Lee', email: 'ada@example.org' }] : []),
    ];
  },
  snapshot: async () => { if (failSnapshot) throw new Error('Synthetic status failure'); return structuredClone(state); },
  cancel: async () => { pending?.reject(new Error("Error invoking remote method 'lingxi:provider-accounts': Error: 已取消登录")); pending = undefined; },
  command: async (request, credential) => {
    calls.push(request); lastCredential = credential;
    if (request.action === 'add' || request.action === 'reconnect' || request.action === 'test') await new Promise<void>((resolve, reject) => { pending = { request, resolve, reject }; });
    if (request.action === 'add') {
      const added = structuredClone(state.accounts[1]);
      added.accountId = crypto.randomUUID(); added.displayName = request.displayName!;
      added.authKind = request.authKind!; added.executionBindingId = request.executionBindingId!;
      added.userPriority = state.accounts.length; added.credentialRef.secretRef = `acct.${added.accountId}`;
      state.accounts.push(added);
      state.health.push({ ...state.health[1], accountId: added.accountId });
    }
    if (request.action === 'reorder') {
      if (request.providerId !== 'openai' || request.expectedRevision !== state.configRevision) throw new Error('Invalid reorder');
      if (bridge.running) await new Promise<void>(resolve => { releaseReorder = resolve; });
      state.accounts.forEach(account => { account.userPriority = request.accountIds!.indexOf(account.accountId); });
    }
    if (request.action === 'enable') state.accounts.find(account => account.accountId === request.accountId)!.enabled = request.enabled!;
    if (request.action === 'remove') state.accounts = state.accounts.filter(account => account.accountId !== request.accountId);
    state.configRevision++;
    if (request.authKind === 'oauth') {
      for (const notify of signInListeners) notify({ operationId: request.operationId!, phase: 'saved', snapshot: structuredClone(state) });
      await new Promise<void>((resolve, reject) => { delivery = { resolve, reject }; });
    }
    return structuredClone(state);
  },
};
let show: (dark: boolean, directory?: boolean) => void;
const bridge: any = { bootstrap: { settings: {} }, desktop: { currentModel: 'openai-chatgpt/gpt-5', providerModelCatalog: [] }, providerAccounts: api,
  refreshModelPicker: async () => {}, providerSettings: {}, providerSettingsLocked: [], updateProviderSettings: async () => {} };
function Fixture() {
  const [dark, setDark] = useState(false), [directory, setDirectory] = useState(false);
  show = (next, list = false) => { setDark(next); setDirectory(list); };
  const t = tokens(dark);
  return <Theme.Provider value={t}><main style={{ background: t.appBg, color: t.text, fontFamily: '-apple-system, BlinkMacSystemFont, sans-serif', minHeight: '100vh', padding: '32px 40px', boxSizing: 'border-box' }}><ProviderCredentials key={String(directory)} {...({ bridge, initialProviderId: directory ? undefined : 'openai', onClose() {} } as any)} /></main></Theme.Provider>;
}
const until = async (predicate: () => boolean) => {
  const deadline = Date.now() + 4000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('UI state did not settle ' + predicate.toString()); await new Promise(resolve => setTimeout(resolve, 20)); }
};
const click = (selector: string) => { const element = document.querySelector<HTMLElement>(selector); if (!element) throw new Error(`Missing ${selector}`); element.click(); };
(window as any).accountDesign = {
  setLanguagePreference,
  ready: () => document.querySelectorAll('.pa-account').length === 2,
  show: async (dark: boolean, directory = false) => { show(dark, directory); await new Promise(resolve => setTimeout(resolve, 80)); },
  open: async () => { click('.pa-toolbar .pa-primary'); await until(() => Boolean(document.querySelector('.pa-account-dialog[open] form'))); },
  signIn: async () => {
    await (window as any).accountDesign.open();
    click('.pa-account-dialog button[type=submit]');
    await until(() => Boolean(pending && document.querySelector('.pa-sign-in[data-phase="browser"]')));
    if (document.querySelector('.pa-account-dialog button[type=submit], .pa-account-dialog .pa-segment, .pa-form-options') ||
        document.activeElement !== document.querySelector('.pa-account-dialog footer button')) throw new Error('Sign-in must only offer Cancel');
    for (const notify of signInListeners) notify({ operationId: pending!.request.operationId! + 1, phase: 'saved', snapshot: structuredClone(state) });
    await new Promise(resolve => requestAnimationFrame(resolve));
    if (!document.querySelector('.pa-account-dialog[open] .pa-sign-in[data-phase="browser"]')) throw new Error('Unrelated progress closed sign-in');
  },
  progress: async (phase: 'exchanging' | 'saving') => {
    const previous = document.querySelector('.pa-sign-in strong')?.textContent;
    for (const notify of signInListeners) notify({ operationId: pending!.request.operationId!, phase });
    await until(() => Boolean(document.querySelector(`.pa-sign-in[data-phase="${phase}"]`)));
    if (document.querySelector('.pa-sign-in strong')?.textContent === previous) throw new Error('Stale sign-in instructions');
  },
  saveSignIn: async () => {
    const count = state.accounts.length;
    pending!.resolve(); pending = undefined;
    await until(() => Boolean(delivery && !document.querySelector('dialog[open], .pa-progress, .pa-list[aria-busy=true]') &&
      document.querySelector('.pa-toast:popover-open .pa-toast-success') && document.querySelectorAll('.pa-account').length === count + 1));
    if (document.activeElement !== document.querySelector('.pa-toolbar .pa-primary')) throw new Error('Saved account did not restore focus');
  },
  finishDelivery: async (failed: boolean) => {
    if (failed) delivery!.reject(new Error('Synthetic runtime disconnected'));
    else delivery!.resolve();
    delivery = undefined;
    await until(() => signInListeners.size === 0);
    if (failed) await until(() => Boolean(document.querySelector('.pa-toast:popover-open .pa-toast-error')));
    if (document.querySelector('dialog[open], .pa-progress')) throw new Error('Delivery reopened sign-in');
    click('.pa-toast:popover-open button');
  },
  fiveAccounts: async (enabled: boolean) => {
    if (enabled) {
      const extra = fixtureAccountSnapshot(['openai-chatgpt', 'openai', 'openai', 'openai-chatgpt', 'openai-chatgpt']);
      extra.accounts.slice(2).forEach(account => { account.displayName = 'OpenAI'; state.accounts.push(account); });
      extra.health[2].status = 'needs_auth';
      extra.health[4].status = 'disabled';
      extra.health[4].reason = 'execution_binding_unavailable';
      state.health.push(...extra.health.slice(2));
    } else {
      state.accounts.splice(2);
      state.health.splice(2);
    }
    state.configRevision++;
    click('.pa-toolbar .pa-icon-button');
    await until(() => document.querySelectorAll('.pa-account').length === (enabled ? 5 : 2)
      && document.querySelectorAll('.pa-identity strong').length === (enabled ? 5 : 2)
      && document.querySelector('.pa-identity span')?.textContent === 'lin@example.org');
    if (enabled) {
      const rows = Array.from(document.querySelectorAll('.pa-account'));
      await until(() => Boolean(rows[3].textContent?.includes('授权已过期或无效')));
      if (!rows[2].textContent?.includes('API Key 无效或已过期') || !rows[4].textContent?.includes('已停用') || queried.has(state.accounts[4].accountId)) throw new Error('Missing credential status');
      const inactive = state.health.find(row => row.accountId === state.accounts[4].accountId)!;
      inactive.status = 'ready';
      inactive.reason = 'account_inactive';
      click('.pa-toolbar .pa-icon-button');
      await until(() => Boolean(rows[4].textContent?.includes('未激活')));
      if (queried.has(inactive.accountId)) throw new Error('Inactive account queried limits');
      const labels = rows.map(row => row.querySelector('.pa-identity')!.textContent);
      if (!labels[3]?.includes('lin.work@example.org') || labels[4] !== 'ChatGPT 订阅') throw new Error('Incorrect fixture identities ' + JSON.stringify(labels));
      if (rows.some(row => row.scrollWidth > row.clientWidth)) throw new Error('Provider rows overflowed');
    }
  },
  running: async (running: boolean) => {
    bridge.running = running;
    await (window as any).accountDesign.show(running);
  },
  removeWhileRunning: async () => {
    await (window as any).accountDesign.running(true);
    await until(() => document.querySelectorAll('.pa-account').length === 3);
    const first = state.accounts.find(account => account.userPriority === 0)!;
    const before = calls.length;
    click('.pa-account:first-child .pa-more summary');
    click('.pa-account:first-child .pa-destructive');
    await until(() => Boolean(document.querySelector('dialog[open] .pa-danger-button')));
    if (calls.length !== before) throw new Error('Removal skipped confirmation');
    click('dialog[open] .pa-danger-button');
    await until(() => !document.querySelector('dialog[open]') && document.querySelectorAll('.pa-account').length === 2);
    if (calls.length !== before + 1 || calls[before].action !== 'remove' || calls[before].accountId !== first.accountId)
      throw new Error('Wrong account removed during a request');
  },
  refreshDuringDrag: async (replace = false) => {
    if (replace) {
      state.accounts[4].identityGeneration++;
      state.health[4].identityGeneration++;
    }
    state.configRevision++;
    const before = identityReads;
    click('.pa-toolbar .pa-icon-button');
    await until(() => identityReads > before);
  },
  pendingIdentityRefresh: async () => {
    const lookup = api.displayIdentities!;
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    let started = false;
    api.displayIdentities = async (...args) => { started = true; await wait; return lookup(...args); };
    click('.pa-toolbar .pa-icon-button');
    await until(() => started);
    const retained = document.querySelectorAll('.pa-account')[1].querySelector('.pa-identity strong')?.textContent === 'research@example.org';
    api.displayIdentities = lookup;
    release();
    if (!retained) throw new Error('Refreshing temporarily hid a validated key identity');
  },
  priority: () => state.accounts.map(account => account.userPriority).join(','),
  identityReads: () => identityReads,
  reorderPending: () => Boolean(releaseReorder),
  finishReorder: () => {
    if (!releaseReorder) throw new Error('No pending reorder');
    releaseReorder();
    releaseReorder = undefined;
  },
  holdRefresh: () => {
    const original = api.snapshot;
    const stale = structuredClone(state);
    api.snapshot = () => new Promise(resolve => {
      api.snapshot = original;
      (window as any).accountDesign.releaseRefresh = () => resolve(stale);
    });
    click('.pa-toolbar .pa-icon-button');
  },
  run: async () => {
    const assert = (value: unknown, message: string) => { if (!value) throw new Error(message); };
    assert(!document.querySelector('.pa-permissions'), 'Account cards omit model access');
    await until(() => document.querySelectorAll('.pa-identity').length === 2);
    const identityRows = document.querySelectorAll('.pa-account');
    const quota = identityRows[1].querySelector('.pa-meta')!.textContent!;
    assert(identityRows[1].querySelectorAll('.pa-window').length === 2 && identityRows[1].querySelector<HTMLElement>('.pa-window:last-child .pa-track span')?.style.width === '68%', 'Window tracks match reported usage');
    assert(quota.includes('5 小时 · 已用 0%') && quota.includes('每周 · 已用 68%') && quota.includes('重置'), 'Both limits follow the subscription ' + quota);
    assert(identityRows[0].textContent!.includes('fixture-live · 暂时限流') && !identityRows[0].textContent!.includes('fixture-stale'), 'Only live model restrictions appear');
    assert(!identityRows[0].textContent!.includes('每周'), 'API key does not inherit subscription limits');
    assert(identityRows[0].querySelector('.pa-identity strong')?.textContent === 'research@example.org', 'Email alone identifies an API key after reorder');
    assert(identityRows[1].querySelector('.pa-identity strong')?.textContent === '林晓' &&
      identityRows[1].querySelector('.pa-identity span')?.textContent === 'lin@example.org' &&
      identityRows[1].querySelector<HTMLInputElement>('.pa-name')?.value === '日常使用', 'OAuth name, email and alias stay together');
    const usageInfo = '.pa-section-heading .pa-info';
    assert(getComputedStyle(document.querySelector(usageInfo)!).display === 'none', 'Usage guidance is hidden by default');
    click('.pa-section-heading .pa-info-button');
    assert(document.querySelector(`${usageInfo}:popover-open`), 'Usage guidance opens as a popover');
    click('.pa-section-heading .pa-info-button');
    assert(!document.querySelector(`${usageInfo}:popover-open`), 'Usage guidance can be closed');
    const openaiMark = getComputedStyle(document.querySelector('.pa-account-icon .provider-brand-mask')!).maskImage;
    assert(openaiMark.startsWith('url('), 'OpenAI account uses a bundled brand mask');
    assert(!document.querySelector('.pa-usage'), 'Missing account usage never shows fake zero totals');
    bridge.cost = { by_account: state.accounts.map((account, index) => ({
      attribution: { provider_id: account.providerId, account_id: account.accountId,
        identity_generation: account.identityGeneration, auth_kind: account.authKind },
      model: 'model-a', input_tokens: 101 + index, output_tokens: 30 + index, cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0, reasoning_tokens: 0, web_search_requests: 0, total_nano_usd: 500000000, request_count: 3,
    })) };
    bridge.running = true;
    await (window as any).accountDesign.show(true);
    const restored = Array.from(document.querySelectorAll('.pa-usage > summary'), node => node.textContent);
    assert(restored.length === 2 && restored[0]?.includes('102') && restored[0]?.includes('31') &&
      restored[1]?.includes('101') && restored[1]?.includes('30'), 'Restored usage follows account identity after reordering');
    click('.pa-toolbar .pa-primary');
    await until(() => Boolean(document.querySelector('.pa-account-dialog[open] form')));
    assert(!document.querySelector<HTMLButtonElement>('.pa-account-dialog button[type=submit]')!.disabled, 'New accounts remain available during a request');
    assert(document.querySelector<HTMLInputElement>('.pa-account .pa-switch input')!.disabled, 'Existing accounts remain protected');
    assert(!document.querySelector<HTMLButtonElement>('.pa-account .pa-rank')!.disabled, 'Priority stays available during a request');
    assert(document.activeElement === document.querySelector('.pa-account-dialog[open] form button[type=submit]'), 'The primary authentication action receives focus');
    const bounds = document.querySelector('.pa-account-dialog[open] form')!.getBoundingClientRect();
    assert(bounds.width <= 640 && bounds.x >= 0 && bounds.right <= innerWidth && document.querySelector('.pa-account-dialog[open]'), 'Account entry uses a centered modal within the viewport');
    click('.pa-account-dialog[open] form button[type=submit]');
    await until(() => Boolean(document.querySelector('.pa-progress')));
    assert(pending?.request.authKind === 'oauth', 'OAuth remains the default');
    assert(!document.querySelector('.pa-account-dialog[open] form button[type=submit]'), 'Duplicate login prevented');
    click('.pa-account-dialog[open] form footer button[type=button]');
    await until(() => !document.querySelector('.pa-progress'));
    assert(!document.querySelector('.pa-account-dialog [role=alert]'), 'Explicit cancellation returns to the form without an error');
    click('.pa-account-dialog button[type=submit]');
    await until(() => Boolean(pending && document.querySelector('.pa-progress')));
    pending!.reject(new Error("Error invoking remote method 'lingxi:provider-accounts': Error: 授权未完成，请重试。")); pending = undefined;
    await until(() => !document.querySelector('.pa-progress'));
    assert(document.querySelector('.pa-account-dialog[open] form [role=alert]')?.textContent === '授权未完成，请重试。', 'Failed authorization allows retry and hides Electron transport details');
    click('.pa-account-dialog[open] form footer button[type=button]');
    await until(() => !document.querySelector('.pa-account-dialog[open] form'));
    assert(document.activeElement === document.querySelector('.pa-toolbar .pa-primary'), 'Focus returns to Add');
    click('.pa-toolbar .pa-primary');
    await until(() => Boolean(document.querySelector('.pa-account-dialog[open] form')));
    click('.pa-segment button:last-child');
    await until(() => Boolean(document.querySelector('input[type=password]')));
    const secret = document.querySelector<HTMLInputElement>('input[type=password]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(secret, 'synthetic-test-key');
    secret.dispatchEvent(new Event('input', { bubbles: true }));
    await until(() => !document.querySelector<HTMLButtonElement>('.pa-account-dialog[open] form button[type=submit]')!.disabled);
    click('.pa-account-dialog[open] form button[type=submit]'); await until(() => Boolean(pending));
    assert(lastCredential === 'synthetic-test-key' && pending?.request.authKind === 'api_key', 'Key uses credential channel');
    pending!.resolve(); pending = undefined;
    await until(() => !document.querySelector('.pa-account-dialog[open] form'));
    bridge.running = false;
    await (window as any).accountDesign.show(false);
    assert(!document.querySelector('input[type=password]'), 'Secret field unmounted after save');
    assert(state.accounts.length === 3 && state.accounts.filter(a => a.authKind === 'oauth').length === 1 && state.accounts.filter(a => a.authKind === 'api_key').length === 2, 'Adding a key preserves existing OAuth and key accounts');
    assert(state.accounts[2].displayName === 'OpenAI', 'Optional name defaults to the provider');
    click('.pa-toolbar .pa-primary'); await until(() => Boolean(document.querySelector('.pa-account-dialog[open] form')));
    click('.pa-segment button:last-child'); await until(() => Boolean(document.querySelector('input[type=password]')));
    assert(document.querySelector<HTMLInputElement>('input[type=password]')!.value === '', 'Reopening never retains the previous secret');
    click('.pa-account-dialog[open] form footer button[type=button]'); await until(() => !document.querySelector('.pa-account-dialog[open] form'));
  },
  testActions: async () => {
    const assert = (value: unknown, message: string) => { if (!value) throw new Error(message); };
    const row = document.querySelector<HTMLElement>('.pa-account:first-child')!;
    assert(row.querySelector('.pa-identity strong')?.textContent === 'Ada Lee' &&
      row.querySelector<HTMLInputElement>('.pa-name')?.hidden, 'A returned identity replaces the generic provider title');
    assert(!JSON.stringify(calls).includes('example.org'), 'Identity fields never get written to the directory');
    click('.pa-account:first-child .pa-more summary');
    click('.pa-account:first-child .pa-rename');
    await until(() => document.activeElement === row.querySelector('.pa-name'));
    const alias = row.querySelector<HTMLInputElement>('.pa-name')!;
    assert(alias.value === 'OpenAI', 'Rename edits only the local label');
    alias.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await until(() => row.querySelector<HTMLInputElement>('.pa-name')!.hidden);
    assert(!row.querySelector('.pa-account-actions > button'), 'No standalone test button');
    const pointer = (type: string, x = 0) => row.querySelector('.pa-account-icon')!.dispatchEvent(
      new PointerEvent(type, { bubbles: true, isPrimary: true, button: 0, clientX: x }));
    const testId = row.querySelector<HTMLElement>('[data-testid^="provider-account-test-"]')!.dataset.testid;
    const beforePress = calls.length;
    pointer('pointerdown'); pointer('pointerup');
    pointer('pointerdown'); pointer('pointermove', 16);
    assert(!row.dataset.pressing, 'Movement cancels a hold');
    pointer('pointerdown'); window.dispatchEvent(new Event('scroll'));
    await new Promise(resolve => setTimeout(resolve, 550));
    assert(calls.length === beforePress, 'Short click and movement cancel the connection test');
    pointer('pointerdown');
    await until(() => Boolean(row.querySelector('.pa-health .pa-spinner')));
    pointer('pointerup');
    assert(calls.length === beforePress + 1 && testId === `provider-account-test-${pending?.request.accountId}`, 'Hold tests the pressed account once');
    pending!.resolve(); pending = undefined; await until(() => !row.querySelector('.pa-health .pa-spinner'));
    const toast = '.pa-toast:popover-open';
    assert(document.querySelector(`${toast} .pa-toast-success`), 'Test success opens a popover');
    assert(!document.querySelector('.pa-panel > .pa-feedback'), 'Test feedback does not add inline content');
    click(`${toast} .pa-icon-button`);
    assert(!document.querySelector(toast), 'Test feedback can be dismissed');
    click('.pa-account:first-child .pa-more summary');
    click('.pa-account:first-child .pa-menu [data-testid^="provider-account-test-"]');
    await until(() => Boolean(pending));
    assert(document.activeElement === row.querySelector('summary'), 'Menu action returns focus to its trigger');
    pending!.reject(new Error('Synthetic connection failure')); pending = undefined;
    await until(() => document.querySelector(`${toast} .pa-toast-error`)?.textContent?.includes('Synthetic connection failure') === true);
    click(`${toast} .pa-icon-button`);
    assert(!document.querySelector('.pa-reorder'), 'Priority uses only the numbered handle');
    const health = state.health.find(h => h.accountId === state.accounts[2].accountId)!;
    health.status = 'storage_unavailable';
    click('.pa-toolbar .pa-icon-button');
    await until(() => row.querySelector('.pa-identity strong')?.textContent === 'API key');
    assert(!row.textContent?.includes('ada@example.org'), 'Storage failure clears an identity even without a new revision');
    health.status = 'ready';
    // A normal command refreshes the snapshot without explicitly reloading identities.
    click('.pa-account:first-child .pa-more summary');
    click('.pa-account:first-child .pa-menu [data-testid^="provider-account-test-"]');
    await until(() => Boolean(pending));
    pending!.resolve(); pending = undefined;
    await until(() => row.querySelector('.pa-identity strong')?.textContent === 'Ada Lee');
    const originalIdentityLookup = api.displayIdentities;
    api.displayIdentities = async () => [{ accountId: state.accounts[2].accountId, identityGeneration: 99, name: 'Stale identity' }];
    click('.pa-toolbar .pa-icon-button');
    await until(() => row.querySelector('.pa-identity strong')?.textContent === 'API key');
    assert(!row.textContent?.includes('Stale identity'), 'Mismatched generations never supply a name');
    api.displayIdentities = originalIdentityLookup;
    click('.pa-toolbar .pa-icon-button');
    await until(() => row.querySelector('.pa-identity strong')?.textContent === 'Ada Lee');
    click('.pa-account:first-child .pa-more summary');
    click('.pa-account:first-child .pa-rename + button');
    await until(() => Boolean(document.querySelector('.pa-account-dialog[open] header p')));
    const target = document.querySelector('.pa-account-dialog[open] header p')!.textContent!;
    assert(target.includes('ada@example.org') && target.includes('1 · '), 'Replacement identifies the selected slot and email');
    click('dialog[open] footer button:first-child'); await until(() => !document.querySelector('dialog[open]'));
    const beforeRemoval = calls.length;
    click('.pa-account:first-child .pa-more summary'); click('.pa-account:first-child .pa-destructive');
    await until(() => Boolean(document.querySelector('dialog[open]')));
    assert(document.querySelector('dialog[open] h3')?.textContent?.includes('ada@example.org'), 'Deletion confirms the actual account');
    assert(calls.length === beforeRemoval, 'Remove requires confirmation');
    click('dialog[open] footer button:first-child'); await until(() => !document.querySelector('dialog[open]'));
    click('.pa-account:first-child .pa-more summary'); click('.pa-account:first-child .pa-destructive');
    await until(() => Boolean(document.querySelector('dialog[open]')));
    state.accounts[2].identityGeneration++;
    state.health.filter(h => h.accountId === state.accounts[2].accountId).forEach(h => { h.identityGeneration = state.accounts[2].identityGeneration; });
    state.configRevision++;
    click('.pa-toolbar .pa-icon-button');
    await until(() => !document.querySelector('dialog[open]'));
    assert(calls.length === beforeRemoval, 'An old confirmation cannot remove a replacement credential');
    await (window as any).accountDesign.show(false, true);
    const providerStatus = (id: string) => document.querySelector(`[data-testid="provider-list-item-${id}"] .provider-directory-status`);
    await until(() => providerStatus('openai')?.getAttribute('data-status') === 'configured');
    assert(providerStatus('openai')?.textContent?.includes('3 / 3'), 'Directory shows actual combined account count');
    const openaiRow = '[data-testid="provider-list-item-openai"]';
    assert(document.querySelector(openaiRow)?.matches('[data-current="true"]'), 'ChatGPT model is shown under its OpenAI provider');
    assert(document.querySelector(openaiRow)?.textContent?.includes('GPT 5'), 'Current model is visible on its provider row');
    const geminiMark = document.querySelector<HTMLImageElement>('[data-testid="provider-list-item-gemini"] .provider-brand-mark');
    assert(geminiMark, 'Gemini uses a bundled brand image');
    await until(() => Boolean(geminiMark?.naturalWidth));
    const search = document.querySelector<HTMLInputElement>('.provider-directory-search input')!;
    const setSearch = (value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, value);
      search.dispatchEvent(new Event('input', { bubbles: true }));
    };
    setSearch('no such provider');
    await until(() => Boolean(document.querySelector('.provider-directory-empty[role=status]')));
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await until(() => search.value === '' && Boolean(document.querySelector(openaiRow)));
    setSearch('openai');
    await until(() => document.querySelectorAll('.provider-directory-list li').length === 1);
    click(openaiRow);
    await until(() => document.activeElement?.matches('[data-testid="provider-list-back"]') === true);
    click('[data-testid="provider-list-back"]');
    await until(() => document.activeElement?.matches(openaiRow) === true);
    assert(document.querySelector<HTMLInputElement>('.provider-directory-search input')?.value === 'openai', 'Back restores search and provider focus');
    const restoredSearch = document.querySelector<HTMLInputElement>('.provider-directory-search input')!;
    restoredSearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await until(() => restoredSearch.value === '' && Boolean(providerStatus('anthropic')));
    await until(() => document.querySelector('.provider-directory-tools>button')?.getAttribute('aria-disabled') === 'false');
    assert(providerStatus('anthropic')?.getAttribute('data-status') === 'unconfigured', 'Only an empty account list is unconfigured');
    for (const id of ['openai', 'anthropic']) {
      const status = providerStatus(id)!;
      const dot = status.querySelector('[role=img][aria-label][title]');
      assert(dot && !status.querySelector('.provider-status-label')?.textContent?.trim(), 'Routine status is only shown as a labeled dot');
    }
    state.health.forEach(health => { health.status = 'needs_auth'; });
    click('.provider-directory-tools>button');
    await until(() => providerStatus('openai')?.getAttribute('data-status') === 'needs_auth');
    failSnapshot = true; click('.provider-directory-tools>button');
    await until(() => providerStatus('openai')?.getAttribute('data-status') === 'unknown');
    assert(providerStatus('openai')?.getAttribute('data-status') !== 'unconfigured', 'Read failures never mean unconfigured');
    failSnapshot = false;
    click('[data-testid="provider-list-item-anthropic"]');
    await until(() => Boolean(document.querySelector('.pa-toolbar .pa-primary')));
    assert(!document.querySelector('dialog[open]'), 'Empty provider keeps the account list visible');
    click('.pa-toolbar .pa-primary');
    await until(() => Boolean(document.querySelector('.pa-account-dialog[open] form input[type=password]')));
    assert(document.querySelector('.pa-account-dialog[open]'), 'First account uses the same modal');
    assert(document.querySelector<HTMLAnchorElement>('.pa-key-link a')?.href === 'https://console.anthropic.com/settings/keys', 'Key management follows the selected provider');
    return { initialSetup: true, multiAccount: true, directoryStatuses: true, modal: true, focus: true, oauthCancel: true, apiKeyClear: true, testingFeedback: true, reorder: true, removalConfirmation: true };
  },
};
createRoot(document.getElementById('root')!).render(<Fixture />);
