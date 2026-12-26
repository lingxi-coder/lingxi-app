import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { SessionRuntimeManager } from '../src/main/sessionRuntimeManager.js';

test('chat recording checks the destination after hydration and journals only the caption', async () => {
  const ref = { projectPath: '/fixture', sessionId: randomUUID() };
  const manager = new SessionRuntimeManager({ launchConfig: () => ({ workspace: ref.projectPath, trusted: true }) });
  try {
    const runtime = await manager.ensure(ref, false) as any;
    const commands: unknown[] = [];
    const journal: unknown[] = [];
    runtime.requireClient = () => ({ sendCommand: (value: unknown) => commands.push(value) });
    runtime.journalPrompt = (...args: unknown[]) => journal.push(args);
    runtime.cachedAudioSessionContext = { sessionId: ref.sessionId, profileId: 'p', accountScope: 'a' };
    runtime.selectedModelReference = 'p/glm-4-voice';
    const recording = { ...runtime.cachedAudioSessionContext, model: 'glm-4-voice', question: 'what?', wav: new Uint8Array([1, 2, 3]) };
    const send = (changes = {}) => runtime.sendPreparedPrompt('audio · what?', [], 17, undefined, undefined,
      { requireIdleFor: 'audio', recording: { ...recording, ...changes } });
    for (const change of [{ model: 'gpt-audio' }, { profileId: 'other' }, { accountScope: 'other' }, { sessionId: 'other' }]) {
      assert.throws(() => send(change), /destination changed/);
    }
    runtime.cachedAudioSessionContext.sessionId = 'stale';
    assert.throws(() => send(), /destination changed/);
    runtime.cachedAudioSessionContext.sessionId = ref.sessionId;
    assert.deepEqual(commands, []);
    assert.deepEqual(journal, []);
    send();
    assert.deepEqual(commands, [{ type: 'send_audio_prompt', session_id: ref.sessionId,
      profile_id: 'p', model: 'glm-4-voice', turn_id: 17, text: 'what?', wav_base64: 'AQID' }]);
    assert.deepEqual(journal, [['audio · what?', [], 17, undefined, undefined]]);
    assert.throws(() => send(), /turn is running/);
    assert.equal(commands.length, 1);
    runtime.activeTurn = false;
  } finally {
    await manager.dispose();
  }
});

test('local bridge rejects stale audio before an inference request', {
  skip: !process.env.LINGXI_BRIDGE_SERVER_BIN || process.platform !== 'darwin', timeout: 45_000,
}, async t => {
  const { mkdtemp, mkdir, rm, realpath, copyFile, writeFile, symlink } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { existsSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { SessionRuntime } = await import('../src/main/bridge.js');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'audio-bridge-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectPath = join(root, 'project');
  const configHome = join(root, 'fixture');
  await mkdir(projectPath);
  await mkdir(configHome, { mode: 0o700 });
  // The signed sidecar resolves GStreamer relative to Resources/bin. Keep
  // that layout in the fixture without copying any real credential client.
  const source = process.env.LINGXI_BRIDGE_SERVER_BIN!;
  const libraries = join(dirname(source), '../../Frameworks/GStreamerLibraries');
  const bundled = existsSync(libraries);
  const resources = bundled ? join(root, 'Resources') : root;
  const bin = bundled ? join(resources, 'bin') : root;
  if (bundled) {
    await mkdir(join(root, 'Frameworks'));
    await symlink(await realpath(libraries), join(root, 'Frameworks/GStreamerLibraries'), 'dir');
    await mkdir(bin, { recursive: true });
  }
  const serverBin = join(bin, 'bridge-server');
  await copyFile(source, serverBin);
  const broker = join(resources, 'credential-broker', 'bin');
  await mkdir(broker, { recursive: true });
  await writeFile(join(broker, 'lingxi-credential-client'), `#!/bin/sh
cat >/dev/null
printf '%s' '{"ok":true,"protocol_version":1,"accounts":[],"present":false}'
`, { mode: 0o700 });
  const sessionId = randomUUID();
  const runtime = new SessionRuntime({
    serverBin, bridgeRoot: join(root, 'bridge'),
    projectPath, sessionId, lockfileTimeoutMs: 20_000,
    launchConfig: () => ({ workspace: projectPath, configHome, sessionId, trusted: true }),
  });
  try {
    await runtime.start();
    const client = (runtime as any).requireClient();
    const received: unknown[] = [];
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('missing audio rejection')), 5000);
      client.on('event', (event: {type: string; turn_id?: number; is_error?: boolean}) => {
        received.push(event);
        if (event.type === 'slash_command_result' && event.turn_id === 917 && event.is_error) {
          clearTimeout(timeout);
          resolve();
        }
      });
      client.sendCommand({type: 'send_audio_prompt', session_id: randomUUID(), profile_id: 'fixture',
        model: 'glm-4-voice', turn_id: 917, text: '', wav_base64: 'UklGRg==' });
    });
    assert.match(JSON.stringify(received), /stale audio destination/);
    assert.doesNotMatch(JSON.stringify(received), /UklGRg==|turn_started/);
    const op = randomUUID();
    const terminal = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timeout = setTimeout(() => { unsubscribe(); reject(new Error('missing realtime rejection')); }, 10000);
      const unsubscribe = runtime.onRealtimeAudioEvent(raw => {
        const event = JSON.parse(raw);
        if (event.operationId !== op) return;
        clearTimeout(timeout);
        unsubscribe();
        resolve(event);
      });
      runtime.startRealtimeAudio(JSON.stringify({
        kind: 'realtime', interaction: 'isolated', operationId: op,
        cloud: { binding: 'explicit_profile', profileId: 'nonexistent-' + op, modelId: 'glm-realtime' },
      }));
    });
    assert.equal(terminal.type, 'error');
    assert.equal(terminal.sessionId, sessionId);
    assert.doesNotMatch(JSON.stringify(received), /audio_delta|session_ready|turn_started/);
  } finally {
    await runtime.dispose();
  }
});
