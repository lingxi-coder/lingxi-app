import type {LiveKitConfig} from './livekitRoom.js';
import type { Server } from 'node:http';
import type { TeamConnector } from '../../electron/src/main/teams/connector.js';
import type { NativeAudioManager } from '../../electron/src/main/audio/nativeAudioManager.js';
import { roomRecognizer } from '../../electron/src/main/teams/roomHost.js';
import type { TeamVoiceProvider, Member } from './roomContracts.js';
import { readReplySettings } from '../../electron/src/main/teams/callReply.js';
import { installVoiceRelay, type ForwardedProvider } from './hostRelay.js';
import { installTeamBridge } from './teamBridge.js';
import { redeemRoomTicket, roomSeats, watchRoomAuthority } from '../../firebase/src/voice-rooms.mjs';

export type { TeamVoiceProvider } from './roomContracts.js';
/** Trusted service entry point. The operator supplies only the local
 * recognizer and the session-bound owner of an active Bot deployment. */
export function installHostedTeamBridge(
  server: Server,
  options: Omit<Parameters<typeof installFirebaseBridge>[1], 'provider'> & {
    recognizer: Pick<NativeAudioManager, 'recognizeBotSegment'>;
    host(team: string, conversation: string): Pick<TeamConnector, 'roomProvider'>;
  },
) {
  const recognize = roomRecognizer(options.recognizer);
  return installFirebaseBridge(server, {
    ...options,
    provider: (team, conversation) => options.host(team, conversation).roomProvider(team, conversation, recognize),
  });
}

/** The room shard and host ingress have separate WSS listeners. Bind each
 * to the trusted TLS terminator for this shard before advertising the URLs. */
export function installForwardedTeamBridge(
  server: Server,
  options: Omit<Parameters<typeof installFirebaseBridge>[1], 'provider'> & {
    hostServer: Server;
    hostPath: string;
    recognizer: Pick<NativeAudioManager, 'recognizeBotSegment'>;
  },
) {
  if (options.hostServer === server) throw Error('Separate host listener required');
  const relay = installVoiceRelay(options.hostServer, { path: options.hostPath, db: options.db });
  const recognize = roomRecognizer(options.recognizer);
  try {
    const close = installFirebaseBridge(server, {
      ...options,
      provider: (team, conversation) => relay.provider(team, conversation, recognize),
    });
    return () => {
      relay.close();
      return close();
    };
  } catch (error) {
    relay.close();
    throw error;
  }
}

/** The service owner supplies the existing authenticated host's speech and
 * permit adapters. Clients cannot select credentials, models or approval rules. */
export function installFirebaseBridge(
  server: Server,
  options: {
    db: Parameters<typeof redeemRoomTicket>[0];
    livekit: LiveKitConfig;
    path: string;
    origins: readonly string[];
    provider(team: string, conversation: string): TeamVoiceProvider | ForwardedProvider;
  },
) {
  return installTeamBridge(server, {
    livekit: options.livekit,
    path: options.path,
    origins: options.origins,
    redeem: (ticket) => redeemRoomTicket(options.db, ticket),
    reserve: roomSeats(options.db),
    watch: (scope, changed, lost) => {
      const source = options.provider(scope.teamId, scope.conversationId);
      const candidate = (bot: string, member: Member) => {
        if ('remoteCandidate' in source) return source.remoteCandidate(bot, member);
        const owner = source.binding(bot, member);
        if (!owner?.eligible) return;
        try {
          return {
            settings: readReplySettings(source.store, owner.instanceId),
            decision: owner.decision,
            eligible: true,
          };
        } catch {
          return;
        }
      };
      return watchRoomAuthority(options.db, scope, source, changed, lost, candidate);
    },
  });
}
