import type { DesktopTeamsApi, RoomMedia } from '../../../../../packages/teams/index';
import type { TeamSocket } from '../../../../../packages/teams/team-call';

/** A room-only IPC stream. A session handle comes from the authenticated join
 * response. There is deliberately no renderer-controlled URL. */
export function desktopRoomSocket(
  desktop: Pick<DesktopTeamsApi, 'roomMedia' | 'onRoomFrame'>,
  uid: string,
  handle: string,
): TeamSocket {
  let state: number = WebSocket.CONNECTING,
    queued = 0;
  const channel = crypto.randomUUID();
  const command = (action: RoomMedia['action'], data?: string | ArrayBuffer) => {
    const size = typeof data === 'string' ? data.length : (data?.byteLength ?? 0);
    queued += size;
    void desktop
      .roomMedia(uid, { action, data, handle, channel })
      .catch(() => {
        if (state === WebSocket.CLOSED) return;
        if (action !== 'close') command('close');
        finish();
      })
      .finally(() => {
        queued -= size;
      });
  };
  const wire: TeamSocket = {
    binaryType: 'arraybuffer',
    get readyState() {
      return state;
    },
    get bufferedAmount() {
      return queued;
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data) {
      if (state !== WebSocket.OPEN || !(typeof data === 'string' || data instanceof ArrayBuffer))
        throw Error('CALL_NOT_ADMITTED');
      command('send', data);
    },
    close() {
      if (state >= WebSocket.CLOSING) return;
      state = WebSocket.CLOSING;
      command('close');
    },
  };
  function finish() {
    if (state === WebSocket.CLOSED) return;
    state = WebSocket.CLOSED;
    off();
    wire.onclose?.call(wire as WebSocket, new CloseEvent('close'));
  }
  const off = desktop.onRoomFrame((event) => {
    if (event.channel !== channel) return;
    if (event.type === 'close') {
      finish();
      return;
    }
    if (event.type === 'open' && state === WebSocket.CONNECTING) {
      state = WebSocket.OPEN;
      wire.onopen?.call(wire as WebSocket, new Event('open'));
    }
    if (event.type === 'data' && state === WebSocket.OPEN) {
      wire.onmessage?.call(wire as WebSocket, new MessageEvent('message', { data: event.data }));
    }
  });
  command('open');
  return wire;
}
