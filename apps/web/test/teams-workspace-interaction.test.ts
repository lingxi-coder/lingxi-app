import assert from 'node:assert/strict';
import { type TestContext } from 'node:test';
import { createElement, Fragment, useState } from 'react';
import { CHANNEL_DUTIES, DEFAULT_POSTING } from '../../../packages/teams/channel-settings';
import type { ChatSchedule } from '../../../packages/teams/execution';
import type { MessageCommand, MessageMutation, TeamConversation } from '../../../packages/teams/messages';
import { TeamsWorkspace, type TeamsSnapshot } from '../../../packages/teams/workspace';
import { FakeTeams, botCard, conversation, memoryStorage, members, message, team, uid, until } from './support/fakeTeams';
import { loadTeamsModule } from './support/loadTeamsModule';
import { classes, editorNode, hostNode, mount, reactTestRenderer, scenario, settle, textOf, withDom } from './support/workspacePage';
import { FakeFriends } from './support/fakeFriends';
import { testingLocales } from './support/teamsTestLocales';

// These tests drive the components' event handlers and effects through react-test-renderer (see support/workspacePage).
const { TeamConversationView } = loadTeamsModule<typeof import('../../../packages/teams/TeamConversationView')>('TeamConversationView');
const { TeamDetailsDrawer } = loadTeamsModule<typeof import('../../../packages/teams/TeamDetailsDrawer')>('TeamDetailsDrawer');
const { ChannelDirectory, ChannelPanelContent, TeamChannelAdmins } = loadTeamsModule<typeof import('../../../packages/teams/ChannelManagement')>('ChannelManagement');
const { TeamSettingsSurface, useTeamsPanel } = loadTeamsModule<typeof import('../../../packages/teams/TeamSettingsSurface')>('TeamSettingsSurface');
const { TeamSettingsPage } = loadTeamsModule<typeof import('../../../packages/teams/TeamSettingsPage')>('TeamSettingsPage');
const { TeamSettingsDialog } = loadTeamsModule<typeof import('../../../packages/teams/TeamSettingsDialog')>('TeamSettingsDialog');
const { TeamSidebar } = loadTeamsModule<typeof import('../../../packages/teams/TeamSidebar')>('TeamSidebar');
const { InvitationList } = loadTeamsModule<typeof import('../../../packages/teams/ManagementFields')>('ManagementFields');
const { CreateTeamDialog } = loadTeamsModule<typeof import('../../../packages/teams/team-dialogs')>('team-dialogs');
const { useTeamsWorkspace } = loadTeamsModule<typeof import('../../../packages/teams/useTeamsWorkspace')>('useTeamsWorkspace');
const { useFriendsWorkspace } = loadTeamsModule<typeof import('../../../packages/teams/useFriendsWorkspace')>('useFriendsWorkspace');

// ── Fixture ──

const at = (minute: number) => new Date(2026, 10, 2, 11, minute).toISOString();
const verifiedChannel = (row: TeamConversation) => ({
  channel: { id: row.id, title: row.title, description: row.description ?? '', visibility: row.visibility ?? 'invite',
    admission: row.admission ?? 'direct', posting: row.posting ?? DEFAULT_POSTING },
  members: ['alice', 'bob'], grants: {}, duties: CHANNEL_DUTIES, assign: true, delegate: false, invites: [],
});

async function open(context: TestContext, setup: (fake: FakeTeams) => void = () => {}) {
  withDom(context);
  const fake = new FakeTeams();
  const bot = botCard();
  fake.teams = [team('team-aaaa', { name: 'Acme', role: 'owner' }), team('team-bbbb', { name: 'Beta', generation: 2 })];
  fake.bots = [bot];
  fake.conversations.set('team-aaaa', [
    conversation('chan-general', { title: 'general', participants: ['user:alice', 'user:bob', `shared_bot:${bot.sharedBotId}`], lastSeq: 3, lastReadSeq: 1, lastMessage: { id: 'message-3', seq: 3, at: at(3), preview: 'Three', author: { kind: 'user', uid: 'bob' } } }),
    conversation('dm-bob', { kind: 'group', title: 'Alice, Bob', lastSeq: 0, lastReadSeq: 0 }),
  ]);
  fake.conversations.set('team-bbbb', [conversation('chan-b', { lastSeq: 2, lastReadSeq: 0 })]);
  fake.threads.set('chan-general', [
    message(1, { text: 'One', createdAt: at(1) }),
    message(2, { text: 'Mine', author: { kind: 'user', uid: 'alice' }, createdAt: at(2) }),
    message(3, { text: 'Three', createdAt: at(3) }),
  ]);
  setup(fake);
  const workspace = new TeamsWorkspace(fake.api, uid, { storage: memoryStorage, environment: new EventTarget(), refreshDelay: 5 });
  context.after(() => workspace.close());
  const snapshot = (): TeamsSnapshot => workspace.getSnapshot();
  await until(() => snapshot().conversations.length === 2 && snapshot().botsLoaded, 'the team to load');
  return { fake, workspace, snapshot, bot };
}


const conversationView = (workspace: TeamsWorkspace, more: Record<string, unknown> = {}) => (snapshot: TeamsSnapshot) => createElement(TeamConversationView, { workspace, snapshot, locale: 'en', now: new Date(2026, 10, 2, 12).getTime(), ...more } as never);
const mutations = (fake: FakeTeams): MessageMutation[] => fake.commands.filter((command): command is MessageMutation => command.action === 'mutate');
const commandsOf = (fake: FakeTeams, action: MessageCommand['action']) => fake.commands.filter(command => command.action === action);

scenario('a channel schedule receipt selects its exact schedule and applies management rights', async context => {
  const strings = testingLocales.en;
  const calls: MessageCommand[] = [];
  const previews: MessageCommand[] = [];
  const own: ChatSchedule = {
    id: 'schedule-own', sharedBotId: botCard().sharedBotId, conversationId: 'chan-general', creatorUid: uid,
    title: 'Morning brief', prompt: 'Summarize today’s agenda', cron: '0 9 * * 1-5', timeZone: 'America/Los_Angeles',
    status: 'active', revision: 2, nextRunAt: Date.parse('2026-12-04T17:00:00Z'), canManage: true, canDisable: true,
    lastRun: { state: 'future_state', reason: 'UNKNOWN_SCHEDULER_REASON', scheduledFor: Date.parse('2026-12-03T17:00:00Z') },
    pendingRun: { state: 'offline', reason: 'HOST_UNAVAILABLE', scheduledFor: Date.parse('2026-12-03T20:00:00Z') },
  };
  const other: ChatSchedule = {
    ...own, id: 'schedule-other', creatorUid: 'bob', prompt: 'Summarize channel activity', canManage: false,
    nextRunAt: Date.parse('2026-12-07T17:00:00Z'),
    lastRun: { state: 'completed', scheduledFor: Date.parse('2026-12-03T17:00:00Z'), resultText: 'Latest published <b>brief</b>\nThree updates.' },
    pendingRun: { state: 'busy', reason: 'SCHEDULE_ALREADY_RUNNING', scheduledFor: Date.parse('2026-12-04T17:00:00Z') },
    lastMissed: { from: Date.parse('2026-12-01T17:00:00Z'), through: Date.parse('2026-12-02T17:00:00Z'), reason: 'SCHEDULE_COALESCED' },
  };
  const neighbor = { ...own, id: 'schedule-neighbor' };
  const receipt = message(1, {
    author: { kind: 'shared_bot', sharedBotId: own.sharedBotId, displayName: 'Fixture Bot' },
    text: 'Scheduled the brief', chatScheduleId: other.id,
  });
  const { fake, workspace, snapshot } = await open(context, fake => {
    fake.conversations.get('team-aaaa')![0]!.channelMemberGenerations = { [`user:${uid}`]: 7 };
    fake.threads.set('chan-general', [receipt]);
    const original = fake.messages;
    fake.messages = async <T>(command: MessageCommand) => {
      if (command.action === 'listChatSchedules') {
        calls.push(command);
        if (command.payload.scheduleId) {
          return { schedules: [own, other, neighbor].filter(row => row.id === command.payload.scheduleId) } as T;
        }
        assert.equal(command.payload.summary, true);
        const rows = command.payload.after ? [other] : [own, neighbor];
        return { schedules: rows.map(({ prompt, ...row }) => row), nextCursor: command.payload.after ? null : '1796317200000:schedule-neighbor' } as T;
      }
      if (command.action === 'changeChatSchedule') {
        calls.push(command);
        return { schedule: { ...other, revision: 3, status: 'paused', nextRunAt: undefined, pendingRun: undefined } } as T;
      }
      if (command.action === 'noticeMessage') {
        previews.push(command);
        return { messages: [receipt] } as T;
      }
      if (command.action === 'getTask') return { taskId: 'task-smoke', conversationId: 'chan-general', state: 'completed', replyId: receipt.id } as T;
      return original<T>(command);
    };
  });
  workspace.selectConversation('chan-general');
  await until(() => snapshot().messages.length === 1);
  const page = await mount(workspace, conversationView(workspace)); context.after(() => page.unmount());
  assert.equal(calls.length, 0);
  await page.click(page.oneByClass('tw-schedule-menu').findByType('button'));
  await page.click(page.find(node => node.props.role === 'menuitem' && textOf(node) === strings.teams_chat_schedules)[0]);
  assert.equal(page.byClass('tw-schedule-row').length, 2);
  assert.match(page.byClass('tw-schedule-row').map(textOf).join(' '), /schedule-own.+schedule-neighbor/);
  assert.doesNotMatch(page.text(), /Summarize/);
  await page.click(page.button(strings.tw_dataset_next));
  assert.equal(page.byClass('tw-schedule-row').length, 1);
  assert.ok(textOf(page.byClass('tw-schedule-row')[0]).includes(strings.teams_chat_schedule_run_busy));
  assert.equal(page.has(strings.tw_dataset_next), false);
  await page.click(page.button(strings.tw_dsw_previous));
  await page.click(page.byClass('tw-schedule-row')[0]);
  assert.ok(page.text().includes(strings.teams_chat_schedule_run_unknown));
  assert.doesNotMatch(page.text(), /UNKNOWN_SCHEDULER_REASON/);
  await page.click(page.button(strings.teams_chat_schedule_edit));
  assert.equal(page.find(node => node.type === 'input' && node.props.name === 'timeZone')[0].props.defaultValue, 'America/Los_Angeles');
  assert.ok(page.text().includes(strings.teams_chat_schedule_run_offline));
  await page.click(page.oneByLabel(strings.common_close));
  await page.click(page.button(strings.teams_chat_schedule_open));
  assert.match(page.text(), /Summarize channel activity.+America\/Los_Angeles/);
  assert.ok(page.text().includes(strings.teams_chat_schedule_run_succeeded));
  assert.deepEqual(page.oneByClass('tw-schedule-result').children, [other.lastRun?.resultText]);
  assert.ok(page.text().includes(strings.teams_chat_schedule_reason_already_running));
  assert.match(page.text(), /Next run · Dec 7, 2026.+Waiting for the previous run · Dec 4, 2026.+Last run · Dec 3, 2026/);
  assert.ok(page.text().includes(strings.teams_chat_schedule_reason_coalesced));
  assert.match(page.text(), /Dec 1, 2026.+Dec 2, 2026/);
  assert.doesNotMatch(page.text(), /Summarize today/);
  assert.equal(page.has(strings.teams_chat_schedule_edit), false);
  await page.click(page.button(strings.teams_chat_schedule_pause));
  assert.equal(page.text().includes(strings.teams_chat_schedule_run_busy), false);
  assert.ok(page.text().includes(strings.teams_chat_schedule_run_succeeded));
  assert.equal(page.has(strings.teams_chat_schedule_resume), false);
  assert.equal(page.has(strings.teams_chat_schedule_disable), true);
  assert.deepEqual(calls.map(command => 'payload' in command && command.payload), [
    { conversationId: 'chan-general', channelGeneration: 7, summary: true },
    { conversationId: 'chan-general', channelGeneration: 7, summary: true, after: '1796317200000:schedule-neighbor' },
    { conversationId: 'chan-general', channelGeneration: 7, summary: true },
    { conversationId: 'chan-general', channelGeneration: 7, scheduleId: own.id },
    { conversationId: 'chan-general', channelGeneration: 7, scheduleId: other.id },
    { conversationId: 'chan-general', channelGeneration: 7, action: 'pause', scheduleId: other.id, expectedRevision: 2 },
  ]);
  await page.click(page.oneByLabel(strings.common_close));
  workspace.selectConversation('dm-bob');
  await until(() => snapshot().conversation?.id === 'dm-bob');
  await page.during(() => {});
  assert.equal(page.byClass('tw-schedule-menu').length, 0);

  await page.unmount();
  workspace.selectConversation('chan-general');
  await until(() => snapshot().conversation?.id === 'chan-general');
  const reads = commandsOf(fake, 'read').length;
  const notice = await mount(workspace, conversationView(workspace, {
    notificationTarget: { key: 'team:team-aaaa:chan-general', generation: 1, through: receipt.seq, messageId: receipt.id,
      kind: 'completion', taskId: 'task-smoke' },
  }));
  context.after(() => notice.unmount());
  assert.deepEqual(previews, [{
    action: 'noticeMessage', teamId: 'team-aaaa', generation: 1,
    conversationId: 'chan-general', seq: receipt.seq, messageId: receipt.id,
  }]);
  await notice.click(notice.button(strings.teams_chat_schedule_open));
  assert.match(notice.text(), /Summarize channel activity/);
  assert.equal(commandsOf(fake, 'read').length, reads);
});

scenario('schedule edits replay an uncertain write and require a fresh revision after a conflict', async context => {
  const strings = testingLocales.en;
  const edits: Extract<MessageCommand, { action: 'changeChatSchedule' }>[] = [];
  let schedule: ChatSchedule = {
    id: 'schedule-edit', sharedBotId: botCard().sharedBotId, conversationId: 'chan-general', creatorUid: uid,
    title: 'Daily summary', prompt: 'Original instructions', cron: '0 9 * * *', timeZone: 'America/Los_Angeles',
    status: 'active', revision: 2, canManage: true, canDisable: true,
  };
  let delayRead = false;
  let readSignal: AbortSignal | undefined;
  let finishRead: (() => void) | undefined;
  const { workspace, snapshot } = await open(context, fake => {
    fake.threads.set('chan-general', [message(1, {
      author: { kind: 'shared_bot', sharedBotId: schedule.sharedBotId, displayName: 'Fixture Bot' },
      text: 'Set up the daily summary', chatScheduleId: schedule.id,
    })]);
    const original = fake.api.messages;
    fake.api.messages = async <T>(command: MessageCommand, signal?: AbortSignal): Promise<T> => {
      if (command.action === 'listChatSchedules') {
        assert.equal(command.payload.scheduleId, schedule.id);
        if (delayRead) {
          readSignal = signal;
          await new Promise<void>(resolve => { finishRead = resolve; });
        }
        return { schedules: [schedule] } as T;
      }
      if (command.action !== 'changeChatSchedule') return original<T>(command, signal);
      edits.push(command);
      if (edits.length === 2) return { schedule } as T;
      if (command.payload.expectedRevision !== schedule.revision) throw new Error('SCHEDULE_REVISION_CONFLICT');
      schedule = { ...schedule, prompt: command.payload.prompt!, revision: schedule.revision + 1 };
      if (edits.length === 1) throw new Error('NETWORK');
      return { schedule } as T;
    };
  });
  workspace.selectConversation('chan-general');
  await until(() => snapshot().messages.length === 1);
  const page = await mount(workspace, conversationView(workspace));
  context.after(() => page.unmount());

  const openEditor = async () => page.click(page.button(strings.teams_chat_schedule_edit));
  let draft = '';
  const NativeFormData = globalThis.FormData;
  globalThis.FormData = class extends NativeFormData {
    constructor() {
      super();
      this.set('title', schedule.title);
      this.set('prompt', draft);
      this.set('cron', schedule.cron);
      this.set('timeZone', schedule.timeZone);
    }
  };
  context.after(() => { globalThis.FormData = NativeFormData; });
  const save = async (prompt: string) => {
    draft = prompt;
    const form = page.oneByClass('tw-schedules').findByType('form');
    await page.submit(form);
  };
  await page.click(page.button(strings.teams_chat_schedule_open));
  await openEditor();
  await save('Updated instructions');
  assert.ok(page.find(node => node.props.role === 'alert').length);
  await save('Updated instructions');
  assert.equal(edits[0].commandId, edits[1].commandId);
  assert.deepEqual(edits[0].payload, edits[1].payload);
  assert.equal(textOf(page.oneByClass('tw-schedule-prompt')), 'Updated instructions');

  await openEditor();
  schedule = { ...schedule, prompt: 'Changed elsewhere', revision: 4 };
  await save('Third set of instructions');
  assert.ok(page.text().includes(strings.teams_chat_schedule_changed));
  assert.equal(page.button(strings.common_save).props.disabled, true);
  await page.click(page.button(strings.teams_list_refresh));
  assert.equal(textOf(page.oneByClass('tw-schedule-prompt')), 'Changed elsewhere');
  await openEditor();
  await save('Third set of instructions');
  assert.deepEqual(edits.map(command => command.payload.expectedRevision), [2, 2, 3, 4]);
  assert.notEqual(edits[2].commandId, edits[3].commandId);
  assert.equal(textOf(page.oneByClass('tw-schedule-prompt')), 'Third set of instructions');

  await page.click(page.oneByLabel(strings.common_close));
  delayRead = true;
  await page.click(page.button(strings.teams_chat_schedule_open));
  assert.equal(readSignal?.aborted, false);
  workspace.selectConversation('dm-bob');
  await until(() => snapshot().conversation?.id === 'dm-bob');
  await page.during(() => {});
  assert.equal(readSignal?.aborted, true);
  await page.during(() => finishRead?.());
  assert.doesNotMatch(page.text(), /Third set of instructions/);
});

