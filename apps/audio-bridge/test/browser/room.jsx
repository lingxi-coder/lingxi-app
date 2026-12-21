// Browser-only fixture. All sound comes from a synthetic oscillator.
import { desktopRoomSocket } from '../../../electron/src/renderer/bridge/roomMedia';
import { createRoot } from 'react-dom/client';
import '../../../../packages/teams/team-call.css';
import { TeamCallButton } from '../../../../packages/teams/TeamCallButton';
import { registerTeamsCatalog } from '../../../../packages/teams/i18n';
import { text } from '../../../../packages/teams/i18n/en.generated';
registerTeamsCatalog('en', text);
const capture = new EventTarget();
let context, stream, osc, volume;
window.simulation = { closed: 0 };
const sim = window.simulation;
Object.defineProperty(navigator, 'mediaDevices', { value: capture });
capture.getUserMedia = async () => {
  if (sim.refuse) throw Error('simulated');
  context = new AudioContext({ sampleRate: 16000 });
  await context.resume();
  const target = context.createMediaStreamDestination();
  stream = target.stream;
  const track = stream.getAudioTracks()[0];
  track.getSettings = () => ({ echoCancellation: true });
  sim.track = track;
  const stop = track.stop.bind(track);
  track.stop = () => {
    if (track.readyState === 'live') sim.closed++;
    stop();
    context.close();
  };
  osc = context.createOscillator();
  volume = context.createGain();
  volume.gain.value = 0;
  osc.frequency.value = 440;
  osc.connect(volume).connect(target);
  osc.start();
  sim.say = () => {
    volume.gain.value = 0.2;
    setTimeout(() => (volume.gain.value = 0), 450);
  };
  return stream;
};

const identity = location.search.slice(1);
const api = {
  teamVoice: async (request) =>
    request.action === 'capabilities' ? { rooms: true } : { url: 'wss://test.invalid/voice', ticket: identity },
};
if (identity === 'Alice' && window.lingxi?.teams) {
  const teams = window.lingxi.teams;
  api.teamVoice = (request) => teams.teamVoice(identity, request);
  api.roomSocket = (ticket) => desktopRoomSocket(teams, identity, ticket);
} else if (identity === 'Alice') {
  const callbacks = new Set();
  window.dispatchFrame = (frame) => {
    if (typeof frame.pcm === 'string') {
      frame.data = Uint8Array.from(atob(frame.pcm), (c) => c.charCodeAt(0)).buffer;
      delete frame.pcm;
    }
    callbacks.forEach((fn) => fn(frame));
  };
  const ipc = {
    onRoomFrame: (cb) => {
      callbacks.add(cb);
      return () => callbacks.delete(cb);
    },
    roomMedia: (uid, cmd) => {
      if (cmd.data instanceof ArrayBuffer) {
        cmd.pcm = btoa(String.fromCharCode(...new Uint8Array(cmd.data)));
        delete cmd.data;
      }
      return window.callMedia(cmd);
    },
  };
  api.teamVoice = async (r) => (r.action === 'capabilities' ? { rooms: true } : window.joinDesktop());
  api.roomSocket = (ticket) => desktopRoomSocket(ipc, identity, ticket);
}
const NativeSocket = WebSocket;
window.WebSocket = class extends NativeSocket {
  constructor(url) {
    if (url !== 'wss://test.invalid/voice') throw Error();
    super('ws://' + location.host + '/voice');
    sim.socket = this;
  }
};
createRoot(document.querySelector('#root')).render(
  <TeamCallButton
    api={api}
    locale="en"
    scope={{ teamId: 'team_0001', conversationId: 'channel_6', generation: 1 }}
    title="Call fixture"
  />,
);
