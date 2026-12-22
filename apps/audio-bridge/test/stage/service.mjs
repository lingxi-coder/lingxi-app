// No production credentials or external ASR. Run the production voice entry
// with a local recognizer fixture. PCM is processed by the selected real mixer.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { defaultNativeAudioSnapshot } from '../../../electron/src/shared/nativeAudio.ts';
import { origin, projectId } from './client.mjs';

const { WebSocket, WebSocketServer } = createRequire(
  new URL('../../../../packages/bridge-client/package.json', import.meta.url),
)('ws');

export async function startRooms(stage) {
  const data = stage.directory;
  const helper = join(data, 'recognizer.mjs');
  const counter = join(data, 'recognitions');
  const models = [{ modelId: 'sherpa.zipformer-zh-14m-mobile', state: { type: 'ready' } }];
  const snapshot = { ...defaultNativeAudioSnapshot(), models };
  writeFileSync(counter, '', { mode: 0o600 });
  writeFileSync(
    helper,
    `#!/usr/bin/env node
import assert from 'node:assert/strict';
import {appendFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
assert.equal(process.env.FIRESTORE_EMULATOR_HOST,undefined);
const snapshot=${JSON.stringify(snapshot)};
createInterface({input:process.stdin}).on('line',line=>{
  const {id,command}=JSON.parse(line);
  let result;
  if(command.type==='list_models') result={type:'models',snapshot,models:snapshot.models};
  else {
    assert.equal(command.type,'bot_transcribe');
    assert.equal(command.modelId,snapshot.models[0].modelId);
    const audio=Buffer.from(command.pcm,'base64');
    assert(audio.length > 0 && audio.some(n=>n));
    audio.fill(0);
    appendFileSync(${JSON.stringify(counter)},'1');
    result={type:'listening_finished',snapshot,transcript:{text:'schedule a review'}};
  }
  console.log(JSON.stringify({id,type:'response',result}));
});
`,
    { mode: 0o700 },
  );
  const child = spawn(
    process.execPath,
    ['--import', '../../packages/bridge-client/node_modules/tsx/dist/loader.mjs', 'src/run.ts'],
    {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      env: {
        PATH: process.env.PATH,
        HOME: data,
        TMPDIR: data,
        GCLOUD_PROJECT: projectId,
        FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST,
        GCE_METADATA_HOST: '127.0.0.1:9',
        LINGXI_ROOM_WEB_ORIGINS: origin,
        LINGXI_AUDIO_HELPER_BIN: helper,
        LINGXI_ROOM_DATA: data,
        LINGXI_ROOM_ASR_MODEL: models[0].modelId,
        LINGXI_ROOM_MIXER: process.env.LINGXI_TEST_MIXER,
        LINGXI_ROOM_PORT: '0',
        LINGXI_HOST_PORT: '0',
      },
    },
  );
  child.stderr.resume();
  const done = once(child, 'exit');
  const output = createInterface({ input: child.stdout });
  let timer;
  try {
    const first = await Promise.race([
      once(output, 'line'),
      done.then(() => {
        throw Error('Voice process exited');
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Voice startup timeout')), 16000);
      }),
    ]);
    const { ready, roomPort, hostPort } = JSON.parse(first[0]);
    assert(ready && roomPort && hostPort && roomPort !== hostPort);
    console.log('STANDALONE_VOICE_READY');
    return {
      roomPort,
      hostPort,
      recognized: () => readFileSync(counter).length,
      async close() {
        child.kill('SIGTERM');
        const kill = setTimeout(() => child.kill('SIGKILL'), 15000);
        try {
          const [code] = await done;
          assert.equal(code, 0);
        } finally {
          clearTimeout(kill);
          rmSync(helper, { force: true });
        }
      },
    };
  } catch (e) {
    child.kill('SIGKILL');
    await done.catch(() => {});
    rmSync(helper, { force: true });
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// Native simulator entry points intentionally have no account data. Translate
// only their single-use fixture identifiers into short-lived Teams API tickets
// at the private test boundary. No mock identity reaches the room service.
export function attachNativeIngress(server, stage, cert, room) {
  const devices = new Map([
    ['A'.repeat(43), ['Alice', 'Desktop']],
    ['iOS', ['iOS', 'iOS']],
    ['Android', ['Android', 'Android']],
  ]);
  const serviceURL = 'wss://' + stage.local('voice') + '/voice';
  const wsServer = new WebSocketServer({ server, path: '/voice', maxPayload: 4096, perMessageDeflate: false });
  wsServer.on('connection', (client, req) => {
    let roomSocket;
    const close = () => {
      client.terminate();
      roomSocket?.terminate();
    };
    client.on('error', close);
    client.on('close', () => roomSocket?.terminate());
    client.once('message', async (bytes, binary) => {
      try {
        assert(!binary);
        const command = JSON.parse(bytes.toString());
        const source = req.headers.origin;
        assert(
          ['https://desktop.lingxi.invalid', 'https://ios.lingxi.invalid', 'https://android.lingxi.invalid'].includes(
            source,
          ),
        );
        if (command.action === 'join') {
          const device = devices.get(command.ticket);
          assert(
            device &&
              command.platform === device[1] &&
              source === 'https://' + device[1].toLowerCase() + '.lingxi.invalid',
          );
          devices.delete(command.ticket);
          const grant = await stage.call(device[0], room);
          assert.equal(grant.url, serviceURL);
          command.ticket = grant.ticket;
          console.log('API_ADMITTED', device[1]);
        } else assert(command.action === 'finish');
        if (client.readyState !== 1) return;
        roomSocket = new WebSocket(serviceURL, {
          origin: source,
          ca: cert,
          perMessageDeflate: false,
          maxPayload: 262144,
        });
        roomSocket.on('error', close);
        roomSocket.on('close', () => client.close());
        roomSocket.on('open', () => {
          roomSocket.send(JSON.stringify(command));
          client.on('message', (data, isBinary) => {
            if (roomSocket.readyState !== 1 || roomSocket.bufferedAmount > 192000) return close();
            roomSocket.send(data, { binary: isBinary });
          });
        });
        roomSocket.on('message', (data, isBinary) => {
          if (client.readyState !== 1 || client.bufferedAmount > 192000) return close();
          client.send(data, { binary: isBinary });
        });
      } catch {
        console.error('Native admission rejected');
        close();
      }
    });
  });
  return () => {
    for (const client of wsServer.clients) client.terminate();
    wsServer.close();
  };
}