scenario('a task report is opened by its immutable release and paged within its conversation grant', async context => {
  const calls: Record<string, unknown>[] = [];
  const { workspace, snapshot } = await open(context, fake => {
    fake.threads.set('chan-general', [message(1, {
      author: { kind: 'task', taskId: 'orders-daily', logicalRun: 'today', displayName: 'Daily orders' },
      resourceRef: { kind: 'reportRelease', dataset: 'orders', release: 'morning' },
      resourceGrant: 'grant',
    })]);
    fake.api.datasets = async <T>(request: Record<string, unknown>): Promise<T> => {
      if (request.action === 'conversationData') {
        assert.deepEqual(request.request, { action: 'list', pendingOnly: true });
        return { grants: [], proposals: [] } as T;
      }
      calls.push(request);
      if (request.action === 'teamVisualization') return { audience: { alice: 1, bob: 1 }, audienceDigest: 'fixture-audience' } as T;
      const command = request.command as { action: string; after?: string };
      assert.equal(command.action, 'openReport');
      return {
        title: 'Morning orders',
        metric: { kind: 'sum', field: 'amount', scale: 2 },
        groups: command.after ? [{ group: 'south', units: '-5' }] : [{ group: 'north', units: '900719925474099301' }],
        cursor: command.after ? null : 'north',
      } as T;
    };
  });
  workspace.selectConversation('chan-general');
  await until(() => snapshot().messages.length === 1, 'the report message');
  const page = await mount(workspace, conversationView(workspace));
  context.after(() => page.unmount());
  assert.deepEqual(calls, [], 'reading a channel does not look up visualization publishing rights');
  await page.click(page.button('Open fixed data'));
  assert.match(page.text(), /Morning orders.*9007199254740993\.01/);
  await page.click(page.button('Next page'));
  assert.match(page.text(), /south-0\.05/);
  assert.deepEqual(calls.map(({ dataset, via, command }) => [dataset, via, command]), [
    ['orders', 'grant', { action: 'openReport', release: 'morning' }],
    ['orders', 'grant', { action: 'openReport', release: 'morning', after: 'north' }],
  ]);
});

scenario('the channel add menu checks visualization access on demand and retries a failed check', async context => {
  const requests: string[] = [];
  const { workspace, snapshot } = await open(context, fake => {
    fake.api.datasets = async <T>(command: Record<string, unknown>): Promise<T> => {
      const request = command.request as { action: string; conversationId: string };
      assert.equal(command.action, 'teamVisualization');
      requests.push(request.conversationId);
      if (requests.length === 1) throw new Error('DATA_ACCESS_REQUIRED');
      return { audience: { alice: 1 }, audienceDigest: 'permitted' } as T;
    };
  });
  workspace.selectConversation('chan-general');
  await until(() => snapshot().messages.length === 3 && !snapshot().offline);
  const page = await mount(workspace, conversationView(workspace));
  context.after(() => page.unmount());
  const add = () => page.find(node => node.type === 'button' && node.props['aria-label'] === 'Add to message')[0]!;
  const visualization = () => page.find(node => node.props.role === 'menuitem' && textOf(node) === 'Add visualization');
  assert.deepEqual(requests, []);
  await page.click(add());
  assert.equal(visualization().length, 0);
  await page.click(add());
  await page.click(add());
  assert.deepEqual(requests, ['chan-general', 'chan-general']);
  assert.equal(visualization().length, 1);
  assert.equal(page.find(node => node.type === 'dialog').length, 0, 'the form is created when the action is chosen');
  await page.click(add());
  await page.click(add());
  assert.equal(requests.length, 2, 'reopening a checked channel menu reuses the grant');
});

scenario('the unread separator points to the parent post while collapsed and to the actual reply when expanded', async context => {
  const post = message(1, { text: 'Old parent post', channelPost: true, createdAt: at(1) });
  const reply = message(2, { text: 'First unread reply', postId: post.id, replyTo: post.id, createdAt: at(2) });
  const { workspace, snapshot } = await open(context, fake => {
    fake.threads.set('chan-general', [post, reply, message(3, { text: 'Later top-level message', createdAt: at(3) })]);
    const original = fake.api.messages;
    fake.api.messages = async <T>(command: MessageCommand): Promise<T> => command.action === 'postHistory'
      ? { root: post, replies: [reply], next: null } as T
      : original<T>(command);
  });
  workspace.selectConversation('chan-general');
  await until(() => snapshot().messages.length === 3, 'the post and its reply');
  const page = await mount(workspace, conversationView(workspace));
  try {
    const separators = () => page.find(node => node.props['data-unread-divider'] !== undefined);
    assert.equal(separators().length, 1);
    assert.equal(separators()[0].parent.props.className, 'tw-post-discussion');
    assert.doesNotMatch(page.text(), /First unread reply/);

    const collapsed = page.find(node => node.type === 'button' && !!node.props['aria-controls'] && node.props['aria-expanded'] === false);
    assert.equal(collapsed.length, 1);
    await page.click(collapsed[0]);
    assert.equal(separators().length, 1);
    assert.equal(separators()[0].type, 'li');
    const replyList = separators()[0].parent.parent;
    const observation = (id: string) => page.find(node => node.props['data-message-id'] === id)[0];
    const parentContent = observation(post.id), replyContent = observation(reply.id);
    assert.equal(parentContent.props['data-message-seq'], 1);
    assert.equal(replyContent.props['data-message-seq'], 2);
    assert.equal(parentContent.props['data-notification-candidate'], 'true');
    assert.equal(replyContent.props['data-notification-candidate'], 'true');
    assert.match(textOf(parentContent), /Old parent post/);
    assert.doesNotMatch(textOf(parentContent), /First unread reply/, 'the parent target ends before nested replies');
    assert.match(textOf(replyContent), /First unread reply/);
    assert.match(textOf(replyList), /New messages.*First unread reply/);
    assert.doesNotMatch(textOf(replyList), /Later top-level message/);
  } finally { await page.unmount(); }
});

scenario('a deep-linked historical post and reply reconcile live edits and recalls', async context => {
  const post = message(1, { text: 'Original post', channelPost: true, createdAt: at(1) });
  const reply = message(2, { text: 'Original reply', postId: post.id, replyTo: post.id, createdAt: at(2) });
  const { fake, workspace, snapshot } = await open(context, fake => {
    fake.threads.set('chan-general', [message(3, { text: 'Unrelated recent message', createdAt: at(3) })]);
    const original = fake.api.messages;
    fake.api.messages = async <T>(command: MessageCommand): Promise<T> => command.action === 'postHistory'
      ? { root: post, replies: [reply], next: null } as T
      : original<T>(command);
  });
  workspace.selectConversation('chan-general');
  await until(() => snapshot().messages.length === 1 && !snapshot().offline);
  const page = await mount(workspace, conversationView(workspace, { sharedPostId: post.id }));
  context.after(() => page.unmount());
  await page.during(() => undefined);
  assert.match(page.text(), /Original post.*Original reply/);
  await page.during(() => fake.emit(fake.open('team-aaaa', 'chan-general')[0]!, { kind: 'messages', conversationId: 'chan-general',
    replace: false, updatedIds: [post.id, reply.id],
    messages: [{ ...post, changeSeq: 4, text: 'Edited post' }, { ...reply, changeSeq: 5, recalled: true, text: '' }],
  }));
  assert.match(page.text(), /Edited post/);
  assert.doesNotMatch(page.text(), /Original post|Original reply/);
  assert.equal(snapshot().messages.length, 1, 'the edited rows belong to post history outside the base transcript');
});

scenario('rebasing while a deep-linked post loads replaces the read and ignores its late result', async context => {
  const post = message(1, { channelPost: true, text: 'Current root' });
  const recent = message(3);
  const reads: { signal?: AbortSignal; finish(root: typeof post): void }[] = [];
  const { fake, workspace, snapshot } = await open(context, setup => {
    setup.threads.set('chan-general', [recent]);
    const original = setup.api.messages;
    setup.api.messages = async <T>(command: MessageCommand, signal?: AbortSignal): Promise<T> => {
      if (command.action !== 'postHistory') return original<T>(command, signal);
      return new Promise(resolve => reads.push({ signal, finish: root => resolve({ root, replies: [], next: null } as T) }));
    };
  });
  workspace.selectConversation('chan-general');
  await until(() => snapshot().messages.length === 1 && !snapshot().offline);
  const page = await mount(workspace, conversationView(workspace, { sharedPostId: post.id }));
  context.after(() => page.unmount());
  assert.equal(reads.length, 1);
  await page.during(() => fake.emit(fake.open('team-aaaa', 'chan-general')[0]!, {
    kind: 'messages', conversationId: 'chan-general', messages: [recent], replace: true, rebase: true,
  }));
  assert.equal(reads.length, 2);
  assert.ok(reads[0]!.signal!.aborted);
  await page.during(() => reads[0]!.finish({ ...post, text: 'Obsolete root' }));
  assert.doesNotMatch(page.text(), /Obsolete root/);
  await page.during(() => reads[1]!.finish(post));
  assert.match(page.text(), /Current root/);
});

// ── Composer ──

scenario('composer: Enter sends and clears, Shift+Enter and an input method\'s Enter do not, and the unsent text is kept per conversation', async context => {
  const { fake, workspace, snapshot } = await open(context);
  workspace.selectConversation('chan-general'); await until(() => snapshot().messages.length === 3, 'the thread');
  const page = await mount(workspace, conversationView(workspace)); context.after(() => page.unmount());
  const box = () => page.oneByLabel('Message');
  assert.equal(page.editorText(), '');
  await page.type(box(), 'Hello team');
  assert.equal(page.editorText(), 'Hello team'); assert.equal(workspace.draft('chan-general'), 'Hello team', 'the draft is kept by the workspace');
  assert.equal(await page.key(box(), 'Enter', { shiftKey: true }), false, 'Shift+Enter is a line break'); assert.equal(mutations(fake).length, 0);
  assert.equal(await page.key(box(), 'Enter', { nativeEvent: { isComposing: true }, keyCode: 229 }), false, 'Enter inside an input method is not a send'); assert.equal(mutations(fake).length, 0);
  assert.equal(await page.key(box(), 'Enter'), true);
  await until(() => mutations(fake).length === 1, 'the send');
  const sent = mutations(fake)[0]!;
  assert.deepEqual([sent.operation, sent.conversationId, sent.text, 'targets' in sent, sent.replyTo], ['create', 'chan-general', 'Hello team', false, undefined]);
  assert.equal(page.editorText(), '', 'the box is cleared once the message is queued'); assert.equal(workspace.draft('chan-general'), '');
  assert.equal(await page.key(box(), 'Enter'), true, 'Enter on an empty box is swallowed, not sent'); assert.equal(mutations(fake).length, 1);
  await page.type(box(), 'x'.repeat(8193));
  assert.equal(page.oneByClass('tw-send').props.disabled, true, 'over the byte limit'); assert.ok(page.byClass('tw-count').length === 1);
});

scenario('composer: @ offers the Bots of the conversation, only a chosen Bot is asked, and the text it replaced is removed', async context => {
  const { fake, workspace, snapshot, bot } = await open(context);
  workspace.selectConversation('chan-general'); await until(() => snapshot().messages.length === 3, 'the thread');
  const page = await mount(workspace, conversationView(workspace)); context.after(() => page.unmount());
  const box = () => page.oneByLabel('Message');
  assert.equal(page.byClass('tw-mentions').length, 0);
  await page.type(box(), 'hey');
  await page.click(page.oneByLabel('Add to message'));
  await page.click(page.find(node => node.props.role === 'menuitem' && textOf(node).includes('Mention (@)'))[0]);
  assert.equal(page.editorText(), 'hey @');
  assert.equal(page.byClass('tw-mentions').length, 1);
  await page.type(box(), 'hey @Fix', 8);
  const options = page.find(node => node.props.role === 'option');
  assert.deepEqual(options.map(textOf), ['FBFixture BotStatus unverified'], 'a missing availability projection is not presented as online');
  assert.equal(box().props['aria-activedescendant'], options[0].props.id);
  assert.equal(await page.key(box(), 'Escape'), true, 'Escape closes the list'); assert.equal(page.byClass('tw-mentions').length, 0);
  await page.type(box(), 'hey @Fi', 7); assert.equal(page.byClass('tw-mentions').length, 1, 'typing again reopens it');
  assert.equal(await page.key(box(), 'Enter'), true); assert.equal(mutations(fake).length, 0, 'Enter picks the Bot instead of sending');
  assert.equal(page.editorText(), 'hey ', 'the @ query is replaced by a chip'); assert.deepEqual(page.byClass('tw-target').map(textOf), ['@Fixture Bot']);
  await page.type(box(), 'hey please look');
  await page.key(box(), 'Enter'); await until(() => commandsOf(fake, 'submit').length === 1, 'the send');
  const submitted = commandsOf(fake, 'submit')[0]!; assert.equal(submitted.action, 'submit'); if (submitted.action !== 'submit') return; assert.deepEqual(submitted.payload.targets, [bot.sharedBotId]); assert.equal(submitted.payload.text, 'hey please look');
  assert.equal(page.byClass('tw-target').length, 0, 'targets are per message');
  await page.type(box(), 'just @Fixture Bot typed'); await page.key(box(), 'Enter'); await until(() => mutations(fake).length === 1, 'a second send');
  assert.equal('targets' in mutations(fake)[0]!, false, 'typing a name never asks a Bot');
});

for (const first of ['acknowledgement', 'message stream'] as const) {
  scenario(`outgoing bubble and mention stay mounted when the ${first} arrives first`, async context => {
    const { fake, workspace, snapshot } = await open(context);
    workspace.selectConversation('chan-general');
    await until(() => snapshot().messages.length === 3);
    const original = fake.messages;
    let acknowledge: (() => void) | undefined;
    let sent: MessageMutation | undefined;
    fake.messages = async <T>(command: MessageCommand) => {
      if (command.action === 'mutate') {
        sent = command;
        await new Promise<void>(resolve => { acknowledge = resolve; });
      }
      return original<T>(command);
    };
    context.after(() => acknowledge?.());
    const page = await mount(workspace, conversationView(workspace));
    context.after(() => page.unmount());
    const text = '@Bob hello';
    const mentionEntities = [{ userId: 'bob', offset: 0, length: 4 }];
    await page.during(() => snapshot().messaging!.queue('create', text, 'outgoing-id', undefined, [], [], mentionEntities));
    await until(() => !!acknowledge);

    const row = () => {
      const rows = page.find(node => node.props['data-message-id'] === 'outgoing-id');
      assert.equal(rows.length, 1);
      return rows[0];
    };
    const current = row();
    const body = current.findByProps({ className: 'tw-msg-body' });
    const mention = body.findByProps({ className: 'tw-member-mention' });
    const delivery = current.findByProps({ className: 'tw-msg-delivery' });
    assert.equal(textOf(mention), '@Bob');
    assert.equal(delivery.props['data-state'], 'pending');
    assert.equal(current.props['data-message-seq'], undefined);

    const [watch] = fake.open('team-aaaa', 'chan-general');
    assert.ok(watch);
    const [pending] = snapshot().pending;
    const published = message(4, { id: 'outgoing-id', changeId: sent!.changeId, author: { kind: 'user', uid }, text, mentionEntities, createdAt: pending!.enqueuedAt });
    const emit = () => fake.emit(watch, { kind: 'messages', conversationId: 'chan-general', replace: false, messages: [published] });
    if (first === 'message stream') await page.during(emit);
    await page.during(() => { acknowledge!(); });
    await until(() => snapshot().messaging!.state.outbox.length === 0);
    assert.equal(row(), current);
    assert.equal(delivery.props['data-state'], 'sent');
    if (first === 'acknowledgement') await page.during(emit);

    assert.equal(row(), current);
    assert.equal(current.findByProps({ className: 'tw-msg-body' }), body);
    assert.equal(body.findByProps({ className: 'tw-member-mention' }), mention);
    assert.equal(current.findByProps({ className: 'tw-msg-delivery' }), delivery);
    assert.equal(current.props['data-message-seq'], 4);
    assert.equal(snapshot().pending.length, 0);
  });
}

