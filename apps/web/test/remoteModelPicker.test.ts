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
