import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { createRequire } from 'node:module';
import { NativeAudioManager } from '../../electron/src/main/audio/nativeAudioManager.js';
import { audioConfigurationDefaults } from '../../electron/src/shared/generatedAudioConfiguration.js';
import { offlineVoiceModelById } from '../../electron/src/shared/voiceModelCatalog.js';
import { installForwardedTeamBridge } from './firebaseBridge.js';
import { NativeRoomMixer, samples } from './roomMixer.js';

const fromFirebase = createRequire(new URL('../../firebase/package.json', import.meta.url));
const { initializeApp, deleteApp } = fromFirebase('firebase-admin/app');
const { getFirestore } = fromFirebase('firebase-admin/firestore');

export function serviceConfig(env: NodeJS.ProcessEnv) {
  const get = (key: string) => {
    const v = env[key]?.trim();
    if (!v) throw Error('Missing ' + key);
    return v;
  };
  const port = (key: string) => {
    const v = get(key);
    if (!/^(0|[1-9][0-9]{0,4})$/.test(v) || Number(v) > 65535) throw Error('Invalid ' + key);
    return Number(v);
  };
  const local = (key: string, directory = false) => {
    const v = get(key);
    if (!isAbsolute(v) || !(directory ? statSync(v).isDirectory() : statSync(v).isFile()))
      throw Error('Invalid ' + key);
    accessSync(v, constants.X_OK);
    return v;
  };
  const projectId = get('GCLOUD_PROJECT');
  const emulator = env.FIRESTORE_EMULATOR_HOST;
  if (
    emulator !== undefined
      ? !/^127\.0\.0\.1:\d+$/.test(emulator) || !projectId.startsWith('demo-')
      : projectId.startsWith('demo-')
  )
    throw Error('Invalid emulator configuration');
  const roomPort = port('LINGXI_ROOM_PORT'),
    hostPort = port('LINGXI_HOST_PORT');
  if (roomPort && roomPort === hostPort) throw Error('Separate listeners required');
  const origins = get('LINGXI_ROOM_WEB_ORIGINS')
    .split(',')
    .map((item) => item.trim());
  for (const origin of origins) {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.origin !== origin || origin.includes('*')) throw Error('Invalid origin');
  }
  origins.push('https://desktop.lingxi.invalid', 'https://ios.lingxi.invalid', 'https://android.lingxi.invalid');
  const model = offlineVoiceModelById(get('LINGXI_ROOM_ASR_MODEL'));
  if (model?.kind !== 'stt' || model.sampleRateHz !== 16000) throw Error('Invalid offline recognizer');
  return {
    projectId,
    roomPort,
    hostPort,
    origins,
    model,
    mixer: local('LINGXI_ROOM_MIXER'),
    helper: local('LINGXI_AUDIO_HELPER_BIN'),
    data: local('LINGXI_ROOM_DATA', true),
  };
}

function listener() {
  return createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
}

async function listen(server: Server, port: number) {
  // The external WSS addresses terminate on the operator's TLS reverse proxy.
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Invalid listener');
  return address.port;
}

async function stopHttp(server: Server) {
  if (!server.listening) return;
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeAllConnections();
  await closed;
}

// The service never accepts a model, account, path or callback URL from a participant.
// Both native processes are local and must already be provisioned by the operator.
export async function startService() {
  const config = serviceConfig(process.env);
  const preferences = audioConfigurationDefaults();
  preferences.recognition.source = 'offline';
  preferences.recognition.offlineModelId = config.model.id;
  preferences.language = config.model.languages[0]!;
  const recognizer = new NativeAudioManager({
    isPackaged: false,
    resourcesPath: config.data,
    userDataPath: config.data,
    helperPath: config.helper,
    getAudioConfiguration: () => preferences,
    diagnostics: { add() {} }, // Native failures may contain sensitive fragments.
  });
  const server = listener(),
    hostServer = listener();
  let app: ReturnType<typeof initializeApp> | undefined;
  let close: ReturnType<typeof installForwardedTeamBridge> | undefined;
  let stopped: Promise<void> | undefined;
  const stop = () =>
    (stopped ??= (async () => {
      try {
        await Promise.all([close?.(), stopHttp(server), stopHttp(hostServer)]);
      } finally {
        await recognizer.dispose();
        if (app) await deleteApp(app);
      }
    })());
  try {
    const probe = new NativeRoomMixer(config.mixer);
    try {
      const [test] = await probe.mix([new Int16Array(samples).fill(1)], new Int16Array(samples).fill(2));
      if (!test?.every((x) => x === 2)) throw Error('Mixer probe failed');
    } finally {
      probe.close();
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        recognizer.request({ type: 'list_models' }),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(Error('Recognizer timeout')), 10000);
        }),
      ]);
      if (
        response.type !== 'models' ||
        !response.models.some((m) => m.modelId === config.model.id && m.state.type === 'ready')
      )
        throw Error('Room recognizer not ready');
    } finally {
      clearTimeout(timeout);
    }
    app = initializeApp({ projectId: config.projectId }, 'lingxi-voice-rooms');
    close = installForwardedTeamBridge(server, {
      db: getFirestore(app),
      mixer: config.mixer,
      path: '/voice',
      hostServer,
      hostPath: '/bots',
      origins: config.origins,
      recognizer,
    });
    const hostPort = await listen(hostServer, config.hostPort);
    const roomPort = await listen(server, config.roomPort);
    return { roomPort, hostPort, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