for (const acknowledgeWhileAway of [false, true]) {
  scenario(`an accepted outgoing bubble survives A → B → A ${acknowledgeWhileAway ? 'with the reply in B' : 'with the reply in A'}`, async context => {
    const { fake, workspace, snapshot } = await open(context);
    workspace.selectConversation('chan-general');
    await until(() => snapshot().messages.length === 3);
    const original = fake.messages;
    let acknowledge: (() => void) | undefined;
    let send: MessageMutation | undefined;
    fake.messages = async <T>(command: MessageCommand) => {
      if (command.action === 'mutate') {
        send = command;
        await new Promise<void>(resolve => { acknowledge = resolve; });
      }
      return original<T>(command);
    };
    context.after(() => acknowledge?.());
    const page = await mount(workspace, conversationView(workspace));
    context.after(() => page.unmount());
    const text = 'Keep this message during navigation';
    await page.during(() => snapshot().messaging!.queue('create', text, 'switch-message'));
    await until(() => !!acknowledge);
    const rows = () => page.find(node => node.props['data-message-id'] === 'switch-message');
    assert.equal(rows().length, 1);
    const settleSend = async () => {
      await page.during(() => acknowledge!());
      await until(() => snapshot().messaging!.state.outbox.length === 0);
    };
    if (!acknowledgeWhileAway) await settleSend();
    await page.during(() => workspace.selectConversation('dm-bob'));
    assert.equal(rows().length, 0);
    if (acknowledgeWhileAway) await settleSend();
    await page.during(() => workspace.selectConversation('chan-general'));
    assert.equal(rows().length, 1);
    assert.equal(rows()[0].findByProps({ className: 'tw-msg-delivery' }).props['data-state'], 'sent');
    const [watch] = fake.open('team-aaaa', 'chan-general');
    await page.during(() => fake.emit(watch!, {
      kind: 'messages', conversationId: 'chan-general', messages: [
        message(4, { id: 'switch-message', changeId: send!.changeId, author: { kind: 'user', uid }, text }),
      ],
    }));
    assert.equal(rows().length, 1);
    assert.equal(rows()[0].props['data-message-seq'], 4);
    assert.equal(mutations(fake).length, 1);
  });
}

scenario('composer: a Bot whose Desktop is off still takes a message in a channel and the hint says it answers when it is back; a Bot DM says no at once', async context => {
  const { fake, workspace, snapshot, bot } = await open(context, fake => {
    fake.bots = [botCard({ availability: 'offline', ready: false })];
    fake.conversations.set('team-aaaa', [
      conversation('chan-general', { title: 'general', participants: ['user:alice', 'user:bob', 'shared_bot:assistant-fixture'], lastSeq: 3, lastReadSeq: 1 }),
      conversation('bot-dm', { kind: 'bot_dm', title: 'Fixture Bot', participants: ['user:alice', 'shared_bot:assistant-fixture'] }),
    ]);
  });
  workspace.selectConversation('chan-general'); await until(() => snapshot().messages.length === 3, 'the thread');
  const page = await mount(workspace, conversationView(workspace)); context.after(() => page.unmount());
  const box = () => page.oneByLabel('Message'), hint = () => page.byClass('tw-hint').map(textOf).join(' ');
  await page.type(box(), 'hey @Fix', 8); await page.key(box(), 'Enter'); assert.deepEqual(page.byClass('tw-target').map(textOf), ['@Fixture Bot']);
  await page.type(box(), 'hey please look');
  assert.equal(page.oneByClass('tw-send').props.disabled, false, 'a Desktop that is off does not stop a message to a Bot in a channel');
  assert.match(hint(), /Fixture Bot is offline and will reply when it’s back online/); assert.doesNotMatch(hint(), /cannot accept a new request/);
  await page.key(box(), 'Enter'); await until(() => commandsOf(fake, 'submit').length === 1, 'the send');
  const submitted = commandsOf(fake, 'submit')[0]!; if (submitted.action !== 'submit') return; assert.deepEqual(submitted.payload.targets, [bot.sharedBotId]);
  // An edit asks no Bot (rule 8): it drops the chosen Bots, so under the box there is the edit hint and no line about waiting for a Desktop.
  await page.click(page.oneByLabel('Edit'));
  assert.match(hint(), /Editing doesn’t notify Bots/); assert.doesNotMatch(hint(), /back online/);
  await page.key(box(), 'Escape'); assert.doesNotMatch(hint(), /notify Bots/);
  // A Bot DM has the one Bot, and the service still refuses it while its Desktop is off, so the composer does too.
  workspace.selectConversation('bot-dm'); await until(() => snapshot().selectedConversationId === 'bot-dm', 'the Bot DM');
  await page.type(box(), 'hello');
  assert.equal(page.oneByClass('tw-send').props.disabled, true); assert.match(hint(), /This Bot cannot accept a new request now/); assert.doesNotMatch(hint(), /will reply when it’s back online/);
  // A Bot that is paused or in maintenance is refused in a channel too: only a Desktop that is off is waited for.
  fake.bots = [botCard({ availability: 'maintenance', ready: false })]; await workspace.refreshBots(); await until(() => snapshot().bots[0]?.availability === 'maintenance', 'the card');
  workspace.selectConversation('chan-general'); await until(() => snapshot().selectedConversationId === 'chan-general', 'the channel');
  await page.type(box(), 'hey @Fix', 8); await page.key(box(), 'Enter'); await page.type(box(), 'again please');
  assert.equal(page.oneByClass('tw-send').props.disabled, true); assert.match(hint(), /This Bot cannot accept a new request now/);
});

scenario('composer: a full display name selects one member ID and survives draft and cursor changes', async context => {
  const { fake, workspace, snapshot, bot } = await open(context, fake => {
    const chat = fake.conversations.get('team-aaaa')![0]!;
    chat.participants.push('user:carol');
    fake.details.set('team-aaaa', { team: fake.teams[0]!, invites: [], members: members('alice', 'bob', 'carol', 'owner').map(member => ({
      ...member, displayName: member.uid === 'alice' ? 'Alice' : 'Mary Jane',
    })) });
  });
  workspace.selectConversation('chan-general'); await until(() => snapshot().messages.length === 3 && snapshot().directory.length === 4);
  const page = await mount(workspace, conversationView(workspace)); context.after(() => page.unmount());
  const box = () => page.oneByLabel('Message');
  await page.type(box(), '👋 @mary ja');
  assert.deepEqual(page.byClass('tw-mention').map(textOf), ['MJMary Janebob', 'MJMary Janecarol']);
  await page.key(box(), 'ArrowDown'); await page.key(box(), 'Enter');
  assert.equal(page.editorText(), '👋 @Mary Jane ');
  const selected = { userId: 'carol', offset: 3, length: 10 };
  assert.deepEqual(workspace.draftMentions('chan-general'), [selected]);

  workspace.selectConversation('dm-bob');
  await until(() => page.editorText() === '');
  workspace.selectConversation('chan-general');
  await until(() => page.editorText() === '👋 @Mary Jane ');
  await page.type(box(), 'Hi 👋 @Mary Jane please');
  const shifted = { ...selected, offset: 6 };
  assert.deepEqual(workspace.draftMentions('chan-general'), [], 'an ambiguous multi-range edit drops the association');
  await page.type(box(), 'Hi 👋 @mary ja');
  await page.key(box(), 'ArrowDown'); await page.key(box(), 'Enter');
  await page.type(box(), 'Hi 👋 @Mary Jane please @Fixture B');
  await page.key(box(), 'Enter'); await page.key(box(), 'Enter');
  await until(() => commandsOf(fake, 'submit').length === 1);
  const [sent] = commandsOf(fake, 'submit');
  if (sent?.action !== 'submit') throw new Error('Submit expected');
  assert.deepEqual(sent.payload.mentionEntities, [shifted]);
  assert.deepEqual(sent.payload.targets, [bot.sharedBotId]);

  await page.type(box(), '@Mary Jane');
  await page.key(box(), 'Escape'); await page.key(box(), 'Enter');
  await until(() => mutations(fake).length === 1);
  assert.equal(mutations(fake)[0]?.mentionEntities, undefined);
});

scenario('composer replaces the rest of a spaced name and preserves the mention after a repeated paste', async context => {
  const { fake, workspace, snapshot } = await open(context, fake => {
    fake.details.set('team-aaaa', { team: fake.teams[0]!, invites: [], members: members('alice', 'bob').map(member =>
      member.uid === 'bob' ? { ...member, displayName: 'Mary Jane' } : member) });
    fake.bots = [{ ...fake.bots[0]!, name: 'Build  Tools' }];
  });
  workspace.selectConversation('chan-general'); await until(() => snapshot().messages.length === 3 && snapshot().directory.length === 2);
  const page = await mount(workspace, conversationView(workspace)); context.after(() => page.unmount());
  const box = () => page.oneByLabel('Message');
  await page.type(box(), '👋 @Mary Jane, please review', 8);
  await page.key(box(), 'Enter');
  assert.equal(page.editorText(), '👋 @Mary Jane, please review');
  assert.deepEqual(workspace.draftMentions('chan-general'), [{ userId: 'bob', offset: 3, length: 10 }]);
  await page.type(box(), ''); await page.type(box(), '@Mary');
  await page.key(box(), 'Enter');
  await page.type(box(), '@Mary Jane @Mary Jane ');
  await page.key(box(), 'Escape');
  await page.key(box(), 'Enter');
  await until(() => mutations(fake).length === 1);
  assert.deepEqual(mutations(fake)[0]?.mentionEntities, [{ userId: 'bob', offset: 0, length: 10 }]);
  await page.type(box(), '@Build  Tools');
  assert.match(page.byClass('tw-mention').map(textOf).join(), /Build  Tools/);
});

scenario('composer replaces a partial surname and removes the recipient on identical literal replacement', async context => {
  const { fake, workspace, snapshot } = await open(context, fake => {
    fake.details.set('team-aaaa', { team: fake.teams[0]!, invites: [], members: members('alice', 'bob').map(member =>
      ({ ...member, displayName: member.uid === 'bob' ? 'Mary Jane' : 'Alice' })) });
  });
  workspace.selectConversation('chan-general');
  await until(() => snapshot().directory.length === 2 && snapshot().messages.length === 3);
  const input = editorNode();
  const page = await mount(workspace, conversationView(workspace), element => element.props.contentEditable ? input : hostNode());
  context.after(() => page.unmount());
  const box = () => page.oneByLabel('Message');
  await page.type(box(), '@Jane, thanks', 3);
  await page.click(page.oneByClass('tw-mention'));
  assert.equal(page.editorText(), '@Mary Jane, thanks');
  assert.equal(workspace.draftMentions('chan-general')[0]?.userId, 'bob');

  await page.during(() => {
    const value = input.textContent;
    input.selectText(value, 0, 10);
    input.dispatchEvent(new Event('beforeinput'));
    input.selectText(value, 10);
    box().props.onInput({ nativeEvent: { inputType: 'insertFromPaste' } });
  });
  assert.equal(page.editorText(), '@Mary Jane, thanks');
  assert.deepEqual(workspace.draftMentions('chan-general'), []);
  await page.key(box(), 'Enter');
  await until(() => mutations(fake).length === 1);
  assert.equal(mutations(fake)[0]?.mentionEntities, undefined);
});

scenario('composer windows a large roster and keeps the wrapped active row available', async context => {
  const { workspace, snapshot } = await open(context, fake => {
    const people = Array.from({ length: 50 }, (_, index) => 'member-' + index);
    const chat = fake.conversations.get('team-aaaa')![0]!;
    chat.participants.push(...people.map(id => 'user:' + id));
    fake.details.set('team-aaaa', { team: fake.teams[0]!, invites: [], members: members('alice', 'bob', ...people) });
  });
  workspace.selectConversation('chan-general'); await until(() => snapshot().messages.length === 3 && snapshot().directory.length === 52);
  const page = await mount(workspace, conversationView(workspace)); context.after(() => page.unmount());
  const box = () => page.oneByLabel('Message');
  await page.type(box(), '@member');
  assert.ok(page.byClass('tw-mention').length <= 10);
  await page.key(box(), 'ArrowUp');
  const active = page.byClass('tw-mention').find(node => node.props.id === box().props['aria-activedescendant']);
  assert.equal(active?.props['aria-posinset'], 50);
  assert.equal(active?.props['aria-setsize'], 50);
  await page.key(box(), 'Enter');
  assert.equal(workspace.draftMentions('chan-general')[0]?.userId, 'member-49');
});

scenario('composer preserves a new mention selected while an identical text draft is sending', async context => {
  const { fake, workspace, snapshot } = await open(context);
  workspace.selectConversation('chan-general'); await until(() => snapshot().messages.length === 3 && snapshot().directory.length > 0);
  const page = await mount(workspace, conversationView(workspace)); context.after(() => page.unmount());
  const box = () => page.oneByLabel('Message');
  const run = workspace.run;
  let finish!: () => void;
  const sending = new Promise<void>(resolve => { finish = resolve; });
  context.after(() => finish());
  workspace.run = async action => run(async () => { await action(); await sending; });
  await page.type(box(), '@Bob ', 4);
  await page.submit();
  await until(() => mutations(fake).length === 1);
  await page.key(box(), 'Enter');
  assert.equal(page.editorText(), '@Bob ');
  assert.equal(workspace.draftMentions('chan-general')[0]?.userId, 'bob');
  finish();
  await until(() => !snapshot().messageBusy);
  assert.equal(page.editorText(), '@Bob ');
  assert.equal(workspace.draftMentions('chan-general')[0]?.userId, 'bob');
});

