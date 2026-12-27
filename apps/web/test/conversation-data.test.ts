import { createElement } from 'react';
import assert from 'node:assert/strict';
import type { TeamsApi } from '../../../packages/teams/index';
import type { TeamVisualization } from '../../../packages/teams/visualization';
import { loadTeamsModule } from './support/loadTeamsModule';
import { mount, scenario, withDom } from './support/workspacePage';

const { CardDataPermissions, DataPermissions, DataProposals } =
  loadTeamsModule<typeof import('../../../packages/teams/ConversationData')>('ConversationData');
const still = { subscribe: () => () => {}, getSnapshot: () => 0 };
const scope = { teamId: 'team', generation: 4, conversationId: 'channel' };
const target = { title: 'Product · Expenses', locale: 'en', scope };
const proposal = { id: 'req', title: 'Lunch', action: 'create', canDecide: true, requester: 'alice',
  teamOwned: true, sharedBotId: 'ledger', botName: 'Ledger', expiresAt: Date.now() + 120000,
  fields: [{ id: 'amount', label: 'Total', type: 'number' }], value: { amount: 32 } };
const grant = { grant: 'grant1', dataset: 'expenses', title: 'Expenses', canManage: true, canChangeMode: true, mode: 'edit' };
function service(answer: (body: Record<string, unknown>) => unknown) {
  const calls: Record<string, unknown>[] = [];
  const api = { async datasets(body: Record<string, unknown>) {
    const { request, ...route } = body;
    assert.deepEqual(route, { action: 'conversationData', ...scope });
    calls.push(request as Record<string, unknown>);
    return answer(calls.at(-1)!);
  } } as TeamsApi;
  return { api, calls };
}

scenario('Bot approvals only show to the active recipient. Team creation defaults to view only and the owner can choose shared editing', async context => {
  withDom(context);
  for (const [choice, decision] of [['live', 'approve'], ['edit', 'approve'], ['live', 'deny']]) {
    let decided = false;
    const { api, calls } = service(body => {
      if (body.action === 'list') return { grants: [], proposals: decided ? [] : [
        proposal, { ...proposal, id: 'other', title: 'Other request', canDecide: false },
        { ...proposal, id: 'expired', title: 'Expired', expiresAt: 1 },
      ] };
      decided = true;
      return { status: decision === 'approve' ? 'approved' : 'denied' };
    });
    const page = await mount(still, () => createElement(DataProposals, { ...target, api, latest: 1, participantName: () => 'Alice' }));
    assert.deepEqual(calls, [{ action: 'list', pendingOnly: true }]);
    assert.match(page.text(), /Lunch.*Team table.*Alice.*Total.*32.*Ledger/u);
    assert.doesNotMatch(page.text(), /Other request|Expired/u);
    const select = page.oneByLabel('Data permissions');
    assert.equal(select.props.value, 'live');
    if (choice !== 'live') await page.type(select, choice);
    await page.click(page.button(decision === 'deny' ? 'Decline' : 'Approve'));
    assert.deepEqual(calls[1], { action: 'decide', decision, id: 'req', ...(decision === 'approve' ? { mode: choice } : {}) });
    assert.equal(calls[2].action, 'list');
    assert.equal(page.has('Approve'), false);
    await page.unmount();
  }
});

scenario('everyday patch approvals display previous and proposed values without granting any mode', async context => {
  withDom(context);
  const { api, calls } = service(body => body.action === 'list' ? { grants: [], proposals: [{ ...proposal, action: 'patch',
    previous: { amount: 32 }, value: { amount: 35 }, record: 'lunch', dataset: 'daily' }] } : { status: 'approved' });
  const page = await mount(still, () => createElement(DataProposals, { ...target, api, latest: 2, participantName: () => 'Alice' }));
  assert.match(page.text(), /daily.*lunch.*32 → 35/u);
  assert.equal(page.find(node => node.type === 'select').length, 0);
  await page.click(page.button('Approve'));
  assert.deepEqual(calls[1], { action: 'decide', decision: 'approve', id: 'req' });
  await page.unmount();
});

