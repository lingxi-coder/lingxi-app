import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { app, safeStorage } from 'electron';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { BridgeClient, type ClientEvent } from '@lingxi/bridge-client';
import { SideChatRecovery } from '../../src/main/sideChatRecovery';
import { SideChatStore } from '../../src/main/sideChatStore';
import assert from 'node:assert/strict';

// Launched twice by side-restart-capture.mjs with a disposable Electron profile.
const root = process.env.SIDE_TEST_ROOT!;
const session = process.env.SIDE_TEST_SESSION!;
const workspace = join(root, 'project');
const home = join(root, 'home');
app.setPath('userData', join(root, 'electron'));
app.commandLine.appendSwitch('use-mock-keychain');
const store = () =>
  new SideChatStore(
    { root: join(root, 'saved'), account: () => 'local', vault: safeStorage },
    'local',
    session,
    workspace,
    'code',
    () => {
      throw Error('vault failure');
    },
  );
let id = '';
async function run(phase: number) {
  const dir = join(root, 'b' + phase);
  mkdirSync(dir, { mode: 0o700 });
  const p = spawn(
    process.env.SIDE_TEST_BIN!,
    [
      '--cwd',
      workspace,
      '--bridge-dir',
      dir,
      '--session-id',
      session,
      '--restore-draft',
      '--initial-conversation-mode',
      'code',
      '--credential-stdin',
      '--packaged-credential-stdin-only',
      '--trusted-workspace',
    ],
    {
      cwd: workspace,
      env: { HOME: home, PATH: '/usr/bin:/bin', TMPDIR: root, LINGXI_CONFIG_DIR: join(home, '.lingxi') },
      stdio: ['pipe', 'ignore', 'pipe'],
    },
  );
  p.stdin.end('{"plugin_secrets":{}}\n');
  let stderr = '';
  p.stderr.on('data', (d) => (stderr += d));
  const events: ClientEvent[] = [];
  let client: BridgeClient | undefined;
  const recovery = new SideChatRecovery();
  recovery.attach(store());
  async function until<T>(check: () => T): Promise<NonNullable<T>> {
    for (let i = 0; i < 240; i++) {
      const result = check();
      if (result) return result;
      if (p.exitCode !== null) throw Error(stderr.slice(-600));
      await wait(50);
    }
    throw Error('timed out ' + events.map((e) => e.type).join(',') + stderr.slice(-300));
  }
  try {
    const file = await until(() => readdirSync(dir).find((n) => n.endsWith('.lock')));
    client = new BridgeClient({ lockfilePath: join(dir, file) });
    client.on('event', (event) => {
      events.push(event);
      recovery.observe(event);
      if (event.type === 'side_chat_error') console.log(event.message);
    });
    await client.connect();
    const submit = async (command: object) => {
      const request_id = randomUUID();
      const start = events.length;
      client!.sendCommand({
        type: 'side_chat_submit',
        side_id: id,
        request_id,
        command_json: JSON.stringify(command),
      });
      await until(() => events.find((e) =>
        e.type === 'side_chat_submitted' && e.side_id === id && e.request_id === request_id));
      return events.slice(start).flatMap((e) =>
        e.type === 'side_chat_event' && e.side_id === id ? [JSON.parse(e.event_json) as ClientEvent] : []);
    };
    const checkPlan = async (command: object, active: boolean) => {
      const replies = await submit(command);
      assert.ok(!replies.some((e) => e.type === 'permission_mode_changed'));
      const snapshot = replies.find((e) => e.type === 'conversation_controls_changed');
      assert.ok(snapshot?.type === 'conversation_controls_changed');
      assert.equal(snapshot.controls.plan_active ?? false, active);
      assert.equal(snapshot.controls.permission.effective, 'default');
    };
    if (phase === 1) {
      client.sendCommand({ type: 'side_chat_create', request_id: randomUUID() });
      const checkpoint = await until(() => events.find((e) => e.type === 'side_chat_checkpoint'));
      if (checkpoint.type !== 'side_chat_checkpoint') throw Error();
      assert.equal(JSON.parse(checkpoint.checkpoint_json).host_session_id, 'sess:' + session);
      id = checkpoint.side_id;
      await submit({ type: 'set_permission_mode', mode: 'default' });
      await checkPlan({ type: 'set_plan_mode', enabled: true }, true);
      // Synthetic replay row, no provider call or genuine user conversation.
      recovery.observe({
        type: 'side_chat_event',
        side_id: id,
        event_json: JSON.stringify({ type: 'text_delta', text: 'cold restart marker' }),
      });
      recovery.clear();
      assert.equal((await store().load()).size, 1);
      writeFileSync(join(root, 'expected-id'), id);
      const folder = join(root, 'saved', readdirSync(join(root, 'saved'))[0]!);
      const blob = readFileSync(join(folder, readdirSync(folder)[0]!));
      assert.ok(!blob.includes('cold restart marker'));
    } else {
      id = readFileSync(join(root, 'expected-id'), 'utf8');
      await recovery.resumeSaved(
        (cmd) => client!.sendCommand(cmd),
        () => {
          throw Error('restore failed');
        },
      );
      const snapshot = await until(() => events.find((e) => e.type === 'side_chat_snapshot'));
      assert.ok(
        snapshot.type === 'side_chat_snapshot' &&
          snapshot.side_id === id &&
          snapshot.events_json.some((row) => row.includes('cold restart marker')),
      );
      assert.ok(
        !events.some((e) => e.type === 'side_chat_event' && JSON.parse(e.event_json).type === 'turn_started'),
      );
      await checkPlan({ type: 'get_conversation_controls' }, true);
      await checkPlan({ type: 'set_plan_mode', enabled: false }, false);
      recovery.requestEnd(id);
      client.sendCommand({ type: 'side_chat_end', side_id: id });
      await until(() => events.find((e) => e.type === 'side_chat_ended'));
      assert.equal((await store().load()).size, 0);
    }
    console.log('phase', phase, 'pid', p.pid, 'OK');
  } finally {
    recovery.clear();
    client?.close();
    if (p.exitCode === null && p.signalCode === null) {
      p.kill('SIGTERM');
      await new Promise((resolve) => p.once('exit', resolve));
    }
  }
}
app
  .whenReady()
  .then(async () => {
    assert.equal(safeStorage.isEncryptionAvailable(), true);
    console.log('Electron host', process.pid);
    await run(Number(process.env.SIDE_TEST_PHASE));
    app.exit(0);
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