for (const hostError of ['HOST_UNAVAILABLE', 'CHAT_SCHEDULE_HOST_UNSUPPORTED']) scenario(`a failed Bot request can be retried from its message after ${hostError}`, async context => {
  const { fake, workspace, snapshot, bot } = await open(context);
  workspace.selectConversation('chan-general'); await until(() => snapshot().messages.length === 3);
  const page = await mount(workspace, conversationView(workspace)); context.after(() => page.unmount());
  const original = fake.messages; let ready = false; const submits: MessageCommand[] = [];
  fake.messages = async <T>(command: MessageCommand) => {
    if (command.action === 'submit') { submits.push(structuredClone(command)); if (!ready) throw new Error(hostError); return {} as T; }
    return original<T>(command);
  };
  await snapshot().messaging!.queue('create', 'Please help', undefined, undefined, [bot.sharedBotId]);
  await until(() => snapshot().pending[0]?.error === hostError);
  await until(() => page.has('Retry'));
  if (hostError === 'CHAT_SCHEDULE_HOST_UNSUPPORTED') assert.ok(page.text().includes(testingLocales.en.teams_chat_schedule_reason_host_unsupported));
  ready = true; await page.click(page.button('Retry'));
  await until(() => submits.length === 2 && snapshot().pending[0]?.acknowledged === true);
  assert.deepEqual(submits[1], submits[0]);
  const retried = submits[1];
  assert.ok(retried?.action === 'submit');
  assert.equal(retried.payload.timeZone, new Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [watch] = fake.open('team-aaaa', 'chan-general');
  assert.ok(watch);
  await page.during(() => {
    fake.emit(watch, { kind: 'messages', conversationId: 'chan-general', replace: false,
      messages: [message(4, { id: retried.payload.messageId, changeId: retried.payload.changeId,
        author: { kind: 'user', uid }, text: 'Please help' })] });
  });
  assert.equal(snapshot().pending.length, 0);
});

scenario('replying, editing and recalling go through the same queue as sending', async context => {
  const { fake, workspace, snapshot } = await open(context);
  workspace.selectConversation('chan-general'); await until(() => snapshot().messages.length === 3, 'the thread');
  const page = await mount(workspace, conversationView(workspace)); context.after(() => page.unmount());
  const box = () => page.oneByLabel('Message');
  await page.type(box(), 'a draft');
  // Reply to message 3.
  const reply = page.find(node => node.props['aria-label'] === 'Reply'); assert.equal(reply.length, 3);
  await page.click(reply[2]);
  assert.match(page.byClass('tw-context').map(textOf).join(), /Replying to.*Bob.*Three/);
  await page.key(box(), 'Enter'); await until(() => mutations(fake).length === 1, 'the reply');
  assert.equal(mutations(fake)[0]!.replyTo, 'message-3'); assert.equal(mutations(fake)[0]!.text, 'a draft'); assert.equal(page.byClass('tw-context').length, 0, 'the reply bar goes with the send');
  // Edit message 2 (the only one that is the viewer\'s). The draft is set aside and comes back.
  await page.type(box(), 'second draft');
  await page.click(page.oneByLabel('Edit'));
  assert.equal(page.editorText(), 'Mine'); assert.match(page.byClass('tw-context').map(textOf).join(), /Editing message/);
  // An edit never asks a Bot (rule 8), so the box says so while a message is edited in a conversation that has Bots.
  assert.match(page.byClass('tw-hint').map(textOf).join(' '), /Editing doesn’t notify Bots\. To ask one, send a new message\./);
  assert.equal(page.byLabel('Mention (@)').length, 0);
  await page.type(box(), 'Mine @Bob'); assert.equal(page.byClass('tw-mentions').length, 1, 'an edit can still mention members by typing @');
  await page.type(box(), 'Mine, corrected');
  await page.key(box(), 'Enter'); await until(() => mutations(fake).length === 2, 'the edit');
  assert.deepEqual([mutations(fake)[1]!.operation, mutations(fake)[1]!.messageId, mutations(fake)[1]!.text], ['edit', 'message-2', 'Mine, corrected']);
  assert.equal(page.editorText(), 'second draft', 'the draft returns after the edit');
  assert.doesNotMatch(page.byClass('tw-hint').map(textOf).join(' '), /notify Bots/, 'the hint goes with the edit');
  // Escape abandons an edit.
  await page.click(page.oneByLabel('Edit')); assert.equal(page.editorText(), 'Mine');
  await page.key(box(), 'Escape'); assert.equal(page.editorText(), 'second draft'); assert.equal(page.byClass('tw-context').length, 0);
  // Up arrow in an empty box edits the newest own message.
  await page.type(box(), ''); await page.key(box(), 'ArrowUp'); assert.equal(page.editorText(), 'Mine');
  await page.key(box(), 'Escape');
  // Recall asks first.
  await page.click(page.oneByLabel('Recall'));
  const dialog = page.find(node => node.type === 'dialog')[0]; assert.equal(dialog.props.role, 'alertdialog');
  assert.match(textOf(dialog), /Recall this message for everyone\?/); assert.equal(mutations(fake).length, 2);
  await page.click(page.button('Cancel')); assert.equal(page.find(node => node.type === 'dialog').length, 0); assert.equal(mutations(fake).length, 2);
  await page.click(page.oneByLabel('Recall')); await page.click(page.button('Recall'));
  await until(() => mutations(fake).length === 3, 'the recall');
  assert.deepEqual([mutations(fake)[2]!.operation, mutations(fake)[2]!.messageId], ['recall', 'message-2']); assert.equal(page.find(node => node.type === 'dialog').length, 0);
});

scenario('marking read goes to the server and clears the unread divider and the button', async context => {
  const { fake, workspace, snapshot } = await open(context, fake => {
    Object.assign(fake.conversations.get('team-aaaa')![0]!, { unreadCount: 1, unreadSourceCursor: 3,
      unreadSourceRevision: 3, unreadStateRevision: 1 });
  });
  workspace.selectConversation('chan-general'); await until(() => snapshot().messages.length === 3, 'the thread');
  const page = await mount(workspace, conversationView(workspace)); context.after(() => page.unmount());
  assert.equal(page.find(node => node.props['data-unread-divider'] !== undefined).length, 1);
  await page.click(page.button('Mark as read'));
  await until(() => snapshot().conversation?.lastReadSeq === 3, 'the read mark');
  await page.during(() => fake.emit(fake.open('team-aaaa', 'chan-general')[0]!, {
    kind: 'read', conversationId: 'chan-general', lastReadSeq: 3, unreadCount: 0,
    unreadSourceCursor: 3, unreadSourceRevision: 3, unreadStateRevision: 2,
  }));
  assert.deepEqual(commandsOf(fake, 'read').map(command => (command as { lastReadSeq: number }).lastReadSeq), [3]);
  assert.equal(page.has('Mark as read'), false); assert.equal(page.find(node => node.props['data-unread-divider'] !== undefined).length, 0);
});

scenario('jumping from history loads the latest page and preserves skipped unread messages', async context => {
  const { fake, workspace, snapshot } = await open(context, fake => {
    Object.assign(fake.conversations.get('team-aaaa')![0]!, { lastSeq: 5, unreadCount: 3,
      unreadSourceCursor: 5, unreadSourceRevision: 5, unreadStateRevision: 1 });
  });
  workspace.selectConversation('chan-general');
  await until(() => snapshot().messages.length === 3, 'the historical page');
  const page = await mount(workspace, conversationView(workspace)); context.after(() => page.unmount());
  fake.threads.set('chan-general', [message(4), message(5)]);
  await page.click(page.oneByClass('tw-jump'));
  await until(() => snapshot().messages.at(-1)?.seq === 5, 'the latest page');
  assert.equal(page.find(node => classes(node).includes('tw-jump')).length, 0);
  assert.deepEqual(commandsOf(fake, 'read'), []);
  assert.equal(snapshot().conversation?.lastReadSeq, 1);
  assert.ok(page.has('Mark as read'));
});

scenario('the DM checks peer receipts only when it can display the outgoing delivery status', async context => {
  const requests: Array<(value: { readThrough: number }) => void> = [];
  const { fake, workspace, snapshot } = await open(context, fake => {
    const peerChat = fake.conversations.get('team-aaaa')!.find(row => row.id === 'dm-bob')!;
    peerChat.kind = 'dm';
    fake.threads.set('dm-bob', [message(1)]);
    fake.api.peerReceipt = () => new Promise(resolve => requests.push(resolve));
  });
  const events = new EventTarget();
  let visibility: DocumentVisibilityState = 'hidden';
  Object.defineProperty(document, 'visibilityState', { get: () => visibility });
  document.addEventListener = events.addEventListener.bind(events);
  document.removeEventListener = events.removeEventListener.bind(events);
  const setVisibility = (state: DocumentVisibilityState) => { visibility = state; events.dispatchEvent(new Event('visibilitychange')); };
  workspace.selectConversation('dm-bob');
  await until(() => snapshot().messages.length === 1, 'the incoming message');
  const page = await mount(workspace, conversationView(workspace)); context.after(() => page.unmount());
  await page.during(() => setVisibility('visible'));
  assert.equal(requests.length, 0);
  const [watch] = fake.open('team-aaaa', 'dm-bob');
  const outgoing = message(2, { author: { kind: 'user', uid } });
  await page.during(() => fake.emit(watch!, { kind: 'messages', conversationId: 'dm-bob', replace: false, messages: [outgoing] }));
  assert.equal(requests.length, 1);
  await page.during(() => setVisibility('hidden'));
  await page.during(() => requests[0]!({ readThrough: 2 }));
  assert.equal(page.find(node => node.props['data-state'] === 'read').length, 0);
  await page.during(() => setVisibility('visible'));
  assert.equal(requests.length, 2);
  await page.during(() => requests[1]!({ readThrough: 2 }));
  assert.equal(page.find(node => node.props['data-state'] === 'read').length, 1);
  await page.during(() => fake.emit(watch!, { kind: 'messages', conversationId: 'dm-bob', replace: false, messages: [message(3)] }));
  assert.equal(page.find(node => node.props['data-state'] === 'read').length, 0);
  assert.equal(requests.length, 2);
});

// ── Sidebar ──

scenario('sidebar: a cached conversation opens before the team list responds', async context => {
  withDom(context);
  const fake = new FakeTeams();
  fake.list = () => new Promise(() => {});
  fake.conversations.set('team-aaaa', [conversation('chan-general', { title: 'general', lastSeq: 1 })]);
  fake.threads.set('chan-general', [message(1, { text: 'Cached body' })]);
  const deliver = fake.deliver.bind(fake);
  fake.deliver = watch => deliver(watch, true);
  const workspace = new TeamsWorkspace(fake.api, uid, {
    storage: memoryStorage, environment: new EventTarget(),
    listCache: {
      read: () => ({ teams: [{ id: 'team-aaaa', name: 'Acme', generation: 1 }], selectedTeamId: 'team-aaaa' }),
      save() {}, clear() {}, select() {},
    },
  });
  context.after(() => workspace.close());
  const view = conversationView(workspace);
  const page = await mount(workspace, snapshot => createElement(Fragment, null,
    createElement(TeamSidebar, { workspace, snapshot, locale: 'en' }), view(snapshot)));
  context.after(() => page.unmount());
  const row = () => page.find(node => node.props['data-row'] === 'chan-general')[0];
  await page.click(row());
  assert.equal(row().props['aria-current'], 'page');
  assert.match(page.text(), /Cached body/);
  assert.equal(workspace.getSnapshot().loading, true);
  assert.equal(workspace.getSnapshot().team, undefined);
});

scenario('sidebar: choosing a row opens it, the team menu switches teams, the row menu marks read', async context => {
  const { fake, workspace, snapshot } = await open(context, fake => {
    Object.assign(fake.conversations.get('team-aaaa')![0]!, { unreadCount: 1, unreadSourceCursor: 3,
      unreadSourceRevision: 3, unreadStateRevision: 1 });
  });
  const chosen: string[] = [];
  const page = await mount(workspace, snapshot => createElement(TeamSidebar, { workspace, snapshot, locale: 'en', now: new Date(2026, 10, 2, 12).getTime(), onConversationSelected: (id: string) => chosen.push(id) } as never)); context.after(() => page.unmount());
  const row = (id: string) => page.find(node => node.props['data-row'] === id)[0];
  await page.click(row('dm-bob'));
  assert.equal(snapshot().selectedConversationId, 'dm-bob'); assert.deepEqual(chosen, ['dm-bob']);
  assert.equal(row('dm-bob').props['aria-current'], 'page'); assert.equal(row('dm-bob').props.tabIndex, 0);
  // The row menu.
  assert.equal(await page.key(row('chan-general'), 'F10', { shiftKey: true }), true);
  const menu = page.find(node => node.props.role === 'menu'); assert.equal(menu.length, 1);
  await page.click(page.find(node => node.props.role === 'menuitem' && textOf(node) === 'Mark as read')[0]);
  await until(() => commandsOf(fake, 'read').length === 1, 'the read command');
  assert.equal((commandsOf(fake, 'read')[0] as { conversationId: string }).conversationId, 'chan-general', 'the menu\'s own row, not the open one');
  assert.equal(page.find(node => node.props.role === 'menu').length, 0, 'choosing closes the menu');
  // The team menu.
  const switcher = page.oneByClass('tw-switcher');
  await page.click(switcher); assert.equal(switcher.props['aria-expanded'], true);
  const teamItems = page.find(node => node.props.role === 'menuitemradio'); assert.deepEqual(teamItems.map(node => node.props['aria-checked']), [true, false]);
  await page.click(teamItems[1]);
  await until(() => snapshot().selectedTeamId === 'team-bbbb', 'team B');
  assert.equal(page.find(node => node.props.role === 'menu').length, 0);
  await until(() => snapshot().conversations.some(value => value.id === 'chan-b'), 'its conversations');
  assert.ok(page.find(node => node.props['data-row'] === 'chan-b').length === 1);
});

scenario('channel profile reuses indexed member and Bot identities when entering management', async context => {
  const { workspace } = await open(context);
  const ids = Array.from({ length: 199 }, (_, index) => `member-${index}`);
  let memberReads = 0, botReads = 0;
  const directory = members('alice', ...ids).map(member => ({
    ...member, get uid() { memberReads++; return member.uid; },
  }));
  directory.push({ ...directory[1]!, displayName: 'Duplicate member' });
  const card = botCard({ name: 'Channel assistant' });
  const bots = [card, { ...card, name: 'Duplicate Bot' }].map(bot => ({
    ...bot, get sharedBotId() { botReads++; return bot.sharedBotId; },
  }));
  const channel = conversation('chan-general', {
    participants: ['user:alice', ...ids.map(id => `user:${id}`), `shared_bot:${card.sharedBotId}`],
  });
  const page = await mount(workspace, current => createElement(ChannelPanelContent, {
    workspace, snapshot: { ...current, directory, bots }, conversation: channel, locale: 'en',
  })); context.after(() => page.unmount());
  assert.match(page.text(), /Member-198/); assert.match(page.text(), /Channel assistant/);
  assert.doesNotMatch(page.text(), /Duplicate member|Duplicate Bot/);
  assert.ok(memberReads < 4 * directory.length, 'each roster lookup uses its index');
  const before = [memberReads, botReads];
  await page.click(page.button('Manage channel'));
  assert.deepEqual([memberReads, botReads], before);
});

scenario('sidebar: closed switcher shows other unread without reading inactive team rows', async context => {
  const { workspace, snapshot } = await open(context);
  let otherTeamReads = 0;
  const teams = snapshot().teams.map(team => team.id === 'team-bbbb' ? {
    ...team, get name() { otherTeamReads++; return team.name; },
  } : team);
  const unreadByTeam = { 'team-aaaa': 5, 'team-bbbb': 12 };
  const page = await mount(workspace, current => createElement(TeamSidebar, {
    workspace, snapshot: { ...current, teams, unreadByTeam, totalUnread: 17 }, locale: 'en',
  })); context.after(() => page.unmount());
  const switcher = page.oneByClass('tw-switcher');
  assert.equal(page.byLabel('12 unread').length, 1);
  assert.equal(otherTeamReads, 0);
  await page.click(switcher);
  assert.ok(page.find(node => node.props.role === 'menuitemradio').some(node => textOf(node).includes('Beta')));
  assert.equal(page.byLabel('12 unread').length, 2);
  const readsWhileOpen = otherTeamReads;
  assert.ok(readsWhileOpen > 0);
  await page.click(switcher);
  assert.equal(otherTeamReads, readsWhileOpen);
});

scenario('sidebar: search and result rows share the indexed labels across a menu rerender', async context => {
  const { workspace, snapshot } = await open(context);
  let titleReads = 0;
  const conversations = snapshot().conversations.map(row => row.id === 'chan-general' ? {
    ...row, get title() { titleReads++; return row.title; },
  } : row);
  const page = await mount(workspace, current => createElement(TeamSidebar, {
    workspace, snapshot: { ...current, conversations }, locale: 'en', query: 'general',
  })); context.after(() => page.unmount());
  assert.equal(page.find(node => node.props['data-row'] === 'chan-general').length, 1);
  const initialReads = titleReads;
  assert.equal(initialReads, 1);
  const switcher = page.oneByClass('tw-switcher');
  await page.click(switcher);
  assert.equal(switcher.props['aria-expanded'], true);
  await page.click(switcher);
  assert.equal(switcher.props['aria-expanded'], false);
  assert.equal(titleReads, initialReads);
});

scenario('sidebar: the existing team menu opens settings and supplies the switcher for focus restoration', async context => {
  const { workspace } = await open(context);
  const opened: Array<HTMLButtonElement | undefined> = [];
  const page = await mount(workspace, snapshot => createElement(TeamSidebar, { workspace, snapshot, locale: 'en', onOpenSettings: opener => { opened.push(opener); } })); context.after(() => page.unmount());
  assert.equal(page.byLabel('Team members & settings').length, 0, 'the sidebar has no extra settings button');
  await page.click(page.oneByClass('tw-switcher'));
  const entry = page.find(node => node.props.role === 'menuitem' && textOf(node) === 'Team members & settings');
  assert.equal(entry.length, 1, 'the team menu retains the settings entry');
  await page.click(entry[0]);
  assert.equal(opened.length, 1);
  assert.equal(typeof opened[0]?.focus, 'function');
  assert.equal(page.find(node => node.props.role === 'menu').length, 0, 'choosing closes the menu');
});

scenario('sidebar: arrow keys move between rows; the + buttons open dialogs that create things', async context => {
  const { fake, workspace } = await open(context);
  const page = await mount(workspace, snapshot => createElement(TeamSidebar, { workspace, snapshot, locale: 'en' } as never)); context.after(() => page.unmount());
  // Keyboard movement uses the DOM; give the container the rows to move between.
  const focused: string[] = [];
  const rows = ['chan-general', 'dm-bob'].map(id => ({ id, focus: () => focused.push(id), matches: () => true, props: {} }));
  const container = { querySelectorAll: () => rows };
  const sections = page.oneByClass('tw-sections');
  let prevented = false;
  await page.during(() => sections.props.onKeyDown({ key: 'ArrowDown', target: rows[0], currentTarget: container, preventDefault() { prevented = true; } }));
  assert.deepEqual(focused, ['dm-bob']); assert.equal(prevented, true);
  // A channel.
  await page.click(page.oneByLabel('New channel'));
  const dialog = () => page.find(node => node.type === 'dialog')[0];
  assert.match(textOf(dialog()), /New channel/); assert.equal(page.button('Create channel').props.disabled, true, 'a channel needs a name and someone in it');
  const name = page.find(node => node.type === 'input' && node.props.maxLength === 120)[0];
  await page.type(name, 'planning');
  assert.equal(page.button('Create channel').props.disabled, true, 'a name alone is not enough');
  await page.check(page.find(node => node.type === 'input' && node.props.type === 'checkbox')[0]);
  assert.equal(page.button('Create channel').props.disabled, false);
  await page.submit();
  await until(() => commandsOf(fake, 'create').length === 1, 'the create command');
  const created = commandsOf(fake, 'create')[0] as { kind: string; title: string; participantUids: string[] };
  assert.deepEqual([created.kind, created.title, created.participantUids], ['channel', 'planning', ['alice', 'bob']]);
  await until(() => page.find(node => node.type === 'dialog').length === 0, 'the dialog to close');
  // Teams can create a group; a one-to-one human conversation is opened from Friends.
  await page.click(page.oneByLabel('New group'));
  assert.equal(page.find(node => node.type === 'input' && node.props.type === 'radio').length, 0);
  await page.check(page.find(node => node.type === 'input' && node.props.type === 'checkbox')[0]);
  await page.submit();
  await until(() => commandsOf(fake, 'create').length === 2, 'the new group');
  assert.equal((commandsOf(fake, 'create')[1] as { kind: string }).kind, 'group');
});

scenario('retrying Team creation after a lost response reuses the ID until the confirmed name changes', async context => {
  const { fake, workspace } = await open(context);
  const attempts: Array<{ teamId: string; name: string }> = [];
  fake.execute = async command => {
    assert.equal(command.action, 'create');
    if (command.action !== 'create') throw new Error('Expected team creation');
    attempts.push(command);
    throw new Error('Lost response');
  };
  const page = await mount(workspace, snapshot => createElement(CreateTeamDialog, { workspace, snapshot, locale: 'en', onClose() {} }));
  context.after(() => page.unmount());
  const field = () => page.find(node => node.type === 'input')[0];
  for (const name of ['New team', ' New team ', 'Another team']) {
    await page.type(field(), name);
    await page.submit();
  }
  assert.deepEqual(attempts.map(command => command.name), ['New team', 'New team', 'Another team']);
  assert.equal(attempts[0]!.teamId, attempts[1]!.teamId);
  assert.notEqual(attempts[1]!.teamId, attempts[2]!.teamId);
});

scenario('sidebar: an invitation link opens the join dialog without joining; a bad code cannot be confirmed', async context => {
  const { fake, workspace, snapshot } = await open(context);
  let handled = 0;
  const code = 'B'.repeat(32);
  const page = await mount(workspace, snapshot => createElement(TeamSidebar, { workspace, snapshot, locale: 'en', initialInvite: code, onInviteHandled: () => { handled++; } } as never)); context.after(() => page.unmount());
  assert.equal(handled, 1); assert.equal(fake.teamCommands.length, 0, 'opening a link never joins');
  const dialog = page.find(node => node.type === 'dialog')[0]; assert.match(textOf(dialog), /Join a team/);
  const field = page.find(node => node.type === 'input')[0]; assert.equal(field.props.value, code);
  await page.type(field, 'not an invite'); assert.equal(page.button('Confirm and join').props.disabled, true);
  await page.type(field, `https://lingxios.net/open/team/join?code=${code}`); assert.equal(page.button('Confirm and join').props.disabled, false);
  fake.execute = async command => { fake.teamCommands.push(command); fake.invalidate(); return { teamId: 'team-aaaa', generation: 1, alreadyMember: true }; };
  fake.list = () => new Promise(() => {});
  await page.submit();
  await until(() => fake.teamCommands.length === 1, 'the join');
  assert.equal(fake.teamCommands[0]!.action, 'join'); assert.equal((fake.teamCommands[0] as { code: string }).code, code);
  await until(() => page.find(node => node.type === 'dialog').length === 0, 'the dialog to close');
  assert.equal(snapshot().detail?.members.find(member => member.uid === uid)?.generation, 1);
  assert.equal(snapshot().detail?.team.id, 'team-aaaa');
  assert.equal(snapshot().loading, true);
  const sections = page.oneByClass('tw-sections');
  assert.equal(sections.props['aria-busy'], true);
  assert.equal(sections.props['aria-label'], 'Loading teams…');
  assert.equal(page.find(node => node.props['data-row']).length, 0, 'previous rows stay hidden until membership is refreshed');
  assert.equal(page.find(node => node.props['aria-label'] === 'New channel').length, 0);
});

scenario('a replacement Team invitation opens its own form while an earlier confirmation is pending', async context => {
  const { fake, workspace } = await open(context);
  const first = 'B'.repeat(32), second = 'C'.repeat(32);
  let replace: (next: string) => void = () => {};
  let finish: () => void = () => {};
  fake.execute = command => {
    fake.teamCommands.push(command);
    return new Promise(resolve => { finish = () => resolve({ teamId: 'team-aaaa', generation: 1 }); });
  };
  function Host({ snapshot }: { snapshot: TeamsSnapshot }) {
    const [code, setCode] = useState(first);
    replace = setCode;
    return createElement(TeamSidebar, { workspace, snapshot, locale: 'en', initialInvite: code });
  }
  const page = await mount(workspace, snapshot => createElement(Host, { snapshot }));
  context.after(() => page.unmount());
  await page.submit();
  await until(() => fake.teamCommands.length === 1, 'confirmation');
  await page.during(() => replace(second));
  const field = () => page.find(node => node.type === 'dialog')[0].findByType('input');
  assert.equal(field().props.value, second);
  await page.during(finish);
  assert.equal(field().props.value, second);
  assert.equal(fake.teamCommands.length, 1);
});

scenario('a delayed directory join does not navigate after the user changes selection', async context => {
  const { fake, workspace } = await open(context);
  const original = fake.messages;
  let finish: () => void = () => {};
  let started = false;
  const channel = { id: 'room-open', title: 'Open room', visibility: 'directory', admission: 'direct', channelGeneration: 2 };
  fake.messages = async <T>(command: MessageCommand) => {
    if (command.action !== 'channelSettings') return original<T>(command);
    if (command.request.op === 'directory') return { channels: [channel] } as T;
    if (command.request.op === 'myApplications') return { applications: [] } as T;
    if (command.request.op !== 'join') return original<T>(command);
    assert.equal(command.request.channelGeneration, 2);
    started = true;
    return new Promise<T>(resolve => { finish = () => resolve({ status: 'joined', channelGeneration: 3 } as T); });
  };
  const opened: string[] = [];
  const page = await mount(workspace, snapshot => createElement(ChannelDirectory, {
    workspace, snapshot, locale: 'en', onOpen: id => opened.push(id),
  }));
  context.after(() => page.unmount());
  await until(() => page.text().includes(channel.title), 'directory');
  await page.click(page.oneByLabel('Join channel · Open room'));
  await until(() => started, 'join request');
  await page.during(() => { workspace.selectConversation('chan-general'); workspace.selectConversation(''); });
  await page.during(finish);
  assert.deepEqual(opened, []);
});

scenario('the channel directory renders independently of paged application history and permits direct entry', async context => {
  let finish: () => void = () => {};
  const cursors: (string | undefined)[] = [];
  const { workspace } = await open(context, fake => {
    const original = fake.messages;
    fake.messages = async <T>(command: MessageCommand) => {
      if (command.action !== 'channelSettings') return original<T>(command);
      if (command.request.op === 'directory') return { channels: [
        { id: 'open-room', title: 'Open room', visibility: 'directory', admission: 'direct', channelGeneration: 2 },
        { id: 'remote-change', title: 'Remote change', visibility: 'directory', admission: 'approval', applicationRevision: 1, channelGeneration: 1 },
      ] } as T;
      if (command.request.op === 'myApplications') {
        cursors.push(command.request.cursor);
        if (command.request.cursor) return { applications: [{ id: 'history', conversationId: 'older', title: 'Older request', status: 'rejected' }] } as T;
        return new Promise<T>(resolve => { finish = () => resolve({ applications: [
          { id: 'request', conversationId: 'open-room', title: 'Open room', status: 'pending' },
          { id: 'remote-application', conversationId: 'remote-change', title: 'Remote change', status: 'invalid',
            directoryAdmission: 'direct', channelApplicationRevision: 2 },
        ], nextCursor: 'older-cursor' } as T); });
      }
      return original<T>(command);
    };
  });
  const page = await mount(workspace, snapshot => createElement(ChannelDirectory, { workspace, snapshot, locale: 'en', onOpen() {} }));
  context.after(() => page.unmount());
  const join = () => page.oneByLabel('Join channel · Open room');
  assert.equal(join().props.disabled, false, 'the directory is ready before application history');
  await page.during(finish);
  assert.equal(join().props.disabled, false, 'old pending approval does not block a direct channel');
  assert.equal(page.oneByLabel('Join channel · Remote change').props.disabled, false, 'the newer application view refreshes the cached admission action');
  await page.click(page.button('Load more'));
  assert.match(page.text(), /Older request/);
  assert.deepEqual(cursors, [undefined, 'older-cursor']);
});

scenario('Channel approval pages follow scope revisions and expiry and send the approver membership generation', async context => {
  const cursors: (string | undefined)[] = [];
  const decisions: unknown[] = [];
  let arrived = false, expiresAt = Infinity;
  const { fake, workspace, snapshot } = await open(context, setup => {
    const channel = setup.conversations.get('team-aaaa')![0]!;
    channel.channelMemberGenerations = { 'user:alice': 4, 'user:bob': 1 };
    const original = setup.messages;
    setup.messages = async <T>(command: MessageCommand) => {
      if (command.action !== 'channelSettings') return original<T>(command);
      if (command.request.op === 'get') return verifiedChannel(channel) as T;
      if (command.request.op === 'applications') {
        cursors.push(command.request.cursor);
        if (!command.request.cursor) return { applications: [], nextCursor: 'next-cursor' } as T;
        if (!arrived || Date.now() >= expiresAt) return { applications: [] } as T;
        return { applications: [{ id: 'app-bob', uid: 'bob', displayName: 'Bob', inviteName: 'Review link' }],
          ...(Number.isFinite(expiresAt) ? { nextRefreshAt: expiresAt } : {}) } as T;
      }
      if (command.request.op === 'decide') { decisions.push(command.request); return { ok: true } as T; }
      return original<T>(command);
    };
  });
  workspace.selectConversation('chan-general');
  await until(() => !!snapshot().conversation && !snapshot().offline, 'current channel');
  const page = await mount(workspace, snapshot => createElement(ChannelPanelContent, { workspace, snapshot, conversation: snapshot.conversation!, locale: 'en' }));
  context.after(() => page.unmount());
  await page.click(page.button('Manage channel'));
  await page.click(page.button('Visibility and join requests'));
  await page.click(page.button('Load more'));
  assert.deepEqual(cursors, [undefined, 'next-cursor'], 'an empty first page can still continue');
  const revise = async (revision: number) => page.during(() => {
    fake.conversations.get('team-aaaa')![0]!.applicationRevision = revision;
    for (const watch of fake.open('team-aaaa')) fake.deliver(watch);
  });
  arrived = true;
  await revise(1);
  await page.click(page.oneByLabel('Approve · Bob'));
  assert.deepEqual(decisions, [{ op: 'decide', conversationId: 'chan-general', uid: 'bob', applicationId: 'app-bob', approve: true, actorChannelGeneration: 4 }]);
  expiresAt = Date.now() + 180;
  await revise(2);
  assert.match(page.text(), /Review link/);
  await until(() => !page.text().includes('Review link'), 'the expiry timer to refresh the current page');
  assert.ok(cursors.slice(1).every(cursor => cursor === 'next-cursor'), 'automatic refresh stays on the current page');
});

scenario('Team channel administration pages the directory and confirms archiving an orphan', async context => {
  const { fake, workspace } = await open(context);
  const original = fake.messages;
  const first = { id: 'room-first', title: 'Another channel' };
  const second = { id: 'room-orphan', title: 'Orphaned channel' };
  const cursors: (string | undefined)[] = [], archived: string[] = [];
  fake.messages = async <T>(command: MessageCommand) => {
    if (command.action !== 'channelSettings') return original<T>(command);
    if (command.request.op === 'list') {
      cursors.push(command.request.afterChannelId);
      return (command.request.afterChannelId ? { channels: [second] } : { channels: [first], nextChannelId: first.id }) as T;
    }
    if (command.request.op === 'get') return { ...verifiedChannel(conversation(second.id)), members: [], canArchive: true } as T;
    if (command.request.op === 'archive') {
      archived.push(command.request.conversationId);
      return { ok: true } as T;
    }
    return original<T>(command);
  };
  const page = await mount(workspace, snapshot => createElement(TeamChannelAdmins, { workspace, snapshot, locale: 'en' }));
  context.after(() => page.unmount());
  await until(() => page.text().includes(first.title), 'first page');
  await page.click(page.button('Load more'));
  assert.deepEqual(cursors, [undefined, first.id]);
  await page.type(page.find(node => node.type === 'select')[0], second.id);
  await until(() => page.text().includes('Archive channel'), 'archive control');
  await page.click(page.button('Archive channel'));
  assert.equal(archived.length, 0);
  const dialog = page.find(node => node.type === 'dialog')[0];
  await page.click(dialog.findAll((node: any) => node.type === 'button' && textOf(node) === 'Archive channel')[0]);
  assert.deepEqual(archived, [second.id]);
});

// ── Conversation details and team settings ──

scenario('conversation details resize from the handle and Escape closes the drawer', async context => {
  const { workspace, snapshot } = await open(context);
  workspace.selectConversation('chan-general');
  await until(() => snapshot().conversation?.id === 'chan-general', 'the channel');
  const events: string[] = [];
  const widths: number[] = [];
  const page = await mount(workspace, snapshot => createElement(TeamDetailsDrawer, { snapshot, locale: 'en', onClose: () => events.push('close'), onWidthChange: width => widths.push(width) })); context.after(() => page.unmount());
  const aside = () => page.find(node => node.type === 'aside')[0];
  const handle = page.find(node => node.props.role === 'separator')[0];
  assert.equal(aside().props.style.width, 360);
  await page.key(handle, 'ArrowLeft'); assert.deepEqual(widths, [376]); assert.equal(aside().props.style.width, 376);
  await page.key(handle, 'End'); await page.key(handle, 'ArrowLeft'); assert.deepEqual(widths, [376, 480], 'the limit is not passed, and a change to nothing is not reported');
  await page.key(handle, 'Home'); assert.equal(aside().props.style.width, 280);
  const pointer = (clientX: number) => ({ clientX, pointerId: 1, currentTarget: { setPointerCapture() {}, releasePointerCapture() {} } });
  await page.during(() => { handle.props.onPointerDown(pointer(800)); handle.props.onPointerMove(pointer(700)); handle.props.onPointerUp(pointer(700)); handle.props.onPointerMove(pointer(0)); });
  assert.equal(aside().props.style.width, 380, 'dragging left by 100 widens by 100; after release the pointer does nothing');
  await page.key(aside(), 'Escape'); assert.deepEqual(events.slice(-1), ['close']);
});

scenario('team settings requires confirmation before deleting the team', async context => {
  const { fake, workspace, snapshot } = await open(context);
  await until(() => !!snapshot().detail, 'detail');
  const events: string[] = [];
  const page = await mount(workspace, snapshot => createElement(TeamSettingsPage, { workspace, snapshot, locale: 'en', onClose: () => events.push('close'), onOpenChat() {} }));
  context.after(() => page.unmount());
  const settings = page.oneByClass('tw-team-settings-page');
  await page.key(settings, 'Escape'); assert.deepEqual(events.splice(0), ['close']);
  await page.click(page.button('Delete team'));
  const dialog = page.find(node => node.type === 'dialog')[0]; assert.equal(dialog.props.role, 'alertdialog'); assert.match(textOf(dialog), /Delete “Acme”\?/); assert.match(textOf(dialog), /Everyone loses access to its conversations and shared Bots\. This can’t be undone\./);
  assert.ok(dialog.props['aria-describedby'], 'the consequence is what the dialog is described by');
  await page.key(settings, 'Escape'); assert.deepEqual(events, [], 'Escape belongs to the confirmation');
  assert.equal(fake.teamCommands.length, 0, 'nothing happens until it is confirmed');
  await page.click(page.button('Cancel')); assert.equal(page.find(node => node.type === 'dialog').length, 0);
  await page.click(page.button('Delete team'));
  await page.click(page.find(node => node.type === 'dialog')[0].findAll((node: any) => node.type === 'button' && textOf(node) === 'Delete')[0]);
  await until(() => fake.teamCommands.length === 1, 'the delete');
  assert.deepEqual(fake.teamCommands[0], { action: 'delete', teamId: 'team-aaaa' });
});

scenario('team profile rebase preserves a concurrent rename after the local name is reverted', async context => {
  const { fake, workspace, snapshot } = await open(context);
  const team = snapshot().team!;
  const detail = (name: string, version: number) => ({
    team: { ...team, name }, members: members('alice', 'bob'), invites: [], profile: { version, description: '', avatar: null },
  });
  fake.details.set(team.id, detail(team.name, 0));
  await workspace.refresh();
  const page = await mount(workspace, current => createElement(TeamSettingsPage, {
    workspace, snapshot: current, locale: 'en', onClose() {}, onOpenChat() {},
  }));
  context.after(() => page.unmount());
  const input = () => page.find(node => node.type === 'input' && node.props.maxLength === 80)[0];
  const description = () => page.find(node => node.type === 'textarea')[0];
  await page.type(input(), 'My temporary name');
  await page.type(input(), team.name);
  assert.equal(page.button('Save').props.disabled, true);
  await page.type(description(), 'My description');

  fake.details.set(team.id, detail('Another admin’s name', 1));
  await page.during(workspace.refresh);
  await page.click(page.button('Load latest version'));
  assert.equal(input().props.value, 'Another admin’s name');
  assert.equal(description().props.value, 'My description');
  await page.submit();
  assert.deepEqual(fake.teamCommands, [{
    action: 'updateProfile', teamId: team.id, generation: team.generation, version: 1, changes: { description: 'My description' },
  }]);
});

scenario('team settings confirms ownership handover against the initiating owner revision', async context => {
  const { fake, workspace, snapshot } = await open(context, source => {
    const detail = source.detail;
    source.detail = async id => {
      const result = await detail(id);
      return { ...result, members: result.members.map(member => ({ ...member, dutyRevision: member.uid === uid ? 7 : 3 })) };
    };
  });
  await until(() => !!snapshot().detail, 'detail');
  const page = await mount(workspace, snapshot => createElement(TeamSettingsPage, { workspace, snapshot, locale: 'en', initialSection: 'members', onClose() {}, onOpenChat() {} })); context.after(() => page.unmount());
  const offers = page.find(node => node.type === 'button' && textOf(node) === 'Make owner');
  assert.equal(offers.length, snapshot().detail!.members.length - 1, 'every other member can be given the team, and the owner cannot give it to themselves');
  await page.click(offers[0]);
  const dialog = page.find(node => node.type === 'dialog')[0]; assert.equal(dialog.props.role, 'alertdialog');
  assert.match(textOf(dialog), /Make (Bob|Owner) the owner of Acme\?/); assert.match(textOf(dialog), /You stay in the team as an admin/); assert.match(textOf(dialog), /Each Bot stays with the member who maintains it/);
  assert.equal(fake.teamCommands.length, 0, 'nothing happens until it is confirmed');
  await page.click(dialog.findAll((node: any) => node.type === 'button' && textOf(node) === 'Make owner')[0]);
  await until(() => fake.teamCommands.length === 1, 'the handover');
  const target = snapshot().detail!.members.find(member => member.uid === (fake.teamCommands[0] as { uid: string }).uid)!;
  const command = fake.teamCommands[0]!;
  assert.ok(command.action === 'handOver' && command.requestId.length >= 8);
  assert.deepEqual(command, { action: 'handOver', teamId: 'team-aaaa', uid: target.uid, generation: target.generation,
    expectedDutyRevision: 7, requestId: command.requestId });
});

scenario('team settings assigns explicit duties, removes members and creates named invitation links', async context => {
  const { fake, workspace, snapshot } = await open(context);
  await until(() => !!snapshot().detail, 'detail');
  fake.execute = async command => {
    fake.teamCommands.push(command);
    if (command.action === 'removalBlockers') return { blockingBots: [] };
    return command.action === 'invite' ? { code: 'C'.repeat(32) } : {};
  };
  const page = await mount(workspace, snapshot => createElement(TeamSettingsPage, { workspace, snapshot, locale: 'en', initialSection: 'members', onClose() {}, onOpenChat() {} })); context.after(() => page.unmount());
  await page.click(page.find(node => node.type === 'button' && textOf(node) === 'Edit duties')[0]);
  const inDialog = (name: string) => page.find(node => node.type === 'dialog')[0].findAll((node: any) => node.type === 'button' && textOf(node) === name)[0];
  assert.equal(page.find(node => node.type === 'input' && node.props.type === 'checkbox').length, 4);
  await page.check(page.find(node => node.type === 'input' && node.props.name === 'editProfile')[0]);
  await page.submit(page.find(node => node.type === 'dialog')[0].findByType('form'));
  await until(() => fake.teamCommands.length === 1, 'the duty command');
  const grant = fake.teamCommands[0]!;
  assert.equal(grant.action, 'role');
  assert.deepEqual(grant.action === 'role' && grant.duties, ['editProfile']);
  assert.equal(grant.action === 'role' && grant.expectedDutyRevision, 0);
  await page.click(page.find(node => node.type === 'button' && textOf(node) === 'Remove' && classes(node).includes('tw-danger-btn'))[0]);
  await until(() => !!inDialog('Remove'), 'the check for Bots');
  assert.match(textOf(page.find(node => node.type === 'dialog')[0]), /Remove (Bob|Owner) from the team\?/); assert.match(textOf(page.find(node => node.type === 'dialog')[0]), /They lose access to its conversations and shared Bots\. They can rejoin with a new invite\./);
  assert.match(inDialog('Remove').props.className, /tw-danger-btn/, 'removing is destructive');
  await page.click(inDialog('Remove'));
  await until(() => fake.teamCommands.length === 3, 'the remove command'); assert.equal(fake.teamCommands[2]!.action, 'remove');
  await page.click(page.button('Invites'));
  const uses = page.find(node => node.type === 'input' && node.props.type === 'number')[0];
  await page.type(page.find(node => node.type === 'input' && node.props.name === 'name')[0], 'Weekly review');
  await page.type(uses, '5');
  await page.submit(page.find(node => node.type === 'form' && classes(node).includes('tw-settings-fields'))[0]);
  await until(() => fake.teamCommands.length === 4, 'the invite command');
  const invite = fake.teamCommands[3] as { role: string; maxUses: number; ttlSeconds: number };
  assert.deepEqual([invite.role, invite.maxUses, invite.ttlSeconds], ['member', 5, 86400]);
  await until(() => !!snapshot().inviteLink, 'the link');
  assert.equal(snapshot().inviteLink, `https://lingxios.net/open/team/join?code=${'C'.repeat(32)}`);
});

scenario('a refreshed Team grant invalidates the open duty draft', async context => {
  const { fake, workspace, snapshot } = await open(context);
  await until(() => !!snapshot().detail, 'detail');
  const page = await mount(workspace, snapshot => createElement(TeamSettingsPage, {
    workspace, snapshot, locale: 'en', initialSection: 'members', onClose() {}, onOpenChat() {},
  }));
  context.after(() => page.unmount());
  await page.click(page.find(node => node.type === 'button' && textOf(node) === 'Edit duties')[0]);
  await page.check(page.find(node => node.type === 'input' && node.props.name === 'editProfile')[0]);
  const detail = snapshot().detail!;
  fake.details.set(detail.team.id, { ...detail, members: detail.members.map(member => ({ ...member, dutyRevision: 1 })) });
  await page.during(() => workspace.refresh());
  const dialog = page.find(node => node.type === 'dialog')[0];
  assert.match(textOf(dialog), /These duties have changed/);
  assert.equal(dialog.findAll((node: any) => node.type === 'button' && textOf(node) === 'Save')[0].props.disabled, true);
  await page.submit(dialog.findByType('form'));
  assert.equal(fake.teamCommands.length, 0);
});

scenario('a delayed expiry timer cannot copy a link after its deadline', async context => {
  const { workspace } = await open(context);
  const clock = Date.now, now = clock(), oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let copied = 0;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { async writeText() { copied++; } } } });
  const link = { id: 'invite-1', name: 'Review link', code: 'C'.repeat(32), expiresAt: new Date(now + 60_000).toISOString(), uses: 0, maxUses: 5, revoked: false };
  const page = await mount(workspace, () => createElement(InvitationList, {
    locale: 'en', links: [link], busy: false, url: invite => invite.code, onRevoke() {},
  }));
  context.after(async () => {
    await page.unmount();
    Date.now = clock;
    if (oldNavigator) Object.defineProperty(globalThis, 'navigator', oldNavigator); else Reflect.deleteProperty(globalThis, 'navigator');
  });
  const copy = page.oneByLabel('Copy · Review link');
  Date.now = () => now + 60_000;
  await page.click(copy);
  assert.equal(copied, 0);
  assert.match(page.text(), /Expired/);
});