scenario('conversation details retry only the selected grant and do not mutate other permissions', async context => {
  withDom(context);
  let mode = 'edit', attempts = 0;
  const { api, calls } = service(body => {
    if (body.action === 'list') return { grants: [{ ...grant, mode }, { ...grant, grant: 'grant2', canManage: false }], proposals: [] };
    if (++attempts === 1) throw new Error('DATA_UNAVAILABLE');
    mode = 'live';
    return { status: 'updated' };
  });
  const page = await mount(still, () => createElement(DataPermissions, { ...target, api }));
  assert.equal(calls.length, 0);
  await page.click(page.button('Data permissions'));
  assert.deepEqual(calls[0], { action: 'list' });
  assert.match(page.text(), /Grant grant1.*Grant grant2/u);
  await page.click(page.button('View only'));
  await page.click(page.button('View only'));
  const changes = calls.filter(item => item.action === 'access');
  assert.equal(changes.length, 2);
  assert.deepEqual(changes[0], changes[1]);
  assert.ok(changes[0].operation);
  assert.equal(changes[0].grant, 'grant1');
  assert.equal(changes[0].mode, 'live');
  assert.equal(page.button('View only').props['aria-pressed'], true);
  await page.unmount();
});

scenario('card menu manages the current binding for its own alias', async context => {
  withDom(context);
  const { api, calls } = service(body => body.action === 'list' ? { grants: [grant], proposals: [proposal] } : { status: 'revoked' });
  const visualization: TeamVisualization = { reference: { kind: 'pageVersion', page: 'viz_1', version: 'a'.repeat(64) },
    title: 'Lunch', bindings: [{ alias: 'costs', reference: { kind: 'dataset', dataset: 'expenses' }, mode: 'edit', grant: 'grant1' }] };
  const page = await mount(still, () => createElement(CardDataPermissions, { ...target, api, visualization }));
  await page.click(page.oneByLabel('More'));
  await page.click(page.button('Data permissions'));
  assert.deepEqual(calls[0], { action: 'list', messageId: 'viz_1', alias: 'costs' });
  assert.equal(page.has('Approve'), false);
  await page.click(page.button('Stop sharing'));
  assert.equal(calls[1].mode, 'revoke');
  assert.deepEqual(calls[2], calls[0]);
  await page.unmount();
});

scenario('unfinished permissions and approvals can resume after reopen without creating a new operation or changing the approved mode', async context => {
  withDom(context);
  const interrupted = { ...grant, mode: 'live', operation: 'same-op' };
  const { api, calls } = service(body => body.action === 'list'
    ? { grants: [], proposals: body.pendingOnly ? [{ ...proposal, saving: true, savingMode: 'edit' }] : [], pendingAccess: body.pendingOnly ? [] : [interrupted] }
    : { status: body.action === 'decide' ? 'approved' : 'updated' });
  const details = await mount(still, () => createElement(DataPermissions, { ...target, api }));
  await details.click(details.button('Data permissions'));
  assert.equal(details.has('Stop sharing'), true);
  await details.click(details.button('Retry'));
  assert.deepEqual(calls[1], { action: 'access', mode: 'live', operation: 'same-op', dataset: 'expenses', grant: 'grant1' });
  await details.unmount();
  calls.length = 0;
  const approvals = await mount(still, () => createElement(DataProposals, { ...target, api, latest: 1, participantName: () => 'Alice' }));
  assert.equal(approvals.has('Decline'), false);
  const control = approvals.oneByLabel('Data permissions');
  assert.equal(control.props.disabled, true);
  assert.equal(control.props.value, 'edit');
  await approvals.click(approvals.button('Retry'));
  assert.deepEqual(calls[1], { action: 'decide', decision: 'approve', id: proposal.id, mode: 'edit' });
  await approvals.unmount();
});

