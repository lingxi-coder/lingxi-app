import assert from 'node:assert/strict';
import { maintainVoiceHost } from '../../../electron/src/main/teams/roomForward.ts';
import { publishedRoomVoice } from '../../../electron/src/main/teams/roomHost.ts';
import { teamVoiceWave } from '../../../electron/src/main/teams/replyVoice.ts';
import { defaultAutoReply } from '../../../electron/src/main/bots/store.ts';
export function connectTestHost({ emit, connect, review, shutdown }) {
  let approve = true,
    release,
    stop,
    wire;
  return (msg) => {
    if (msg.action === 'ticket') {
      release(msg.grant);
      return;
    }
    if (msg.action === 'stall') {
      wire.pause();
      emit('paused');
      setTimeout(() => {
        wire.resume();
        emit('resumed');
      }, 1800);
      return;
    }
    if (msg.action === 'drop') {
      wire?.terminate();
      return;
    }
    if (msg.action === 'policy') {
      approve = msg.allow;
      emit('updated');
      return;
    }
    if (msg.action === 'stop') {
      stop?.();
      shutdown();
      return;
    }
    if (msg.action !== 'start') throw Error('unknown fixture command');
    const route = msg.route;
    stop = maintainVoiceHost(route, {
      current: () => true,
      register: () =>
        new Promise((resolve) => {
          release = resolve;
          emit('register');
        }),
      connect: (url) => {
        wire = connect(url, msg.port);
        wire.on('message', (bytes) => {
          const frame = JSON.parse(bytes.toString());
          emit(frame.type);
        });
        return wire;
      },
      provider: () =>
        publishedRoomVoice(
          {
            store: {
              get: () => ({ autoReply: { ...defaultAutoReply(), keywords: ['schedule'], approval: 'always' } }),
            },
            resolve: () => ({
              owner: route.ownerUid,
              instanceId: 'local',
              generation: 1,
              revision: 1,
              deployment: route.deploymentId,
            }),
            subscribe: () => () => {},
            async draft(_bot, _speaker, text) {
              assert.equal(text, 'schedule a review');
              emit('draft');
              return 'Simulated proposal';
            },
            async review(_bot, text, signal) {
              assert.equal(text, 'Simulated proposal');
              if (review) return review(text, signal, approve);
              emit('review');
              if (approve === 'wait')
                return await new Promise((resolve) =>
                  signal.addEventListener(
                    'abort',
                    () => {
                      emit('cancelled');
                      resolve(false);
                    },
                    { once: true },
                  ),
                );
              return approve;
            },
            voice: {
              preference: () => ({ preset: 'local', mode: 'voice' }),
              async synthesize() {
                emit('synthesize');
                return teamVoiceWave(Buffer.alloc(24000, 4).toString('base64'), 16000);
              },
            },
          },
          async () => {
            throw Error('No PCM accepted');
          },
        ),
    });
  };
}