scenario('Teams and Friends never render a prior workspace for a new account or API', async context => {
  withDom(context);
  const first = { teams: new FakeTeams('alice').api, friends: new FakeFriends().api, uid: 'alice' };
  const second = { teams: new FakeTeams('bob').api, friends: new FakeFriends().api, uid: 'bob' };
  const replaced = { teams: new FakeTeams('bob').api, friends: new FakeFriends().api, uid: 'bob' };
  const { create, act } = reactTestRenderer();
  let tree: ReturnType<typeof create>;
  const ownership: boolean[][] = [];
  function Host(props: typeof first) {
    const teams = useTeamsWorkspace(props.teams, props.uid);
    const friends = useFriendsWorkspace(props.friends, props.teams, props.uid);
    ownership.push([
      !teams.workspace || teams.workspace.api === props.teams && teams.snapshot?.uid === props.uid,
      !friends.workspace || friends.workspace.api === props.friends && friends.workspace.teams === props.teams && friends.snapshot?.uid === props.uid,
    ]);
    return null;
  }
  context.after(async () => { await act(async () => tree?.unmount()); });
  await act(async () => { tree = create(createElement(Host, first)); await settle(); });
  await act(async () => { tree.update(createElement(Host, second)); await settle(); });
  await act(async () => { tree.update(createElement(Host, replaced)); await settle(); });
  assert.equal(ownership.every(row => row.every(Boolean)), true);
});