scenario('a new owner explicitly reauthorizes the current channel even when choosing the former mode. Stopping sharing never sends the renewal token', async context => {
  withDom(context);
  const renewal = 'a'.repeat(43);
  for (const [label, mode] of [['Edit together', 'edit'], ['View only', 'live'], ['Stop sharing', 'revoke']]) {
    const { api, calls } = service(body => body.action === 'list'
      ? { grants: [{ ...grant, canChangeMode: true, renewal }], proposals: [] }
      : { status: mode === 'revoke' ? 'revoked' : 'updated' });
    const page = await mount(still, () => createElement(DataPermissions, { ...target, api }));
    await page.click(page.button('Data permissions'));
    assert.match(page.text(), /Reauthorize for current channel participants/u);
    assert.equal(page.text().includes(renewal), false);
    assert.equal(page.button('View only').props.disabled, false);
    assert.equal(page.button('Edit together').props.disabled, false);
    assert.deepEqual([...calls], [{ action: 'list' }]);
    await page.click(page.button(label));
    assert.ok(calls[1].operation);
    assert.deepEqual(calls[1], { action: 'access', mode, grant: grant.grant, dataset: grant.dataset,
      operation: calls[1].operation, ...(mode === 'revoke' ? {} : { renewal }) });
    await page.unmount();
  }
});

scenario('a renewal value alone never confers grant management or mode changes', async context => {
  withDom(context);
  for (const overrides of [{ canManage: false, canChangeMode: true }, { canChangeMode: false }, { canChangeMode: true, renewal: 'invalid' }]) {
    const { api, calls } = service(() => ({ grants: [{ ...grant, renewal: 'a'.repeat(43), ...overrides }], proposals: [] }));
    const page = await mount(still, () => createElement(DataPermissions, { ...target, api }));
    await page.click(page.button('Data permissions'));
    assert.doesNotMatch(page.text(), /Reauthorize/u);
    assert.equal(page.has('Edit together'), false);
    assert.equal(page.has('View only'), false);
    assert.equal(page.has('Stop sharing'), overrides.canManage !== false);
    assert.deepEqual(calls, [{ action: 'list' }]);
    await page.unmount();
  }
});

scenario('conversation permissions can decide a pending creation before any grant exists', async context => {
  withDom(context);
  for (const decision of ['approve', 'deny']) {
    let decided = false;
    const { api, calls } = service(body => {
      if (body.action === 'list') return { grants: [], proposals: decided ? [] : [
        proposal, { ...proposal, title: 'Denied', canDecide: false }, { ...proposal, title: 'Expired', expiresAt: 1 },
      ] };
      decided = true;
      return { status: decision === 'approve' ? 'approved' : 'denied' };
    });
    const page = await mount(still, () => createElement(DataPermissions, { ...target, api, participantName: () => 'Alice' }));
    await page.click(page.button('Data permissions'));
    assert.match(page.text(), /Lunch.*Alice.*Ledger/u);
    assert.doesNotMatch(page.text(), /No active data permissions|Denied|Expired/u);
    if (decision === 'approve') await page.type(page.oneByLabel('Data permissions'), 'edit');
    await page.click(page.button(decision === 'approve' ? 'Approve' : 'Decline'));
    assert.deepEqual(calls[1], { action: 'decide', id: 'req', decision, ...(decision === 'approve' ? { mode: 'edit' } : {}) });
    assert.equal(page.has('Approve'), false);
    await page.unmount();
  }
});

scenario('an interrupted edit can be stopped explicitly under a fresh operation', async context => {
  withDom(context);
  const { api, calls } = service(body => body.action === 'list'
    ? { grants: [], proposals: [], pendingAccess: [{ ...grant, operation: 'interrupted' }] }
    : { status: 'revoked' });
  const page = await mount(still, () => createElement(DataPermissions, { ...target, api }));
  await page.click(page.button('Data permissions'));
  await page.click(page.button('Stop sharing'));
  assert.equal(calls[1].mode, 'revoke');
  assert.equal(calls[1].grant, grant.grant);
  assert.ok(calls[1].operation && calls[1].operation !== 'interrupted');
  await page.unmount();
});
