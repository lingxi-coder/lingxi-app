import './support/remoteSharedUi';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { Controls } from '../src/remote/Controls';
import type { RemoteClient, SessionController } from '../src/remote/remoteClient';
import { hostNode, mount, scenario, textOf, withDom } from './support/workspacePage';

scenario('the remote model picker shows only provider and model names before and after search', async context => {
  withDom(context);
  // The menus render into a portal outside the toolbar.
  Object.assign(document, { body: { nodeType: 1, children: [], createNodeMock: hostNode } });
  const models = ['openai/first', 'openai/second'];
  const details = models.map((reference, index) => ({
    reference, provider_label: 'OpenAI', display_name: index ? 'Second' : 'First',
  }));
  let selected: string | undefined;
  const page = await mount({ getSnapshot: () => 0, subscribe: () => () => {} }, () =>
    createElement(Controls, {
      locale: 'en', disabled: false,
      client: { models: async () => ({ models, current: models[0], details }) } as RemoteClient,
      controller: { async setModel(reference: string) { selected = reference; } } as SessionController,
      controls: {
        qualified_model: models[0],
        permission: { requested: 'default', effective: 'default', options: [] },
        reasoning: { requested: { type: 'automatic' }, effective: { type: 'automatic' }, spec: {
          options: [], provider_default: { type: 'automatic' }, forced_reasoning: false, editable: true,
        } },
      },
    }));
  try {
    await page.click(page.oneByClass('rc-picker-model'));
    await page.click(page.byClass('rc-submenu-choice')[0]);
    const rows = () => page.find(node => node.props.role === 'menuitemradio');
    assert.equal(textOf(page.oneByClass('rc-model-provider')), 'OpenAI');
    assert.deepEqual(rows().map(textOf), ['First', 'Second']);
    assert.equal(rows()[0].props['aria-checked'], true);
    await page.type(page.oneByLabel('Search models'), 'second');
    assert.deepEqual(rows().map(textOf), ['Second']);
    await page.click(rows()[0]);
    assert.equal(selected, models[1]);
  } finally {
    await page.unmount();
  }
});

scenario('catalog scans happen only when a model submenu needs new rows', async context => {
  withDom(context);
  Object.assign(document, { body: { nodeType: 1, children: [], createNodeMock: hostNode } });
  let scans = 0, details = 0, revision = 0, redraw = () => {};
  const catalog = {
    get models() { scans++; return ['provider/m1', 'provider/m2']; },
    get details() { details++; return [{ reference: 'provider/m1', provider_label: 'First vendor', display_name: 'First' }]; },
    current: 'provider/m1',
  };
  const client = { models: async () => catalog } as unknown as RemoteClient;
  const page = await mount({ getSnapshot: () => revision, subscribe: notify => { redraw = notify; return () => {}; } }, () =>
    createElement(Controls, { locale: 'en', disabled: false, client, controller: {} as SessionController, controls: {
      qualified_model: 'extra/selected',
      permission: { requested: 'default', effective: 'default', options: [] },
      reasoning: { requested: { type: 'automatic' }, effective: { type: 'automatic' }, spec: {
        options: [], provider_default: { type: 'automatic' }, forced_reasoning: false, editable: true,
      } },
    } }));
  try {
    const update = () => page.during(() => { revision++; redraw(); });
    await update(); await update();
    assert.deepEqual([scans, details], [0, 1]);
    await page.click(page.oneByClass('rc-picker-model'));
    assert.equal(scans, 0);
    await page.click(page.byClass('rc-submenu-choice')[0]);
    assert.equal(scans, 1);
    assert.ok(page.text().includes('extra/selected'));
    await update(); await update();
    assert.deepEqual([scans, details], [1, 1]);
    await page.type(page.oneByLabel('Search models'), 'first');
    assert.deepEqual([scans, details], [2, 1]);
  } finally { await page.unmount(); }
});