scenario('team settings confirms revoking an invite and allows dismissal while the revoke is in flight', async context => {
  const invite = { id: 'invite-1', name: 'Fixture invitation', code: 'C'.repeat(32), role: 'member' as const, expiresAt: new Date(Date.now() + 60_000).toISOString(), uses: 0, maxUses: 5, revoked: false };
  const { fake, workspace, snapshot } = await open(context, setup => { const base = setup.detail; setup.detail = async id => { const value = await base(id); return id === 'team-aaaa' ? { ...value, invites: [invite] } : value; }; });
  await until(() => snapshot().detail?.invites.length === 1, 'the invite');
  const page = await mount(workspace, snapshot => createElement(TeamSettingsPage, { workspace, snapshot, locale: 'en', onClose() {}, onOpenChat() {} })); context.after(() => page.unmount());
  const dialog = () => page.find(node => node.type === 'dialog')[0], inDialog = (name: string) => dialog().findAll((node: any) => node.type === 'button' && textOf(node) === name)[0];
  await page.click(page.button('Invites'));
  await page.click(page.find(node => node.type === 'button' && textOf(node) === 'Revoke')[0]);
  assert.equal(dialog().props.role, 'alertdialog'); assert.match(textOf(dialog()), /Revoke this invite\?/); assert.match(textOf(dialog()), /The link stops working right away\. People who already joined stay in the team\./);
  assert.equal(fake.teamCommands.length, 0, 'asking is not doing');
  assert.equal(inDialog('Cancel').props['data-autofocus'], true, 'the safe choice has the focus');
  // The change takes its time: the confirm waits, Cancel does not.
  const release: (() => void)[] = [];
  fake.execute = command => new Promise(resolve => { fake.teamCommands.push(command); release.push(() => resolve({})); });
  await page.click(inDialog('Revoke'));
  await until(() => fake.teamCommands.length === 1, 'the revoke'); assert.equal(fake.teamCommands[0]!.action, 'revokeInvite');
  assert.equal(inDialog('Revoke').props.disabled, true, 'it is not sent twice'); assert.notEqual(inDialog('Cancel').props.disabled, true, 'but the person is not held in the dialog');
  await page.click(inDialog('Cancel')); assert.equal(page.find(node => node.type === 'dialog').length, 0);
  await page.during(() => { release.forEach(done => done()); });
});

scenario('team invitation creation reuses a failed attempt until its payload changes or succeeds', async context => {
  const { fake, workspace, snapshot } = await open(context);
  await until(() => !!snapshot().detail, 'team details');
  let creations = 0;
  fake.execute = async command => {
    fake.teamCommands.push(command);
    if (command.action === 'invite' && ++creations <= 2) throw new Error('SERVICE_UNAVAILABLE');
    return {};
  };
  const mountInvites = () => mount(workspace, snapshot => createElement(TeamSettingsPage, {
    workspace, snapshot, locale: 'en', initialSection: 'invites', onClose() {}, onOpenChat() {},
  }));
  let page = await mountInvites();
  context.after(() => page.unmount());
  const enterName = (name: string) => page.type(page.find(node => node.type === 'input' && node.props.name === 'name')[0], name);
  const submit = () => page.submit(page.find(node => node.type === 'form' && classes(node).includes('tw-settings-fields'))[0]);
  await enterName('Weekly review');
  await submit();
  await page.unmount();
  page = await mountInvites();
  await enterName('Weekly review');
  await submit();
  await enterName('Monthly review');
  await submit();
  await enterName('Monthly review');
  await submit();
  const ids = fake.teamCommands.flatMap(command => command.action === 'invite' ? [command.requestId] : []);
  assert.equal(ids.length, 4);
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[1], ids[2]);
  assert.notEqual(ids[2], ids[3]);
});

scenario('team invitation pagination retries the same cursor and updates a revoked older entry', async context => {
  const invite = { id: 'new-link', name: 'New invitation', code: 'B'.repeat(32), role: 'member' as const,
    expiresAt: new Date(2090, 1, 1).toISOString(), uses: 0, maxUses: 5, revoked: false };
  const old = { ...invite, id: 'old-link', name: 'Older invitation', code: 'C'.repeat(32) };
  const { fake, workspace, snapshot } = await open(context, setup => {
    const detail = setup.detail;
    setup.detail = async id => ({ ...await detail(id), invites: [invite], nextInviteId: invite.id });
  });
  await until(() => snapshot().detail?.nextInviteId === invite.id, 'the first invitation page');
  let rejected = false;
  fake.execute = async command => {
    fake.teamCommands.push(command);
    if (command.action === 'listInvites') {
      if (!rejected) { rejected = true; throw new Error('SERVICE_UNAVAILABLE'); }
      return { invites: [old] };
    }
    return { ok: true };
  };
  const page = await mount(workspace, snapshot => createElement(TeamSettingsPage, {
    workspace, snapshot, locale: 'en', initialSection: 'invites', onClose() {}, onOpenChat() {},
  }));
  context.after(() => page.unmount());
  await page.click(page.button('Load more'));
  assert.match(page.text(), /New invitation/);
  assert.doesNotMatch(page.text(), /Older invitation/);
  await page.click(page.button('Retry'));
  assert.match(page.text(), /New invitation.*Older invitation/);
  assert.deepEqual(fake.teamCommands.flatMap(command => command.action === 'listInvites' ? [command.afterInviteId] : []), [invite.id, invite.id]);
  const olderRow = () => page.find(node => node.type === 'li' && textOf(node).includes('Older invitation'))[0];
  await page.click(olderRow().findAll((node: any) => node.type === 'button' && textOf(node) === 'Revoke')[0]);
  await page.click(page.find(node => node.type === 'dialog')[0].findAll((node: any) => node.type === 'button' && textOf(node) === 'Revoke')[0]);
  assert.match(textOf(olderRow()), /Revoked/);
  assert.equal(fake.teamCommands.at(-1)?.action, 'revokeInvite');
});

scenario('the conversation view toggles the details drawer through its header button', async context => {
  const { workspace, snapshot } = await open(context, fake => {
    fake.api.datasets = async () => { throw new Error('unexpected dataset request'); };
  });
  workspace.selectConversation('chan-general'); await until(() => snapshot().messages.length === 3, 'the thread');
  let toggled = 0;
  const page = await mount(workspace, conversationView(workspace, { detailsOpen: true, onToggleDetails: () => { toggled++; } })); context.after(() => page.unmount());
  const button = page.find(node => node.type === 'button' && node.props['aria-expanded'] === true && node.props['aria-label'] === 'Channel details and settings' && node.props.className === 'tw-icon-btn')[0];
  assert.ok(button);
  assert.doesNotMatch(page.text(), /Add data/);
  await page.click(button); assert.equal(toggled, 1);
});

scenario('channel settings change Bot behavior for the active channel and stay separate from team management', async context => {
  const { fake, workspace, snapshot } = await open(context, fake => {
    fake.bots = [botCard({ autoReply: { daily: 7 }, scope: { localApps: [{ id: 'calendar', name: 'Calendar' }], datasets: [] } })];
    fake.api.datasets = async () => { throw new Error('unexpected dataset request'); };
  });
  workspace.selectConversation('chan-general');
  await until(() => snapshot().conversation?.id === 'chan-general' && !snapshot().offline, 'the channel');
  const page = await mount(workspace, snapshot => createElement(TeamDetailsDrawer, { snapshot, locale: 'en', onClose() {} }));
  assert.match(page.text(), /general.*Channel · 2 members/);
  assert.doesNotMatch(page.text(), /Acme|Invites|Delete team|Visualization size limit/);
  assert.match(page.text(), /Bob.*Fixture Bot.*Alice/);
  assert.doesNotMatch(page.text(), /Owner/, 'the remaining teammate is outside this channel');
  await page.unmount();
  const settings = await mount(workspace, snapshot => createElement(ChannelPanelContent, { workspace, snapshot, conversation: snapshot.conversation!, locale: 'en' }));
  context.after(() => settings.unmount());
  await settings.click(settings.button('Manage channel'));
  await settings.click(settings.button('Bots'));
  await settings.click(settings.button('What Bots can use in this chat'));
  assert.match(settings.text(), /Calendar/);
  await settings.click(settings.button('Close'));
  await settings.click(settings.button('Bots that answer on their own'));
  const enabled = settings.find(node => node.type === 'input' && node.props.type === 'checkbox' && textOf(node.parent) === 'Fixture Bot')[0];
  await settings.check(enabled);
  await settings.click(settings.button('Save'));
  assert.deepEqual(fake.commands.find(command => command.action === 'setConversationAutoReply')?.payload, {
    conversationId: 'chan-general', channelGeneration: 1, expectedRevision: 0, targets: ['assistant-fixture'],
  });
  assert.equal(settings.find(node => node.type === 'dialog').length, 0);
});

