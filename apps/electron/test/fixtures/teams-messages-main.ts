import { app, BrowserWindow } from 'electron';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import { FRIEND_CHAT } from '../../../../packages/teams/friends';
import { FriendsService } from '../../src/main/teams/friends';
import { installFriendsIpc } from '../../src/main/teams/friendsIpc';
import { TeamsService } from '../../src/main/teams/service';
import { installTeamsIpc } from '../../src/main/teams/ipc';
import { electronTestSwitches } from './electron-test-environment.mjs';

const teamId = 'electron-messages', peerUid = 'teams-member', room = 'electron-channel';
type Method = 'list' | 'detail' | 'execute' | 'messages' | 'historyPage' | 'exchange' | 'friendProfile' | 'friendAction';
type Call = (method: Method, ...args: unknown[]) => Promise<any>;
const replyPrefix = 'DESKTOP_PEER_REPLY ';

// Both accounts have independent Electron main processes, Firestore sessions and renderer storage.
function openPeer(input: Record<string, unknown>) {
  const child = spawn(process.execPath, [...electronTestSwitches, __filename], { stdio: ['pipe', 'pipe', 'inherit'], env: {
    ...process.env, TEAMS_MEMBERS_FIXTURE: JSON.stringify({ ...input, peer: true, uid: peerUid,
      idToken: input.memberIdToken, memberIdToken: undefined, userData: String(input.userData) + '-peer' }),
  } });
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    if (!line.startsWith(replyPrefix)) { console.log(line); return; }
    const reply = JSON.parse(line.slice(replyPrefix.length));
    const request = pending.get(reply.id);
    if (!request) return;
    pending.delete(reply.id);
    if (reply.error) request.reject(new Error(reply.error)); else request.resolve(reply.result);
  });
  const finished = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      for (const request of pending.values()) request.reject(new Error(`Peer exited ${code ?? signal}`));
      pending.clear(); resolve(code);
    });
  });
  let id = 0;
  const call: Call = (method, ...args) => new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode || child.stdin.destroyed) { reject(new Error('Peer closed')); return; }
    pending.set(++id, { resolve, reject }); child.stdin.write(JSON.stringify({ id, method, args }) + '\n');
  });
  return { call, async close() { child.stdin.end(); assert.equal(await finished, 0); } };
}

async function runPeer(call: Call) {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, args } = JSON.parse(line);
    try { console.log(replyPrefix + JSON.stringify({ id, result: await call(method, ...args) })); }
    catch (error) { console.log(replyPrefix + JSON.stringify({ id, error: error instanceof Error ? error.message : String(error) })); }
  }
}

async function verifyManagement(owner: Call, member: Call, uid: string) {
  const team = (client: Call, action: string, fields = {}) => client('execute', { teamId, action, ...fields });
  const settings = (client: Call, op: string, fields = {}) => client('messages', {
    action: 'channelSettings', teamId, generation: 1, request: { op, conversationId: room, ...fields },
  });
  await team(owner, 'create', { name: 'Electron messaging probe' });
  const invite = { name: 'Desktop invitation', role: 'member', maxUses: 1, ttlSeconds: 3600 };
  const link = await team(owner, 'invite', { ...invite, requestId: 'ipc-invite01' });
  await member('execute', { action: 'join', code: link.code, requestId: 'ipc-member-join' });
  const membership = async () => (await member('detail', teamId)).team;
  assert.equal((await membership()).role, 'member');
  const memberInvite = { ...invite, requestId: 'ipc-limited-invite' };
  await assert.rejects(team(member, 'invite', memberInvite), /ROLE_REQUIRED/);
  await team(owner, 'role', { uid: peerUid, generation: 1, role: 'admin', duties: ['manageInvites'], expectedDutyRevision: 0 });
  assert.deepEqual((await membership()).duties, ['manageInvites']);
  assert.match((await team(member, 'invite', memberInvite)).code, /^[A-Za-z0-9_-]{32}$/);
  await team(owner, 'role', { uid: peerUid, generation: 1, role: 'member', duties: [], expectedDutyRevision: 1 });
  await assert.rejects(team(member, 'invite', memberInvite), /ROLE_REQUIRED/);

  await owner('messages', { action: 'create', teamId, generation: 1, kind: 'channel', conversationId: room,
    title: 'Desktop channel', participantUids: [uid, peerUid] });
  await settings(owner, 'access', { actorChannelGeneration: 1, visibility: 'invite', admission: 'approval' });
  await settings(member, 'leave', { channelGeneration: 1 });
  const channelLink = await settings(owner, 'createInvite', { actorChannelGeneration: 1, name: 'Members',
    requestId: 'ipc-channel-link', maxUses: 2, ttlSeconds: 3600 });
  const preview = await settings(member, 'preview', { code: channelLink.code });
  assert.equal(preview.joined, false);
  assert.equal(preview.channel.admission, 'approval');
  const pending = await settings(member, 'join', { code: channelLink.code, requestId: 'ipc-channel-join',
    channelGeneration: preview.channel.channelGeneration });
  assert.equal(pending.status, 'pending');
  const history = (client: Call) => client('historyPage', { teamId, generation: 1 }, room, 1);
  await assert.rejects(history(member), /SOURCE_ACCESS_REQUIRED/);
  const [request] = (await settings(owner, 'applications')).applications;
  assert.equal(request.uid, peerUid);
  await settings(owner, 'decide', { uid: peerUid, applicationId: request.id, approve: true, actorChannelGeneration: 1 });
  const admitted = await settings(member, 'preview', { code: channelLink.code });
  const channelGeneration = admitted.channel.channelGeneration;
  assert.equal(admitted.joined, true); assert.equal(channelGeneration, 3);
  assert.deepEqual(await history(member), []);
  const edit = { title: 'Verified channel', actorChannelGeneration: channelGeneration };
  await assert.rejects(settings(member, 'profile', edit), /CHANNEL_ADMIN_REQUIRED/);
  await settings(owner, 'duties', { uid: peerUid, memberGeneration: 1, channelGeneration, actorChannelGeneration: 1,
    expectedDutyRevision: 0, duties: ['editProfile'], delegate: false });
  await assert.rejects(settings(member, 'profile', { ...edit, actorChannelGeneration: 1 }), /STALE_CHANNEL_MEMBERSHIP/);
  await settings(member, 'profile', edit);
  assert.equal((await settings(owner, 'get')).channel.title, edit.title);
  console.log('TEAMS_MANAGEMENT_ELECTRON_PASS: two desktop accounts, Team invite and grant/revocation, Channel request, approval, scoped duties and stale admission');
}

