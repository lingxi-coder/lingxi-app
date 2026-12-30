import { BridgeClient } from '../src/client.js';
import type { Frame } from '../src/protocol.js';

export function wire(reply?: unknown) {
  const client = new BridgeClient();
  const internal = client as unknown as {
    ws: unknown; onMessage(data: Buffer): void; onClose(code: number, reason: string): void;
    pendingResponses: Map<number, unknown>;
  };
  let sent: Extract<Frame, { type: 'request' }> | undefined;
  internal.ws = { readyState: 1, send(value: string) {
    sent = JSON.parse(value);
    if (reply !== undefined) internal.onMessage(Buffer.from(JSON.stringify({
      type: 'response', payload: { id: sent!.payload.id, result: reply },
    })));
  } };
  return { client, internal, sent: () => sent };
}