scenario('channel panel preserves the chat draft and saves independent post and reply settings', async context => {
  const { workspace, snapshot } = await open(context, fake => {
    fake.api.datasets = async <T>() => ({ audience: { alice: 1, bob: 1 }, audienceDigest: 'fixture-audience' }) as T;
    const old = fake.messages;
    fake.messages = async <T>(command: MessageCommand) => {
      if (command.action === 'channelSettings' && command.request.op === 'get') {
        const { conversationId } = command.request;
        return verifiedChannel(fake.conversations.get('team-aaaa')!.find(row => row.id === conversationId)!) as T;
      }
      if (command.action === 'channelSettings' && command.request.op === 'posting') {
        fake.commands.push(command);
        const { conversationId, posting } = command.request;
        const rows = fake.conversations.get('team-aaaa')!;
        fake.conversations.set('team-aaaa', rows.map(row => row.id === conversationId
          ? { ...row, posting: { ...(row.posting ?? DEFAULT_POSTING), ...posting } } : row));
        for (const watch of fake.open('team-aaaa')) fake.deliver(watch);
        return { ok: true } as T;
      }
      return old<T>(command);
    };
  });
  workspace.selectConversation('chan-general');
  await until(() => snapshot().messages.length === 3 && !snapshot().offline, 'the channel');
  function Host({ snapshot }: { snapshot: TeamsSnapshot }) {
    const panel = useTeamsPanel(snapshot);
    return createElement(TeamSettingsSurface, { controller: panel,
      panel: panel.open ? createElement(TeamDetailsDrawer, { workspace, snapshot, controller: panel, locale: 'en', onClose: panel.close }) : undefined,
      children: conversationView(workspace, {
        covered: panel.covered, detailsOpen: panel.open,
        onToggleDetails: () => panel.toggle({ scope: 'conversation', teamId: snapshot.team!.id, conversationId: 'chan-general' }),
      })(snapshot),
    });
  }
  const page = await mount(workspace, snapshot => createElement(Host, { snapshot }));
  context.after(() => page.unmount());
  const input = () => page.messageEditor();
  await page.type(input(), 'Keep this draft');
  await page.click(page.find(node => node.type === 'button' && node.props['aria-label'] === 'Channel details and settings' && node.props.className === 'tw-icon-btn')[0]);
  assert.equal(page.oneByClass('tw-settings-underlay').props.inert, '');
  assert.equal(page.find(node => node.type === 'button' && textOf(node) === 'Posting').length, 0, 'details open on the profile');
  await page.click(page.button('Manage channel'));
  await page.click(page.button('Posting'));
  const settings = () => page.byClass('tw-panel-settings').find(node => node.props['aria-label'] === 'Channel settings')!;
  const fields = () => settings().findAll((node: any) => node.type === 'select');
  await page.type(fields()[0], 'posts');
  await page.type(fields()[1], 'selected');
  await page.check(page.find(node => node.type === 'input' && textOf(node.parent).includes('Fixture Bot'))[0]);
  await page.type(fields()[2], 'none');
  await page.submit(settings().findByType('form'));
  assert.deepEqual(snapshot().conversation?.posting, {
    mode: 'posts', senders: 'selected', selected: ['shared_bot:assistant-fixture'], replies: 'none',
  });
  await page.click(page.oneByLabel('Back to conversation'));
  assert.match(page.text(), /You do not have permission to post here/);
  assert.equal(page.button('Add visualization').props['aria-haspopup'], 'dialog');
  assert.equal(workspace.draft('chan-general'), 'Keep this draft');
});

scenario('channel access keeps edited admission across a failed refresh and saves it independently of visibility', async context => {
  let readsFail = false;
  const { fake, workspace, snapshot } = await open(context, setup => {
    setup.conversations.get('team-aaaa')![0]!.visibility = 'directory';
    const original = setup.messages;
    setup.messages = async <T>(command: MessageCommand) => {
      if (command.action !== 'channelSettings') return original<T>(command);
      if (command.request.op === 'get') {
        if (readsFail) throw new Error('SERVICE_UNAVAILABLE');
        return verifiedChannel(setup.conversations.get('team-aaaa')![0]!) as T;
      }
      if (command.request.op === 'applications') return { applications: [] } as T;
      return original<T>(command);
    };
  });
  workspace.selectConversation('chan-general');
  await until(() => !!snapshot().conversation && !snapshot().offline, 'the channel');
  const focus: string[] = [];
  const page = await mount(workspace, snapshot => createElement(ChannelPanelContent, { workspace, snapshot, conversation: snapshot.conversation!, locale: 'en' }),
    element => ({ ...hostNode(), focus() { if (typeof element.props.children === 'string') focus.push(element.props.children); } }));
  context.after(() => page.unmount());
  await page.click(page.button('Manage channel'));
  assert.equal(focus.at(-1), 'Members');
  await page.click(page.button('Visibility and join requests'));
  const admission = () => page.find(node => node.type === 'input' && node.props.name === 'admission' && node.props.value === 'approval')[0];
  await page.check(admission());
  assert.equal(page.button('Save').props.disabled, false);

  await page.during(() => {
    readsFail = true;
    fake.conversations.get('team-aaaa')![0]!.visibility = 'invite';
    for (const watch of fake.open('team-aaaa')) fake.deliver(watch);
  });
  await until(() => snapshot().conversation?.visibility === 'invite' && page.has('Retry'), 'the failed refresh');
  assert.equal(admission().props.checked, true);
  assert.equal(page.button('Save').props.disabled, true);
  await page.submit(page.find(node => node.type === 'form')[0]);
  assert.equal(fake.commands.filter(command => command.action === 'channelSettings' && command.request.op === 'access').length, 0);

  readsFail = false;
  await page.click(page.button('Retry'));
  assert.equal(admission().props.checked, true);
  assert.equal(page.button('Save').props.disabled, false);
  await page.submit(page.find(node => node.type === 'form')[0]);
  const saved = fake.commands.find(command => command.action === 'channelSettings' && command.request.op === 'access');
  assert.deepEqual(saved && 'request' in saved ? saved.request : null, { op: 'access', conversationId: 'chan-general', actorChannelGeneration: 1, admission: 'approval' });
  await page.click(page.button('Back to profile'));
  assert.equal(focus.at(-1), 'Manage channel');
});

scenario('desktop settings open directly on General and expose each allowed section', async context => {
  const { workspace, snapshot } = await open(context, fake => {
    const original = fake.messages;
    fake.messages = async <T>(command: MessageCommand) => command.action === 'channelSettings' && command.request.op === 'get'
      ? verifiedChannel(fake.conversations.get('team-aaaa')![0]!) as T : original<T>(command);
  });
  function DesktopSettings({ current }: { current: TeamsSnapshot }) {
    const controller = useTeamsPanel(current, { presentation: 'dialog' });
    return createElement(Fragment, null,
      createElement('button', { onClick: () => controller.show({ scope: 'team', teamId: 'team-aaaa' }) }, 'Open Team profile'),
      createElement('button', { onClick: () => controller.show({
        scope: 'conversation', teamId: 'team-aaaa', conversationId: 'chan-general',
      }) }, 'Open Channel profile'),
      controller.open ? createElement(TeamSettingsDialog, {
        controller, workspace, snapshot: current, locale: 'en', onNavigate: controller.finishNavigation,
      }) : null);
  }
  const page = await mount(workspace, current => createElement(DesktopSettings, { current }));
  context.after(() => page.unmount());
  await page.click(page.button('Open Team profile'));
  const sections = () => page.find(node => node.type === 'button' && node.props['aria-current'] === 'page').map(textOf);
  assert.deepEqual(sections(), ['General']);
  for (const title of ['Members & roles', 'Team channel directory', 'Invites', 'Assign channel duties', 'Bots']) assert.ok(page.has(title), title);
  assert.equal(page.has('Manage team'), false);
  await page.click(page.button('Members & roles'));
  assert.deepEqual(sections(), ['Members & roles']);
  await page.click(page.oneByLabel('Close'));

  workspace.selectConversation('chan-general');
  await until(() => snapshot().conversation?.id === 'chan-general', 'the selected channel');
  await page.click(page.button('Open Channel profile'));
  assert.deepEqual(sections(), ['General']);
  for (const title of ['Members', 'Edit duties', 'Visibility and join requests', 'Invite links', 'Posting', 'Bots']) assert.ok(page.has(title), title);
  assert.equal(page.has('Manage channel'), false);
  assert.ok(page.has('Leave channel'));
  await page.click(page.button('Members'));
  assert.deepEqual(sections(), ['Members']);
  assert.match(page.text(), /Bob/);
});

scenario('ordinary channel members see read-only details, members and participating Bots without management actions', async context => {
  const { fake, workspace, snapshot } = await open(context, setup => {
    setup.teams[0]!.role = 'member';
    setup.conversations.get('team-aaaa')![0]!.description = 'Planning notes';
    setup.bots = [botCard({ hostOnline: true })];
  });
  workspace.selectConversation('chan-general');
  await until(() => snapshot().conversation?.id === 'chan-general', 'the channel');
  const page = await mount(workspace, current => createElement(ChannelPanelContent, {
    workspace, snapshot: current, conversation: current.conversation!, locale: 'en', inDialog: true,
  }));
  context.after(() => page.unmount());
  assert.match(page.text(), /Planning notes/);
  assert.equal(page.find(node => node.type === 'input' && node.props.readOnly).length, 1);
  assert.ok(page.has('Leave channel'));
  assert.doesNotMatch(page.text(), /Edit duties|Visibility and join requests|Invite links|Posting|Save/);
  await page.click(page.button('Members'));
  assert.match(page.text(), /Bob/);
  assert.equal(page.has('Remove'), false);
  await page.click(page.button('Bots'));
  assert.match(page.text(), /Fixture Bot/);
  assert.deepEqual(page.byClass('tw-member-status').map(node => textOf(node)), ['Online']);
  fake.bots = [botCard({ hostOnline: false })];
  await reactTestRenderer().act(async () => workspace.refreshBots());
  assert.deepEqual(page.byClass('tw-member-status').map(node => textOf(node)), ['Offline']);
  assert.equal(page.has('Remove Bot'), false);
  assert.ok(!fake.commands.some(command => command.action === 'channelSettings' && command.request.op === 'get'));
});

scenario('a fresh channel admission closes the former management draft', async context => {
  const { fake, workspace, snapshot } = await open(context, setup => {
    const original = setup.messages;
    setup.messages = async <T>(command: MessageCommand) => command.action === 'channelSettings' && command.request.op === 'get'
      ? verifiedChannel(setup.conversations.get('team-aaaa')![0]!) as T : original<T>(command);
  });
  workspace.selectConversation('chan-general');
  await until(() => !!snapshot().conversation && !snapshot().offline, 'the channel');
  const page = await mount(workspace, view => createElement(ChannelPanelContent, { workspace, snapshot: view, conversation: view.conversation!, locale: 'en' }));
  try {
    await page.click(page.button('Manage channel'));
    await page.click(page.button('Visibility and join requests'));
    await page.check(page.find(node => node.type === 'input' && node.props.name === 'admission' && node.props.value === 'approval')[0]);
    assert.equal(page.button('Save').props.disabled, false);
    await page.during(() => {
      fake.conversations.get('team-aaaa')![0]!.channelMemberGenerations = { 'user:alice': 3, 'user:bob': 1 };
      for (const watch of fake.open('team-aaaa')) fake.deliver(watch);
    });
    await until(() => page.has('Manage channel'), 'profile for the new admission');
    await page.click(page.button('Manage channel'));
    await page.click(page.button('Visibility and join requests'));
    assert.equal(page.button('Save').props.disabled, true);
    assert.equal(fake.commands.some(command => command.action === 'channelSettings' && command.request.op === 'access'), false);
  } finally { await page.unmount(); }
});

scenario('a channel captures its first confirmed read revision and preserves later manual flags', async context => {
  const visibility = loadTeamsModule<typeof import('../../../packages/inbox/visibility')>('../inbox/visibility');
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver');
  Object.defineProperty(globalThis, 'IntersectionObserver', { configurable: true, value: class {} });
  context.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'IntersectionObserver', descriptor);
    else Reflect.deleteProperty(globalThis, 'IntersectionObserver');
  });
  const started: number[] = [];
  context.mock.method(visibility, 'durableReadFrontier', (_uid: string, _key: string, _generation: number, through: number, revision: number) => {
    started.push(revision);
    return new visibility.VisibleReadFrontier(through, revision, () => {});
  });
  context.mock.method(visibility, 'observeTranscript', (_node: unknown, frontier: { close(): void }) => () => frontier.close());
  const { fake, workspace } = await open(context);
  workspace.selectConversation('chan-general');
  const page = await mount(workspace, conversationView(workspace));
  context.after(() => page.unmount());
  const watch = fake.open('team-aaaa', 'chan-general')[0]!;
  const mark = (revision: number, cached = false) => page.during(() => fake.emit(watch, {
    kind: 'read', conversationId: 'chan-general', lastReadSeq: 1, unreadCount: 2, manualUnread: true,
    manualUnreadRevision: revision, unreadStateRevision: revision, unreadSourceRevision: 3, personalConfirmed: !cached, fromCache: cached,
  }));
  await mark(0, true);
  assert.deepEqual(started, []);
  await mark(10001);
  await mark(10002);
  assert.deepEqual(started, [10001]);
  const rows = fake.conversations.get('team-aaaa')!;
  await page.during(() => fake.emit(watch, { kind: 'directory', conversations: [
    { ...rows[0]!, channelMemberGenerations: { 'user:alice': 2, 'user:bob': 1 } }, rows[1]!,
  ] }));
  assert.deepEqual(started, [10001]);
  await mark(20003);
  assert.deepEqual(started, [10001, 20003]);
});

scenario('Team rows: long press, movement cancellation, context menu and keyboard preserve selection', async context => {
  const { workspace, snapshot } = await open(context);
  const opened: string[] = [];
  const page = await mount(workspace, current => createElement(TeamSidebar, {
    workspace, snapshot: { ...current, conversations: [...current.conversations,
      conversation('bot-chat', { kind: 'bot_dm', participants: ['user:alice', 'shared_bot:assistant-fixture'] })] },
    locale: 'en', settingsInDialog: true, onOpenDetails: (id: string) => opened.push(id),
  }));
  context.after(() => page.unmount());
  const row = (id: string) => page.find(n => n.props['data-row'] === id)[0];
  assert.equal(page.byClass('tw-row-more').length, 0);
  const down = { isPrimary: true, button: 0, pointerId: 1, clientX: 1, clientY: 2 };
  const before = snapshot().selectedConversationId;
  const group = row('dm-bob');
  group.props.onPointerDown(down);
  group.props.onPointerMove({ ...down, clientY: 24 });
  await page.during(() => new Promise(resolve => setTimeout(resolve, 560)));
  assert.equal(page.byClass('tw-menu').length, 0);
  group.props.onPointerDown(down);
  await page.during(() => new Promise(resolve => setTimeout(resolve, 560)));
  group.props.onPointerUp(down);
  await page.during(() => group.props.onClick({ detail: 1, preventDefault() {} }));
  assert.equal(snapshot().selectedConversationId, before);
  const choose = async (label: string) => page.click(page.find(node => node.props.role === 'menuitem' && textOf(node) === label)[0]);
  await choose('Conversation settings');
  await page.during(() => row('chan-general').props.onContextMenu({ preventDefault() {} }));
  await choose('Channel settings');
  assert.ok(await page.key(row('bot-chat'), 'ContextMenu'));
  await choose('Conversation settings');
  assert.deepEqual(opened, ['dm-bob', 'chan-general', 'bot-chat']);
  await page.click(group);
  assert.equal(snapshot().selectedConversationId, 'dm-bob');
});

scenario('Directory distinguishes invite-only membership, denied reads and transport errors without joining', async context => {
  let failure = '';
  const { workspace } = await open(context, fake => {
    const original = fake.messages;
    fake.messages = async <T>(command: MessageCommand) => {
      if (command.action !== 'channelSettings') return original<T>(command);
      if (command.request.op === 'myApplications') return { applications: [] } as T;
      assert.equal(command.request.op, 'directory');
      if (failure) throw new Error(failure);
      return { channels: [] } as T;
    };
  });
  const page = await mount(workspace, snapshot => createElement(ChannelDirectory, { workspace, snapshot, locale: 'en', onOpen() {} }));
  context.after(() => page.unmount());
  assert.match(page.text(), /Invite-only channels/);
  assert.match(page.text(), /No channels are listed/);
  failure = 'PERMISSION_DENIED';
  await page.click(page.button('Refresh'));
  assert.match(page.text(), /permission to view/);
  assert.doesNotMatch(page.text(), /No channels are listed/);
  failure = 'SERVICE_UNAVAILABLE';
  await page.click(page.button('Refresh'));
  assert.equal(page.find(n => n.props.role === 'alert').length, 1);
  assert.doesNotMatch(page.text(), /permission to view|No channels are listed/);
});

scenario('Team data settings use owner scope, reject personal fallbacks, and never grant access by opening', async context => {
  const calls: any[] = [];
  const { workspace } = await open(context, fake => {
    fake.api.datasets = async <T>(request: any) => {
      calls.push(request.command);
      if (request.command.action === 'listProviders') return { providers: [] } as T;
      if (request.command.action === 'create') return {} as T;
      return { resources: [{ reference: { kind: 'dataset', dataset: 'fixture-team' } },
        { reference: { kind: 'dataset', dataset: 'via-chat' }, via: 'grant' }], cursor: null } as T;
    };
  });
  const page = await mount(workspace, snapshot => createElement(TeamSettingsPage, {
    workspace, snapshot, locale: 'en', initialSection: 'data', onClose() {}, onOpenChat() {},
  }));
  context.after(() => page.unmount());
  assert.deepEqual(calls.map(c => c.scope), [{ kind: 'mine', team: 'team-aaaa' }]);
  assert.match(page.text(), /fixture-team/);
  assert.doesNotMatch(page.text(), /via-chat/);
  await page.click(page.button('New dataset'));
  await page.type(page.find(n => n.type === 'input' && n.props.autoFocus)[0], 'Sample');
  await page.type(page.oneByLabel('Field name 1'), 'Title');
  await page.submit(page.oneByClass('tw-dsw-create'));
  assert.equal(calls.find(c => c.action === 'create')?.team, 'team-aaaa');
  await page.click(page.button('Data providers'));
  assert.equal(calls.at(-1).action, 'listProviders');
  assert.match(page.text(), /your account/);
  const count = calls.length;
  const member = await mount(workspace, snapshot => createElement(TeamSettingsPage, {
    workspace, snapshot: { ...snapshot, team: { ...snapshot.team!, role: 'admin' } }, locale: 'en', initialSection: 'data', onClose() {}, onOpenChat() {},
  }));
  context.after(() => member.unmount());
  assert.doesNotMatch(member.text(), /Data providers|Data settings/);
  assert.equal(calls.length, count);
});

