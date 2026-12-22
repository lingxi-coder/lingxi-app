import { randomUUID } from 'node:crypto';
import { openTeamMedia } from '@lingxi/bridge-client';
import type { RoomFrame, RoomMedia, VoiceResponse } from '../../../../../packages/teams/index.js';

type Link = ReturnType<typeof openTeamMedia>;
type Session = {
  current(): boolean;
  uid: string;
  windowId: number;
  address: string;
  ticket: string;
  socket?: Link;
  channel?: string;
  timer?: ReturnType<typeof setTimeout>;
  recovery?: string;
  joined: boolean;
  started: boolean;
};
function denied(): never {
  throw Error('CALL_NOT_ADMITTED');
}

/** Electron's main renderer has connect-src 'none'. Keep admission, endpoint
 * selection and the bounded WSS stream in main. Only the originating top-level
 * window may send typed room frames using its private session handle. */
export class DesktopRoomMedia {
  private readonly sessions = new Map<string, Session>();
  constructor(private readonly connect = openTeamMedia) {}
  issue(windowId: number, uid: string, result: VoiceResponse, current: () => boolean): VoiceResponse {
    if (!current()) denied();
    if (!('ticket' in result)) return result;
    if (!/^[-_A-Za-z0-9]{43}$/.test(result.ticket) || new URL(result.url).protocol !== 'wss:') denied();
    if ([...this.sessions.values()].filter((item) => item.windowId === windowId).length >= 4) denied();
    const handle = randomUUID();
    const item: Session = {
      current,
      uid,
      windowId,
      address: result.url,
      ticket: result.ticket,
      joined: false,
      started: false,
    };
    this.sessions.set(handle, item);
    item.timer = setTimeout(() => this.remove(handle), 30000);
    item.timer.unref();
    return { ticket: handle, url: result.url };
  }
  private remove(handle: string) {
    const item = this.sessions.get(handle);
    if (!item) return;
    this.sessions.delete(handle);
    clearTimeout(item.timer);
    item.socket?.terminate();
  }
  reconcile() {
    for (const [handle, item] of this.sessions) {
      if (item.current()) continue;
      // A stale login cannot send more speech. The original renderer may
      // still acknowledge teardown using its one-way receipt capability.
      if (item.socket) item.socket.terminate();
      else if (!item.recovery) this.remove(handle);
    }
  }
  clear(windowId?: number) {
    for (const [handle, item] of this.sessions)
      if (windowId === undefined || item.windowId === windowId) this.remove(handle);
  }
  handle(windowId: number, uid: string, command: RoomMedia, emit: (value: RoomFrame) => void) {
    const item = this.sessions.get(command?.handle);
    if (
      !item ||
      item.windowId !== windowId ||
      item.uid !== uid ||
      typeof command.channel !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(command.channel)
    )
      denied();
    const { handle, channel } = command;
    if (command.action === 'open') {
      if (item.socket || (item.started && !item.recovery) || (!item.started && !item.current())) denied();
      const socket = this.connect(item.address);
      const recovery = item.started;
      item.socket = socket;
      item.channel = channel;
      item.started = true;
      item.joined = false;
      clearTimeout(item.timer);
      const send = (frame: RoomFrame) => {
        if (item.socket !== socket || this.sessions.get(handle) !== item) return;
        try {
          emit(frame);
        } catch {
          this.remove(handle);
        }
      };
      socket.on('open', () => send({ channel, type: 'open' }));
      socket.on('error', () => socket.terminate());
      socket.on('message', (raw, binary) => {
        if (item.socket !== socket || !item.joined || !Buffer.isBuffer(raw) || (!recovery && !item.current()))
          return socket.terminate();
        if (binary) {
          if (raw.length !== 1920 || recovery) return socket.terminate();
          send({ channel, type: 'data', data: Uint8Array.from(raw).buffer });
          return;
        }
        try {
          const text = raw.toString('utf8');
          const message = JSON.parse(text);
          if (message.type === 'ready' && !recovery) item.recovery = message.proof;
          if (message.type === 'ended') item.recovery = undefined;
          send({ channel, type: 'data', data: text });
        } catch {
          socket.terminate();
        }
      });
      socket.on('close', () => {
        if (item.socket !== socket) return;
        send({ channel, type: 'close' });
        item.socket = undefined;
        if (!item.recovery) this.remove(handle);
        else {
          item.timer = setTimeout(() => this.remove(handle), 120000);
          item.timer.unref();
        }
      });
      return;
    }
    const socket = item.socket;
    if (!socket || item.channel !== channel) denied();
    if (command.action === 'close') {
      socket.close();
      return;
    }
    if (command.action !== 'send' || socket.readyState !== 1 || socket.bufferedAmount > 32000) denied();
    const { data } = command;
    if (data instanceof ArrayBuffer) {
      if (!item.joined || !item.current() || data.byteLength !== 640) denied();
      socket.send(Buffer.from(data));
      return;
    }
    if (typeof data !== 'string' || data.length > 2048) denied();
    const packet = JSON.parse(data);
    if (!item.current() && packet.action !== 'finish') denied();
    if (!item.joined) {
      if (item.recovery) {
        if (
          packet.action !== 'finish' ||
          packet.proof !== item.recovery ||
          packet.captureClosed !== true ||
          packet.playbackClosed !== true
        )
          denied();
      } else {
        if (packet.action !== 'join' || packet.ticket !== handle) denied();
        packet.ticket = item.ticket;
        item.ticket = '';
      }
      item.joined = true;
    } else if (
      ![
        'take',
        'transfer',
        'decline',
        'activate',
        'beat',
        'mute',
        'interrupt',
        'consent',
        'invite',
        'remove',
        'stop',
        'released',
      ].includes(packet.action)
    )
      denied();
    socket.send(JSON.stringify(packet));
  }
}
