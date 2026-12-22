import WebSocket from 'ws';

/** Only the trusted Teams API returns this endpoint. Never follow a redirect
 * with a room admission or set the origin from an IPC request. */
export function openTeamMedia(address: string) {
  const url = new URL(address);
  if (url.protocol !== 'wss:' || url.username || url.password || url.hash || url.search) throw Error('INVALID_INPUT');
  return new WebSocket(url, {
    origin: 'https://desktop.lingxi.invalid',
    perMessageDeflate: false,
    followRedirects: false,
    handshakeTimeout: 10000,
    maxPayload: 65536,
  });
}