scenario('Message avatar opens only the matching Team member and never submits a message', async context => {
  const { workspace, snapshot, fake } = await open(context);
  workspace.selectConversation('chan-general');
  await until(() => snapshot().messages.length > 0);
  const opened: string[] = [];
  const page = await mount(workspace, conversationView(workspace, { onOpenMember: (member: { uid: string }) => opened.push(member.uid) }));
  context.after(() => page.unmount());
  assert.deepEqual(opened, []);
  await page.click(page.byClass('tw-author-profile')[0]);
  assert.deepEqual(opened, ['bob']);
  assert.ok(await page.key(page.byClass('tw-reply-action')[0], 'F10', { shiftKey: true }));
  await page.click(page.find(node => node.props.role === 'menuitem' && textOf(node) === 'Reply')[0]);
  assert.match(page.oneByClass('tw-context').children.map(textOf).join(''), /Replying to.*Bob/);
  const row = page.byClass('tw-msg')[2];
  await page.during(() => row.props.onDoubleClick({ target: row, currentTarget: row }));
  assert.match(textOf(page.oneByClass('tw-context')), /Three/);
  assert.equal(fake.commands.filter(command => command.action === 'submit').length, 0);
});

scenario('read-only Bot maintainer can mark their own chat read from the header without sending', async context => {
  const admitted: number[] = [];
  const { workspace, snapshot, fake } = await open(context, fake => {
    fake.bots = [botCard({ maintainer: { uid, generation: 1 } })];
    fake.conversations.get('team-aaaa')![0] = conversation('observed', { kind: 'bot_dm', lastSeq: 31,
      participants: ['user:bob', 'shared_bot:assistant-fixture'], readers: [uid, 'bob'],
      unreadCount: 31, unreadSourceCursor: 31, manualUnreadRevision: 0 });
    fake.threads.set('observed', Array.from({ length: 31 }, (_, i) => message(i + 1)));
    fake.api.readVisible = async (_scope, _id, through) => { admitted.push(through); };
  });
  workspace.selectConversation('observed');
  await until(() => snapshot().messages.length === 31);
  const page = await mount(workspace, conversationView(workspace)); context.after(() => page.unmount());
  assert.match(page.text(), /only participants can send messages/);
  const total = snapshot().totalUnread;
  await page.click(page.button('Mark as read'));
  assert.deepEqual(admitted, [31]);
  assert.equal(snapshot().conversation?.unreadCount, 31);
  const watch = fake.open('team-aaaa', 'observed')[0]!;
  fake.emit(watch, { kind: 'read', conversationId: 'observed', lastReadSeq: 31 });
  await settle();
  assert.equal(snapshot().conversation?.unreadCount, 0);
  assert.equal(snapshot().totalUnread, total - 31);
  assert.equal(page.has('Mark as read'), false);
  assert.deepEqual(mutations(fake), []);
});

scenario('Bot chat loads the first unread page directly and does not acknowledge the skipped head', async context => {
  const requested: number[] = [];
  const { workspace, snapshot, fake } = await open(context, fake => {
    fake.conversations.get('team-aaaa')![0] = conversation('deep', { kind: 'bot_dm', lastSeq: 800, lastReadSeq: 10,
      participants: ['user:bob', 'shared_bot:assistant-fixture'], unreadCount: 31, manualUnreadRevision: 0 });
    fake.threads.set('deep', Array.from({ length: 50 }, (_, i) => message(751 + i)));
    fake.api.historyPage = async (_, _id, before) => {
      requested.push(before);
      return Array.from({ length: 50 }, (_, i) => message(before - 50 + i));
    };
  });
  workspace.selectConversation('deep');
  await until(() => snapshot().messages[0]?.seq === 751);
  const page = await mount(workspace, conversationView(workspace)); context.after(() => page.unmount());
  await until(() => snapshot().messages[0]?.seq === 11);
  assert.deepEqual(requested, [61]);
  assert.equal(page.find(node => node.props['data-unread-divider'] !== undefined).length, 1);
  assert.deepEqual(commandsOf(fake, 'read'), []);
  await page.click(page.oneByClass('tw-jump'));
  await until(() => snapshot().messages.at(-1)?.seq === 800);
  assert.deepEqual(requested, [61]);
  assert.deepEqual(commandsOf(fake, 'read'), []);
});

scenario('Bot automatic reads use the viewer identity, wait for the personal revision and preserve unseen human rows', async context => {
  const visibility = loadTeamsModule<typeof import('../../../packages/inbox/visibility')>('../inbox/visibility');
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver');
  Object.defineProperty(globalThis, 'IntersectionObserver', { configurable: true, value: class {} });
  context.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'IntersectionObserver', descriptor);
    else Reflect.deleteProperty(globalThis, 'IntersectionObserver');
  });
  const commits: unknown[][] = [];
  const readers = new Map<string, InstanceType<typeof visibility.VisibleReadFrontier>>();
  context.mock.method(visibility, 'durableReadFrontier', (account: string, key: string, generation: number,
    through: number, revision: number, commit: (n: number, r: number) => void) => {
    assert.equal(account, uid);
    assert.equal(generation, 1);
    const reader = new visibility.VisibleReadFrontier(through, revision, commit);
    readers.set(key, reader);
    return reader;
  });
  context.mock.method(visibility, 'observeTranscript', (_node: unknown, frontier: { close(): void }) => () => frontier.close());
  const { workspace, fake } = await open(context, fake => {
    fake.api.readVisible = async (_, ...args) => { commits.push(args); };
    const chats = ['observed', 'own'].map(id => conversation(id, { kind: 'bot_dm', lastSeq: 3,
      participants: [id === 'own' ? 'user:alice' : 'user:bob', 'shared_bot:assistant-fixture'] }));
    fake.conversations.set('team-aaaa', chats);
    for (const chat of chats) fake.threads.set(chat.id, [
      message(1, { author: { kind: 'user', uid: chat.id === 'own' ? uid : 'bob' } }),
      message(2, { recalled: true }),
      message(3, { author: { kind: 'shared_bot', sharedBotId: 'assistant-fixture', displayName: 'Fixture' } }),
    ]);
  });
  workspace.selectConversation('observed');
  const page = await mount(workspace, conversationView(workspace)); context.after(() => page.unmount());
  for (const id of ['observed', 'own']) {
    if (id === 'own') await page.during(() => workspace.selectConversation(id));
    const key = 'team:team-aaaa:' + id;
    assert.equal(readers.has(key), false);
    const watch = fake.open('team-aaaa', id)[0]!;
    await page.during(() => fake.emit(watch, { kind: 'read', conversationId: id, lastReadSeq: 0, unreadCount: 2,
      manualUnreadRevision: 7, personalConfirmed: true, pendingActionRevision: 4, failureRevision: 5 }));
    const reader = readers.get(key)!;
    await page.during(() => reader.confirm([3]));
    if (id === 'observed') {
      assert.deepEqual(commits, []);
      await page.during(() => reader.confirm([1]));
    }
    assert.deepEqual(commits.pop(), [id, 3, 7, 4, 5]);
  }
});

const botPage = (before: number) => Array.from({ length: 50 }, (_, i) => message(before - 50 + i));

async function openBotHistory(context: TestContext, load: (before: number) => Promise<ReturnType<typeof botPage>>) {
  const requests: number[] = [];
  const { workspace, snapshot, fake } = await open(context, fake => {
    fake.conversations.get('team-aaaa')![0] = conversation('history', { kind: 'bot_dm', lastSeq: 800, lastReadSeq: 100,
      participants: ['user:bob', 'shared_bot:assistant-fixture'], unreadCount: 99, unreadSourceCursor: 800, manualUnreadRevision: 0 });
    fake.threads.set('history', botPage(801));
    fake.api.historyPage = async (_, _id, before) => { requests.push(before); return load(before); };
  });
  workspace.selectConversation('history');
  await until(() => snapshot().messages[0]?.seq === 751);
  const page = await mount(workspace, conversationView(workspace));
  context.after(() => page.unmount());
  const receipt = (lastReadSeq: number) => page.during(() => fake.emit(fake.open('team-aaaa', 'history')[0]!,
    { kind: 'read', conversationId: 'history', lastReadSeq }));
  return { page, requests, receipt, snapshot, fake };
}

scenario('a remote receipt supersedes a slow Bot unread lookup and a late response cannot replace the newer page', async context => {
  let release!: (rows: ReturnType<typeof botPage>) => void;
  const { page, requests, receipt, snapshot } = await openBotHistory(context, async before =>
    before === 151 ? new Promise(resolve => { release = resolve; }) : botPage(before));
  await receipt(200);
  assert.deepEqual(requests, [151, 251]);
  assert.equal(snapshot().messages[0]?.seq, 201);
  await page.during(() => release(botPage(151)));
  assert.equal(snapshot().messages[0]?.seq, 201);
  await receipt(800);
  assert.equal(snapshot().conversation?.unreadCount, 0);
  assert.equal(snapshot().messages.at(-1)?.seq, 800);
});

scenario('a sparse Bot history page leaves the live head intact and offers retry', async context => {
  let sparse = true;
  const { page, requests, snapshot, fake } = await openBotHistory(context, async before =>
    botPage(before).filter(row => !sparse || row.seq !== 102));
  assert.equal(snapshot().messages[0]?.seq, 751);
  sparse = false;
  await page.click(page.button(testingLocales.en.common_retry));
  assert.deepEqual(requests, [151, 151]);
  assert.equal(snapshot().messages[0]?.seq, 101);
  assert.equal(snapshot().messages[1]?.seq, 102);
  assert.deepEqual(commandsOf(fake, 'read'), []);
});

scenario('Show earlier wins over an in-flight Bot unread seek', async context => {
  let release!: (rows: ReturnType<typeof botPage>) => void;
  const { page, requests, snapshot } = await openBotHistory(context, async before =>
    before === 151 ? new Promise(resolve => { release = resolve; }) : botPage(before));
  await page.click(page.button('Show earlier messages'));
  assert.deepEqual(requests, [151, 751]);
  await page.during(() => release(botPage(151)));
  assert.equal(snapshot().messages[0]?.seq, 701);
  assert.equal(snapshot().messages.at(-1)?.seq, 800);
});

scenario('reading through a Bot page after looking back continues at the next message', async context => {
  const { page, requests, receipt, snapshot } = await openBotHistory(context, async before => botPage(before));
  await page.click(page.button('Show earlier messages'));
  assert.equal(snapshot().messages[0]?.seq, 51);
  await receipt(150);
  assert.deepEqual(requests, [151, 101, 201]);
  assert.equal(snapshot().messages.at(-1)?.seq, 200);
  assert.equal(snapshot().messages.find(row => row.seq === 151)?.id, 'message-151');
});

scenario('the right-hand group, channel and team member lists use confirmed presence only', async context => {
  const { workspace, snapshot, fake } = await open(context, api => {
    api.bots = [botCard({ hostOnline: false, ready: false, availability: 'offline' })];
  });
  const requests: unknown[] = [];
  let invalidate!: () => void;
  workspace.api.watchPresence = (scope, next) => {
    requests.push(scope);
    invalidate = () => next({ error: 'denied' });
    next({ rows: [{ uid: 'alice', online: true }, { uid: 'bob', online: false }] });
    return () => {};
  };
  workspace.selectConversation('dm-bob');
  await until(() => snapshot().conversation?.kind === 'group' && !snapshot().offline);
  const page = await mount(workspace, snapshot => createElement(TeamDetailsDrawer, {
    workspace, snapshot, conversationOnly: true, locale: 'en', onClose() {},
  }));
  context.after(() => page.unmount());
  assert.deepEqual(requests, [{ teamId: 'team-aaaa', generation: 1, ids: ['alice', 'bob'] }]);
  assert.deepEqual(page.byClass('tw-member-status').map(node => textOf(node)).sort(), ['Offline', 'Online']);
  await reactTestRenderer().act(async () => { workspace.selectConversation('chan-general'); await settle(); });
  const labels = () => page.byClass('tw-member-status').map(node => textOf(node)).sort();
  assert.deepEqual(labels(), ['Offline', 'Offline', 'Online']);
  fake.bots = [botCard({ hostOnline: true, ready: false, availability: 'maintenance' })];
  await reactTestRenderer().act(async () => workspace.refreshBots());
  assert.deepEqual(labels(), ['Offline', 'Online', 'Online']);
  fake.bots = [botCard({ hostOnline: undefined, ready: false, availability: 'unverified' })];
  await reactTestRenderer().act(async () => workspace.refreshBots());
  assert.deepEqual(labels(), ['Offline', 'Online', 'Unknown']);
  assert.equal(requests.length, 1, 'bot host changes do not re-read the human roster');
  await reactTestRenderer().act(async () => invalidate());
  workspace.api.watchPresence = (_, next) => { next({ error: 'denied' }); return () => {}; };
  const settings = await mount(workspace, snapshot => createElement(TeamSettingsPage, {
    workspace, snapshot, locale: 'en', initialSection: 'members', onClose() {}, onOpenChat() {},
  }));
  context.after(() => settings.unmount());
  const statuses = settings.byClass('tw-member-status');
  assert.ok(statuses.length > 0);
  assert.ok(statuses.every(node => textOf(node) === 'Unknown'));
});

scenario('brief visibility changes reuse heartbeats and listeners while hiding unverified state', async context => {
  const { workspace, snapshot } = await open(context);
  workspace.selectConversation('dm-bob');
  await until(() => snapshot().conversation?.kind === 'group' && !snapshot().offline);
  const events = new EventTarget();
  Object.assign(document, { hidden: false, addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events) });
  const { useHeartbeat } = loadTeamsModule<typeof import('../../../packages/teams/MemberPresence')>('MemberPresence');
  let beats = 0, reads = 0;
  let complete!: () => void;
  workspace.api.heartbeat = async () => { ++beats; return { now: Date.now() }; };
  workspace.api.watchPresence = (_, next) => {
    if (++reads === 1) complete = () => next({ rows: [{ uid: 'bob', online: true }] });
    else next({ rows: [{ uid: 'bob', online: false }] });
    return () => {};
  };
  function Panel({ snapshot }: { snapshot: TeamsSnapshot }) {
    useHeartbeat(workspace.api);
    return createElement(TeamDetailsDrawer, { workspace, snapshot, conversationOnly: true, locale: 'en', onClose() {} });
  }
  const page = await mount(workspace, snapshot => createElement(Panel, { snapshot }));
  context.after(() => page.unmount());
  const hide = (hidden: boolean) => reactTestRenderer().act(async () => {
    Object.assign(document, { hidden });
    events.dispatchEvent(new Event('visibilitychange'));
  });
  await hide(true);
  assert.deepEqual([beats, reads], [1, 1]);
  await hide(false);
  assert.deepEqual([beats, reads], [1, 1]);
  await reactTestRenderer().act(async () => { complete(); });
  assert.deepEqual(page.byClass('tw-member-status').map(node => textOf(node)).sort(), ['Online', 'Unknown']);
  await hide(true);
  assert.ok(page.byClass('tw-member-status').every(node => textOf(node) === 'Unknown'));
});

scenario('removing the last configurable Bot restores visible group member subscriptions', async context => {
  const { workspace, snapshot, fake } = await open(context, api => {
    const bot = botCard({ autoReply: { daily: 10 } });
    api.bots = [bot];
    api.conversations.get('team-aaaa')!.find(c => c.id === 'dm-bob')!.participants.push('shared_bot:' + bot.sharedBotId);
  });
  let active = 0;
  workspace.api.watchPresence = (_, next) => {
    active++;
    next({ rows: [{ uid: 'alice', online: true }] });
    return () => { active--; };
  };
  workspace.selectConversation('dm-bob');
  await until(() => snapshot().conversation?.kind === 'group' && !snapshot().offline);
  function Dialog({ current }: { current: TeamsSnapshot }) {
    const controller = useTeamsPanel(current, { presentation: 'dialog' });
    return controller.open ? createElement(TeamSettingsDialog, {
      controller, workspace, snapshot: current, locale: 'en', onNavigate: controller.finishNavigation,
    }) : createElement('button', {onClick: () => controller.show({
      scope: 'conversation', teamId: 'team-aaaa', conversationId: 'dm-bob',
    })}, 'Open');
  }
  const page = await mount(workspace, current => createElement(Dialog, { current }));
  context.after(() => page.unmount());
  await page.click(page.button('Open'));
  assert.equal(active, 1);
  await page.click(page.button('Bots'));
  await settle();
  assert.equal(active, 0);
  fake.bots = [];
  await reactTestRenderer().act(async () => workspace.refreshBots());
  assert.equal(active, 1);
  assert.ok(page.byClass('tw-member-status').map(textOf).includes('Online'),page.text());
  await page.click(page.oneByLabel('Close'));
  await settle();
  assert.equal(active, 0);
});
