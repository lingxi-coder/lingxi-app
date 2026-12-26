import assert from 'node:assert/strict';
import { createElement } from 'react';
import type { TeamsApi, VoiceAdmission } from '../../../packages/teams';
import { loadTeamsModule } from './support/loadTeamsModule';
import { hostNode, reactTestRenderer, scenario, withDom } from './support/workspacePage';

const { TeamCallButton } = loadTeamsModule<typeof import('../../../packages/teams/TeamCallButton')>('TeamCallButton');

scenario('room join can be cancelled during the lazy import and a retry admits only once', async context => {
  withDom(context);
  const { create, act } = reactTestRenderer();
  const requests: VoiceAdmission[] = [];
  function render(rooms: boolean) {
    const api = {
      async teamVoice(request: VoiceAdmission) {
        requests.push(request);
        if (request.action === 'capabilities') return { rooms };
        throw new Error('Admission denied');
      },
    } as TeamsApi;
    return createElement(TeamCallButton, { api, title: 'Room', locale: 'en',
      scope: { teamId: 'team', generation: 1, conversationId: 'chat' } });
  }
  let tree: ReturnType<typeof create>;
  await act(async () => { tree = create(render(false), { createNodeMock: hostNode }); });
  context.after(() => act(async () => { tree.unmount(); }));
  assert.equal(tree.toJSON(), null);
  await act(async () => { tree.update(render(true)); });
  const dialog = () => tree.root.findByType('dialog');
  const join = () => dialog().findByType('footer').findAllByType('button')[0].props.onClick();
  const admitted = () => requests.filter(request => request.action === 'joinRoom');
  await act(async () => {
    const pending = join();
    dialog().props.onCancel({ preventDefault() {} });
    await pending;
  });
  assert.deepEqual(admitted(), []);
  await act(async () => {
    const start = dialog().findByType('footer').findAllByType('button')[0].props.onClick;
    await Promise.all([start(), start()]);
  });
  assert.deepEqual(admitted(), [{ action: 'joinRoom', teamId: 'team', generation: 1, conversationId: 'chat' }]);
  assert.equal(dialog().findAllByProps({ role: 'alert' }).length, 1);
});