async function main() {
  const input = JSON.parse(process.env.TEAMS_MEMBERS_FIXTURE!);
  app.setPath('userData', input.userData); await app.whenReady();
  const account = { snapshot: () => ({ user: { uid: input.uid } }), getIdToken: async () => input.idToken, onChanged: () => () => {} };
  const service = new TeamsService(account, input.config, input.base, input.emulator);
  const window = new BrowserWindow({ show: false, webPreferences: { preload: input.preload, contextIsolation: true, sandbox: true, nodeIntegration: false } });
  const close = installTeamsIpc(service, () => [window]);
  const closeFriends = installFriendsIpc(new FriendsService(account, service, input.base), () => [window]);
  try {
    await window.loadURL(`${input.base}/probe`);
    await window.webContents.executeJavaScript(readFileSync(input.rendererProbe, 'utf8'));
    const javascript = (name: string, args: unknown[]) => window.webContents.executeJavaScript(`${name}(...${JSON.stringify(args)})`);
    const call: Call = (method, ...args) => {
      if (method === 'friendProfile') return javascript('window.lingxi.friends.profile', [input.uid]);
      if (method === 'friendAction') return javascript('window.lingxi.friends.execute', [input.uid, ...args]);
      if (method === 'exchange') return javascript('window.checkTeamExchange', [input.uid, ...args]);
      assert.ok(['list', 'detail', 'execute', 'messages', 'historyPage'].includes(method));
      return javascript(`window.lingxi.teams[${JSON.stringify(method)}]`, [input.uid, ...args]);
    };
    if (input.peer) { await runPeer(call); return; }
    const peer = openPeer(input);
    try {
      await verifyManagement(call, peer.call, input.uid);
      await assert.rejects(call('messages', { action: 'create', teamId, generation: 1, kind: 'dm',
        conversationId: 'owner-proposed', title: 'Member', participantUids: [input.uid, peerUid] }), /FRIEND_REQUIRED/);
      await Promise.all([call('friendProfile'), peer.call('friendProfile')]);
      await call('friendAction', { action: 'request', via: 'team', teamId, uid: peerUid, requestId: 'ipc-friend-request' });
      const accepted = await peer.call('friendAction', { action: 'accept', otherUid: input.uid });
      assert.equal(accepted.state, 'friends');
      const pairTeamId: string = accepted.teamId;
      assert.ok(pairTeamId && pairTeamId !== teamId);
      await assert.rejects(javascript('window.lingxi.teams.messages', ['wrong-account', { action: 'list', teamId, generation: 1 }]));
      const result = await javascript('window.runTeamMessageProbe', [input.uid, pairTeamId, FRIEND_CHAT]);
      assert.deepEqual(result, { cursor: 3, messageCount: 1, recalled: true, unread: 0, durableRestart: true });
      for (const [source, id, label] of [[teamId, room, 'channel'], [pairTeamId, FRIEND_CHAT, 'private chat']]) {
        const outbound = 'Owner desktop ' + label, inbound = 'Member desktop ' + label;
        await call('exchange', source, id, null, outbound);
        await peer.call('exchange', source, id, outbound, inbound);
        await call('exchange', source, id, inbound, null);
      }
      console.log('TEAMS_MESSAGES_ELECTRON_PASS: sandboxed production preload/IPC/main, friend request and acceptance, bidirectional Channel and independent private chat, renderer IndexedDB restart, send/edit/recall/read and UID binding');
      await call('execute', { action: 'delete', teamId });
    } finally { await peer.close(); }
  } finally { closeFriends(); close(); window.destroy(); }
}
void main().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
