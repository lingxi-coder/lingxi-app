import * as firestore from 'firebase/firestore';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { initializeApp, deleteApp } from 'firebase/app';
import { initializeAuth, inMemoryPersistence, connectAuthEmulator, signInWithCustomToken } from 'firebase/auth';
import { getFirestore, connectFirestoreEmulator, disableNetwork, enableNetwork, terminate } from 'firebase/firestore';
import { prefetchFirestoreMessages, readFirestoreMessagePage, watchFirestoreMessages } from '../../../packages/teams/firestore.js';
import { emptyProjection, applyMessageSnapshot, TeamMessaging, type MessageApi, type MessageSnapshot } from '../../../packages/teams/messages.js';
import { memoryStorage } from './support/fakeTeams.js';
import { withDirectoryReads } from '../../../packages/teams/directory-reads.js';

const enabled = !!process.env.FIRESTORE_EMULATOR_HOST && !!process.env.FIREBASE_AUTH_EMULATOR_HOST;
test('directory streams a newest channel outside the first 50 IDs and refreshes its unopened unread count by shard', { skip: !enabled, timeout: 45000 }, async () => {
  const backend = createRequire(new URL('../../firebase/package.json', import.meta.url));
  // @ts-expect-error The emulator exercises the production JavaScript read handler.
  const { TeamMessagesStore } = await import('../../firebase/src/team-messages.mjs');
  // @ts-expect-error The emulator exercises the production JavaScript inbox projection.
  const { InboxStore } = await import('../../firebase/src/inbox-store.mjs');
  const projectId = 'demo-lingxi-teams-t0', uid = 'directory-reader', peer = 'directory-writer-é', teamId = 'directory-team';
  const adminApp = backend('firebase-admin/app').initializeApp({ projectId }, 'directory-reads');
  const admin = backend('firebase-admin/firestore').getFirestore(adminApp);
  const app = initializeApp({ projectId, apiKey:'emulator-only', appId:'directory-reads' }, 'directory-reads');
  const auth = initializeAuth(app, { persistence:inMemoryPersistence }), db = getFirestore(app);
  const [host, port] = process.env.FIRESTORE_EMULATOR_HOST!.split(':'); assert.equal(host, '127.0.0.1');
  connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`, { disableWarnings:true });
  connectFirestoreEmulator(db, host, Number(port));
  const scope = { teamId, generation:1 }, id = 'zzz-active-channel', writerAdmission = 3;
  const store = new TeamMessagesStore(admin), inbox = new InboxStore(admin);
  const calls: string[][] = [], events: MessageSnapshot[] = [];
  let stop: (() => void) | undefined;
  async function until(check: (rows: Extract<MessageSnapshot, {kind:'directory'}>['conversations']) => boolean) {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      assert.equal(events.find(e => e.kind === 'error'), undefined);
      const page = events.filter(e => e.kind === 'directory').at(-1);
      if (page?.kind === 'directory' && !page.fromCache && check(page.conversations)) return;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.fail('Directory state timed out');
  }
  try {
    const root = admin.doc('teams/' + teamId), batch = admin.batch();
    batch.set(root, {state:'active'});
    for (const member of [uid, peer]) batch.set(root.collection('members').doc(member), {role:'member', generation:1, joinedAt:new Date(0)});
    for (const name of [...Array.from({ length:50 }, (_, n) => 'empty-chat-' + n), id]) {
      batch.set(root.collection('conversations').doc(name), { kind:'channel', title:name, participants:['user:' + uid, 'user:' + peer],
        channelMemberGenerations: { ['user:' + uid]: 1, ['user:' + peer]: writerAdmission },
        memberUids:[uid, peer], lastMessage:null, lastChangeSeq:0, lastSeq:0 });
    }
    await batch.commit();
    await signInWithCustomToken(auth, await backend('firebase-admin/auth').getAuth(adminApp).createCustomToken(uid));
    const watch = withDirectoryReads(uid, (scope, id, next) =>
      watchFirestoreMessages(firestore, db, uid, scope, id, next, () => auth.currentUser?.uid === uid),
      (scope, conversationIds) => {
        calls.push(conversationIds);
        return store.execute({ uid }, { ...scope, action:'readStates', conversationIds });
      });
    stop = watch(scope, '', e => events.push(e));
    await until(rows => rows.length === 50 && rows.every(row => row.personalMissing));
    assert.ok(!events.some(e => e.kind === 'messages'));
    await store.execute({ uid:peer }, { ...scope, action:'mutate', conversationId:id, operation:'create',
      channelGeneration:writerAdmission, messageId:'directory-message', changeId:'directory-change', text:'New arrival' });
    const ref = { kind:'team', sourceId:teamId, conversationId:id };
    await inbox.fold(uid, ref);
    await until(rows => rows.length === 50 && rows.some(row => row.id === id && row.lastMessage?.preview === 'New arrival' && row.unreadCount === 1));
    const callsBeforeRead = calls.length;
    await inbox.execute(uid, { action:'markRead', key:'team:' + teamId + ':' + id, generation:1, through:1, manualUnreadRevision:0 });
    await until(rows => rows.some(row => row.id === id && row.lastReadSeq === 1 && row.unreadCount === 0));
    const incremental = calls.slice(callsBeforeRead);
    assert.ok(incremental.some(ids => ids.includes(id)));
    assert.ok(incremental.every(ids => ids.length < 50), 'only changed shard members are fetched again');
    assert.ok(calls.every(ids => ids.length <= 51 && new Set(ids).size === ids.length));
  } finally { stop?.(); await terminate(db); await deleteApp(app); await admin.terminate(); await backend('firebase-admin/app').deleteApp(adminApp); }
});

test('SDK stream: a pre-create directory delivered after the create ACK keeps the new channel selected', { skip: !enabled, timeout: 45000 }, async context => {
  // The renderer keeps its verified membership lease across Firestore subscriptions.
  const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const leases = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => leases.get(key) ?? null,
    setItem: (key: string, value: string) => leases.set(key, value),
    removeItem: (key: string) => leases.delete(key),
  } });
  context.after(() => {
    if (storageDescriptor) Object.defineProperty(globalThis, 'localStorage', storageDescriptor);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const backend = createRequire(new URL('../../firebase/package.json', import.meta.url));
  // @ts-expect-error The trusted Functions module is JavaScript, exercised directly here.
  const { createTeamConversation } = await import('../../firebase/src/team-conversations.mjs');
  const projectId = 'demo-lingxi-teams-t0', uid = 'channel-creator', otherUid = 'channel-member';
  const teamId = 'channel-create-team', generation = 1;
  const adminApp = backend('firebase-admin/app').initializeApp({ projectId }, 'channel-creation');
  const admin = backend('firebase-admin/firestore').getFirestore(adminApp);
  const app = initializeApp({ projectId, apiKey: 'emulator-only', appId: 'channel-creation' }, 'channel-creation');
  const auth = initializeAuth(app, { persistence: inMemoryPersistence }), db = getFirestore(app);
  const [host, port] = process.env.FIRESTORE_EMULATOR_HOST!.split(':'); assert.equal(host, '127.0.0.1');
  connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`, { disableWarnings: true });
  connectFirestoreEmulator(db, host, Number(port));
  let model: TeamMessaging | undefined;
  let deliverPreCreateDirectory: (() => void) | undefined;
  const snapshots: MessageSnapshot[] = [];
  async function until(predicate: (snapshot: MessageSnapshot) => boolean) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const failure = snapshots.find(snapshot => snapshot.kind === 'error');
      assert.equal(failure, undefined, 'Selecting a new channel must keep the team connected');
      const result = snapshots.find(predicate);
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('Timed out waiting for the channel listener');
  }
  try {
    const team = admin.doc(`teams/${teamId}`), conversations = team.collection('conversations');
    const participants = [`user:${uid}`, `user:${otherUid}`];
    const batch = admin.batch();
    batch.set(team, { state: 'active' });
    for (const member of [uid, otherUid]) batch.set(team.collection('members').doc(member), { generation, role: 'member' });
    // Keep the new channel outside the first page so its own listener has to discover it.
    for (let i = 0; i < 50; i++) batch.set(conversations.doc(`000-existing-channel-${i}`), {
      kind: 'channel', title: 'Existing channel', participants, memberUids: [uid, otherUid], lastSeq: 0, lastChangeSeq: 0, lastMessage: null,
    });
    await batch.commit();
    await signInWithCustomToken(auth, await backend('firebase-admin/auth').getAuth(adminApp).createCustomToken(uid));

    const api: MessageApi = {
      async messages(command) {
        assert.equal(command.action, 'create');
        await until(snapshot => !!deliverPreCreateDirectory && snapshot.kind === 'directory'
          && !snapshot.fromCache && snapshot.conversations.length === 50);
        return await createTeamConversation(admin, { teamId, conversationId: command.conversationId,
          callerUid: uid, callerGeneration: generation, kind: command.kind, title: command.title, participants });
      },
      onMessagesChanged: () => () => {},
      watchMessages(scope, id, receive) {
        let paused = false;
        return watchFirestoreMessages(firestore, db, uid, scope, id, snapshot => {
          if (paused) return;
          snapshots.push(snapshot);
          if (id && !deliverPreCreateDirectory && snapshot.kind === 'directory' && !snapshot.fromCache
            && !snapshot.conversations.some(row => row.id === id)) {
            // Keep the first result queued at the transport boundary while the independent create call finishes.
            paused = true;
            deliverPreCreateDirectory = () => receive(snapshot);
            return;
          }
          receive(snapshot);
        }, () => auth.currentUser?.uid === uid);
      },
    };
    model = new TeamMessaging(api, memoryStorage(), uid, { teamId, generation });
    await model.start();
    const conversationId = await model.create('channel', 'Next channel', [uid, otherUid]);
    assert.equal(model.state.creation, undefined, 'HTTP create has succeeded and the pending command is cleared');
    assert.ok(deliverPreCreateDirectory);
    deliverPreCreateDirectory();
    assert.equal(model.selected, conversationId, 'a delayed empty lookup must preserve the selected channel');
    // The directory and message listeners can confirm server state in either order.
    await until(snapshot => snapshot.kind === 'messages' && !snapshot.fromCache
      && snapshot.conversationId === conversationId && snapshot.replace === true && model?.offline === false);
    assert.equal(model.selected, conversationId);
    assert.equal(model.state.conversations.find(row => row.id === conversationId)?.title, 'Next channel');
  } finally { model?.close(); await terminate(db); await deleteApp(app); await admin.terminate(); await backend('firebase-admin/app').deleteApp(adminApp); }
});

