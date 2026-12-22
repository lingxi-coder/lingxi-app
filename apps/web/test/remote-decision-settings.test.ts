import assert from 'node:assert/strict';
import { createElement } from 'react';
import { DECISION_MODEL_ID, decisionPresets, type DecisionMutation, type DecisionSnapshot } from '../../electron/src/shared/decision';
import { DecisionSettings } from '../src/remote/DecisionSettings';
import type { ViewerConnection } from '../src/remote/viewerConnection';
import { mount, scenario, textOf } from './support/workspacePage';

scenario('remote Decision settings add and switch independent providers without a duplicate editor title', async context => {
  let snapshot: DecisionSnapshot = { revision: '0', activeProviderId: null, providers: [] };
  const commands: Array<DecisionMutation | { action: 'get' }> = [];
  const secrets: Array<string | undefined> = [];
  let nextRevision = 0;
  const connection = {
    async request(method: string, params: { request_json: string; credential?: string }) {
      assert.equal(method, 'decision.settings');
      const command = JSON.parse(params.request_json) as (typeof commands)[number];
      commands.push(command);
      secrets.push(params.credential);
      if (command.action !== 'get') assert.equal(command.revision, snapshot.revision);
      if (command.action === 'save') {
        const existing = snapshot.providers.find(provider => provider.id === command.providerId);
        const id = existing?.id ?? String(snapshot.providers.length + 1);
        const provider = { id, configuration: command.configuration, credentialConfigured: params.credential === undefined
          ? existing?.credentialConfigured ?? false : !!params.credential };
        snapshot = {
          revision: String(++nextRevision),
          activeProviderId: snapshot.activeProviderId ?? id,
          providers: existing ? snapshot.providers.map(entry => entry.id === id ? provider : entry) : [...snapshot.providers, provider],
        };
      }
      if (command.action === 'activate') snapshot = { ...snapshot, revision: String(++nextRevision), activeProviderId: command.providerId };
      if (command.action === 'remove') snapshot = { ...snapshot, revision: String(++nextRevision), providers: snapshot.providers.filter(p => p.id !== command.providerId) };
      return { snapshot_json: JSON.stringify({ snapshot, ...(command.action === 'get' ? { presets: decisionPresets, accounts: [] } : {}) }) };
    },
  } as Pick<ViewerConnection, 'request'>;
  const page = await mount({ getSnapshot: () => 0, subscribe: () => () => {} }, () => createElement(DecisionSettings, { connection, locale: 'en' }));
  context.after(() => page.unmount());
  const typeName = async (name: string) => page.type(page.find(node => node.type === 'input' && node.props.name === 'name')[0], name);
  await typeName('Primary');
  await page.type(page.find(node => node.type === 'input' && node.props.type === 'password')[0], 'fixture-key');
  await page.submit();
  assert.equal(secrets.at(-1), 'fixture-key');
  assert.equal(JSON.stringify(commands).includes('fixture-key'), false);
  assert.equal(page.find(node => node.type === 'input' && node.props.type === 'password')[0].props.value, '');
  assert.doesNotMatch(page.text(), /Edit provider/);
  await typeName('Primary edited');
  await page.submit();
  assert.equal(snapshot.providers.length, 1);
  assert.equal(snapshot.providers[0].credentialConfigured, true);
  assert.equal(secrets.at(-1), undefined);
  await page.click(page.button('Add provider'));
  await typeName('Backup');
  await page.submit();
  const row = (name: string) => page.find(node => node.type === 'button' && textOf(node).startsWith(name))[0];
  assert.match(textOf(row('Primary')), /Active/);
  assert.equal(row('Backup').props['aria-pressed'], true);
  await page.click(page.button('Set active'));
  assert.match(textOf(row('Backup')), /Active/);
  await page.click(page.button('Disable'));
  assert.equal(snapshot.activeProviderId, null);
  assert.equal(snapshot.providers.length, 2);
  await page.click(page.button('Remove provider'));
  assert.equal(snapshot.providers.length, 2);
  await page.click(page.button('Remove provider'));
  assert.deepEqual(snapshot.providers.map(provider => provider.configuration.name), ['Primary edited']);
});

scenario('a saved global Decision is visible and can be disabled and restored independently', async context => {
  const binding = { profileId:'gemini', accountId:'owner-account', model:'gemini-decision-2' };
  let snapshot: DecisionSnapshot = { revision:'0', activeProviderId:DECISION_MODEL_ID, modelBinding:binding, providers:[] };
  const connection = {
    async request(method:string, params:{request_json:string;credential?:string}) {
      assert.equal(method, 'decision.settings');
      assert.equal(params.credential, undefined);
      const command = JSON.parse(params.request_json);
      if (command.action !== 'get') {
        assert.equal(command.action,'activate');
        assert.equal(command.revision,snapshot.revision);
        snapshot = {...snapshot,revision:String(Number(snapshot.revision)+1),activeProviderId:command.providerId};
      }
      return {snapshot_json:JSON.stringify({snapshot,presets:decisionPresets})};
    },
  } as Pick<ViewerConnection,'request'>;
  const page = await mount({getSnapshot:()=>0, subscribe:()=>()=>{}}, () => createElement(DecisionSettings, {connection,locale:'en'}));
  context.after(()=>page.unmount());
  assert.match(page.text(), /gemini-decision-2.*Active/);
  assert.doesNotMatch(page.text(), /owner-account/);
  await page.click(page.button('Disable'));
  assert.equal(snapshot.activeProviderId,null);
  await page.click(page.button('Set active'));
  assert.equal(snapshot.activeProviderId,DECISION_MODEL_ID);
});