test('SDK stream: cached metadata, reconnect, old edits/recalls, read marks, generation and teardown', { skip: !enabled, timeout: 45000 }, async () => {
  const backend = createRequire(new URL('../../firebase/package.json', import.meta.url));
  const projectId = 'demo-lingxi-teams-t0', uid = 'stream-reader', teamId = 'stream-team', conversationId = 'stream-chat';
  const adminApp = backend('firebase-admin/app').initializeApp({ projectId }, 'teams-stream-test');
  const admin = backend('firebase-admin/firestore').getFirestore(adminApp);
  const app = initializeApp({ projectId, apiKey: 'emulator-only', appId: 'stream-test' }, 'stream-test');
  const auth = initializeAuth(app, { persistence: inMemoryPersistence }), db = getFirestore(app);
  const [host, port] = process.env.FIRESTORE_EMULATOR_HOST!.split(':'); assert.equal(host, '127.0.0.1');
  connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`, { disableWarnings: true }); connectFirestoreEmulator(db, host, Number(port));
  const root = admin.doc(`teams/${teamId}`), conversation = root.collection('conversations').doc(conversationId);
  let stop: (() => void) | undefined;
  const snapshots: MessageSnapshot[] = [];
  let view = emptyProjection(uid, { teamId, generation: 1 });
  const changeSizes: number[] = [];
  let hydrationRequests = 0;
  let hydrationInFlight = 0, maxHydrationInFlight = 0;
  const changes = firestore.collection(db, 'teams', teamId, 'conversations', conversationId, 'changes');
  const expectedWatch = firestore.query(changes, firestore.where('seq', '>', 125), firestore.orderBy('seq', 'desc'), firestore.limit(50));
  const sdk = {
    ...firestore,
    onSnapshot: ((ref: firestore.Query | firestore.DocumentReference, options: firestore.SnapshotListenOptions,
      next: (snapshot: firestore.QuerySnapshot | firestore.DocumentSnapshot) => void, error: (failure: firestore.FirestoreError) => void) => {
      if (ref.type === 'document') return firestore.onSnapshot(ref, options, next, error);
      return firestore.onSnapshot(ref, options, page => {
        if (firestore.queryEqual(ref, expectedWatch) && !page.metadata.fromCache) changeSizes.push(page.size);
        next(page);
      }, error);
    }) as typeof firestore.onSnapshot,
    getDocsFromServer: ((request: firestore.Query) => {
      hydrationRequests++;
      maxHydrationInFlight = Math.max(maxHydrationInFlight, ++hydrationInFlight);
      return firestore.getDocsFromServer(request).finally(() => { hydrationInFlight--; });
    }) as typeof firestore.getDocsFromServer,
  };
  const until = async (predicate: () => boolean | Promise<boolean>) => { const end = Date.now() + 15000; while (!(await predicate())) { if (Date.now() >= end) throw new Error('SDK stream condition timed out'); await new Promise(resolve => setTimeout(resolve, 10)); } };
  const pointer = () => snapshots.filter((value): value is Extract<MessageSnapshot, { kind: 'directory' }> => value.kind === 'directory').at(-1)?.conversations[0]?.lastMessage;
  const emptyUpdates = () => snapshots.filter(value => value.kind === 'messages' && !value.replace && !value.messages.length && !value.removed?.length);
  function latestMessages(): Extract<MessageSnapshot, { kind: 'messages' }> | undefined { const last = snapshots.filter((value): value is Extract<MessageSnapshot, { kind: 'messages' }> => value.kind === 'messages').at(-1); return last ? { ...last, messages: view.threads[conversationId]?.messages ?? [] } : undefined; }
  try {
    await root.set({ state: 'active' }); await root.collection('members').doc(uid).set({ generation: 1, role: 'member' });
    await conversation.set({ kind: 'group', title: 'Stream fixture', participants: [`user:${uid}`], memberUids: [uid], lastSeq: 125, lastChangeSeq: 125,
      lastMessage: { id: 'message-125', seq: 125, at: new Date('2026-11-02T10:00:00Z'), author: { kind: 'user', uid }, preview: 'Body 125' } });
    const batch = admin.batch();
    for (let i = 1; i <= 125; i++) {
      batch.set(conversation.collection('messages').doc(`message-${i}`), { seq: i, author: { uid, kind: 'user' }, kind: 'text', text: `Body ${i}`, createdAt: new Date(), changeSeq: i, changeId: `change-${i}` });
      batch.set(conversation.collection('changes').doc(`change-${i}`), { seq: i, messageId: `message-${i}`, operation: 'create', at: new Date() });
    }
    await batch.commit();
    await signInWithCustomToken(auth, await backend('firebase-admin/auth').getAuth(adminApp).createCustomToken(uid));
    const head = firestore.query(firestore.collection(db, 'teams', teamId, 'conversations', conversationId, 'messages'),
      firestore.orderBy('seq', 'desc'), firestore.limit(50));
    assert.equal((await firestore.getDocsFromCache(head)).size, 0);
    const cancelPrefetch = prefetchFirestoreMessages(firestore, db, { teamId, generation: 1 }, conversationId);
    try { await until(async () => (await firestore.getDocsFromCache(head)).size === 50); }
    finally { cancelPrefetch(); }
    stop = watchFirestoreMessages(sdk, db, uid, { teamId, generation: 1 }, conversationId, value => { if (value.kind === 'messages') view = applyMessageSnapshot(view, value); snapshots.push(value); }, () => auth.currentUser?.uid === uid);
    await until(() => latestMessages()?.messages.length === 50 && latestMessages()?.fromCache === false && changeSizes.length > 0);
    assert.deepEqual(changeSizes, [0], 'opening an up-to-date conversation reads no old change documents');
    for(const before of [76,26]) {
      const messages=await readFirestoreMessagePage(firestore,db,{teamId,generation:1},conversationId,before);
      assert.ok(messages.length<=50);
      view=applyMessageSnapshot(view,{kind:'messages',uid,teamId,generation:1,conversationId,fromCache:false,replace:false,older:true,messages});
    }
    assert.equal(view.threads[conversationId]?.messages.length,125);
    // The directory row carries the conversation's newest message: real Timestamps arrive as ISO strings.
    await until(() => pointer()?.preview === 'Body 125');
    assert.deepEqual(pointer(), { id: 'message-125', seq: 125, at: '2026-11-02T10:00:00.000Z', preview: 'Body 125', author: { kind: 'user', uid } });
    await disableNetwork(db); await until(() => latestMessages()?.fromCache === true);
    const missed = admin.batch();
    missed.update(conversation.collection('messages').doc('message-1'), { text: 'Edited oldest', changeSeq: 126 });
    missed.update(conversation.collection('messages').doc('message-2'), { text: '', recalled: true, changeSeq: 127 });
    missed.set(conversation.collection('changes').doc('change-126'), {seq:126,messageId:'message-1',operation:'edit',at:new Date()});
    missed.set(conversation.collection('changes').doc('change-127'), {seq:127,messageId:'message-2',operation:'recall',at:new Date()});
    missed.update(conversation, {lastChangeSeq:127});
    await missed.commit();
    assert.equal(latestMessages()!.messages[0]!.text, 'Body 1');
    await enableNetwork(db); await until(() => latestMessages()?.fromCache === false && latestMessages()?.messages[0]?.text === 'Edited oldest');
    assert.equal(hydrationRequests, 1, 'two missed mutations hydrate in one authorized server query');
    assert.equal(latestMessages()!.messages[1]!.text, ''); assert.equal(latestMessages()!.messages[1]!.recalled, true);
    const beforeEdit = emptyUpdates().length;
    const edit = admin.batch();
    edit.update(conversation.collection('messages').doc('message-3'), { text: 'Live edit', changeSeq: 128 });
    edit.set(conversation.collection('changes').doc('change-128'), { seq: 128, messageId: 'message-3', operation: 'edit', at: new Date() });
    await edit.commit();
    await until(() => latestMessages()?.messages[2]?.text === 'Live edit');
    assert.equal(emptyUpdates().length, beforeEdit, 'a steady online edit emits its delta without an extra empty snapshot');
    const beforeBatch = hydrationRequests;
    const bulkEdit = admin.batch();
    for (let offset = 1; offset <= 50; offset++) {
      const changeSeq = 128 + offset, messageId = `message-${offset + 9}`;
      bulkEdit.update(conversation.collection('messages').doc(messageId), { text: `Batch edit ${offset}`, changeSeq });
      bulkEdit.set(conversation.collection('changes').doc(`change-${changeSeq}`), { seq: changeSeq, messageId, operation: 'edit', at: new Date() });
    }
    await bulkEdit.commit();
    await until(() => latestMessages()?.messages[58]?.text === 'Batch edit 50');
    assert.equal(latestMessages()?.messages[9]?.text, 'Batch edit 1');
    assert.equal(hydrationRequests - beforeBatch, 2, '50 edited messages use two authorized reads');
    assert.equal(maxHydrationInFlight, 2, 'the two reads overlap before one delta is published');
    await conversation.update({ 'lastMessage.preview': '', 'lastMessage.recalled': true }); // a recall of the newest message reaches the list
    await until(() => pointer()?.recalled === true);
    assert.deepEqual(pointer(), { id: 'message-125', seq: 125, at: '2026-11-02T10:00:00.000Z', preview: '', recalled: true, author: { kind: 'user', uid } });
    await conversation.collection('reads').doc(uid).set({ generation: 1, lastReadSeq: 120 });
    await until(() => snapshots.some(value => value.kind === 'read' && value.lastReadSeq === 120));
    await root.collection('members').doc(uid).update({ generation: 2 });
    await until(() => snapshots.some(value => value.kind === 'error' && value.error === 'STALE_MEMBERSHIP'));
    const length = snapshots.length; stop(); await conversation.collection('messages').doc('message-1').update({ text: 'After teardown' });
    await new Promise(resolve => setTimeout(resolve, 100)); assert.equal(snapshots.length, length);
  } finally { stop?.(); await terminate(db); await deleteApp(app); await admin.terminate(); await backend('firebase-admin/app').deleteApp(adminApp); }
});

test('SDK stream: an offline-first channel reconciles an empty or partial cache before going online', { skip: !enabled, timeout: 45000 }, async () => {
  const backend = createRequire(new URL('../../firebase/package.json', import.meta.url));
  const projectId = 'demo-lingxi-teams-t0', uid = 'offline-head-reader';
  const scope = { teamId: 'offline-head-team', generation: 1 };
  const adminApp = backend('firebase-admin/app').initializeApp({ projectId }, 'offline-first-head');
  const admin = backend('firebase-admin/firestore').getFirestore(adminApp);
  const app = initializeApp({ projectId, apiKey: 'emulator-only', appId: 'offline-first-head' }, 'offline-first-head');
  const auth = initializeAuth(app, { persistence: inMemoryPersistence }), db = getFirestore(app);
  const [host, port] = process.env.FIRESTORE_EMULATOR_HOST!.split(':');
  assert.equal(host, '127.0.0.1');
  connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`, { disableWarnings: true });
  connectFirestoreEmulator(db, host, Number(port));
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const leases = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => leases.get(key) ?? null,
    setItem: (key: string, value: string) => leases.set(key, value),
    removeItem: (key: string) => leases.delete(key),
  } });
  const events: MessageSnapshot[] = [];
  let stop: (() => void) | undefined;
  const watch = (id: string) => watchFirestoreMessages(firestore, db, uid, scope, id,
    snapshot => events.push(snapshot), () => auth.currentUser?.uid === uid);
  async function waitFor<Value>(read: () => Value | undefined) {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      assert.equal(events.find(event => event.kind === 'error'), undefined);
      const value = read();
      if (value !== undefined) return value;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('Timed out waiting for channel history');
  }
  try {
    const team = admin.doc(`teams/${scope.teamId}`), batch = admin.batch();
    batch.set(team, { state: 'active' });
    batch.set(team.collection('members').doc(uid), { generation: scope.generation, role: 'member' });
    const ids = ['empty-cache', 'partial-cache'];
    for (const id of ids) {
      const channel = team.collection('conversations').doc(id);
      batch.set(channel, { kind: 'channel', title: id, participants: [`user:${uid}`],
        memberUids: [uid], lastSeq: 2, lastChangeSeq: 2, lastMessage: null });
      for (const seq of [1, 2]) batch.set(channel.collection('messages').doc(`message-${seq}`),
        { seq, changeSeq: seq, author: { uid, kind: 'user' }, kind: 'text', text: `Message ${seq}`, createdAt: new Date() });
    }
    await batch.commit();
    await signInWithCustomToken(auth, await backend('firebase-admin/auth').getAuth(adminApp).createCustomToken(uid));
    stop = watch('');
    await waitFor(() => events.find(event => event.kind === 'directory' && !event.fromCache && event.conversations.length === 2));
    stop();
    await firestore.getDocFromServer(firestore.doc(db, 'teams', scope.teamId, 'conversations', 'partial-cache', 'messages', 'message-1'));
    for (const [cachedCount, id] of ids.entries()) {
      events.length = 0;
      await disableNetwork(db);
      stop = watch(id);
      const firstHead = (fromCache: boolean) => events.find((event): event is Extract<MessageSnapshot, { kind: 'messages' }> =>
        event.kind === 'messages' && event.conversationId === id && event.fromCache === fromCache);
      assert.equal((await waitFor(() => firstHead(true))).messages.length, cachedCount);
      await enableNetwork(db);
      const confirmed = await waitFor(() => firstHead(false));
      assert.equal(confirmed.replace, true);
      assert.deepEqual(confirmed.messages.map(message => message.id), ['message-1', 'message-2']);
      stop();
    }
  } finally {
    stop?.();
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
    await terminate(db); await deleteApp(app); await admin.terminate(); await backend('firebase-admin/app').deleteApp(adminApp);
  }
});
