import { ToolRequestFence } from './toolRequestFence.js';
import type { SessionRuntime } from './bridge.js';
import type { ClientCommand, ClientEvent } from '@lingxi/bridge-client';
import { AGENT_RESULT_BYTES, AgentDataError, parseAgentCall, type AgentDataCall } from './teams/agentData.js';

/** The signed-in owner's data plane. The host supplies the runtime identity, never the request. */
export interface DesktopDataHost {
  agent(call: AgentDataCall, signal: AbortSignal, runtime?: SessionRuntime): Promise<unknown>;
}

const MAX_PENDING = 8;

/** The error code a failure reports to the Agent: the Data API's or provider host's code, never a message from inside them. */
function code(error: unknown): string {
  if (error instanceof AgentDataError) return error.code;
  const value = (error as { code?: unknown })?.code;
  if (typeof value === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/u.test(value)) return value;
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{1,63}$/u.test(error.message)) return error.message;
  return 'DATA_UNAVAILABLE';
}

/**
 * Data tool calls of one authenticated runtime connection. Request IDs are scoped to the connection; a duplicate is
 * ignored, a late reply is never reattached, and teardown abandons every call (a write the Data API already applied stays applied
 * and is reported to nobody: the tool tells the Agent to read before writing again).
 */
export class DataToolBridge {
  private readonly pending = new Map<string, AbortController>();
  private readonly seen = new ToolRequestFence();
  private closed = false;

  constructor(private readonly host: DesktopDataHost, private readonly send: (command: ClientCommand) => void,
    private readonly runtime?: SessionRuntime) {}

  handle(event: Extract<ClientEvent, { type: 'data_request' | 'data_cancel' }>): void {
    if (this.closed) return;
    const id = event.request_id;
    if (!/^[a-f0-9-]{36}$/u.test(id)) return;
    if (event.type === 'data_cancel') {
      this.pending.get(id)?.abort();
      return;
    }
    const admitted = this.seen.accept(id);
    if (admitted === 'duplicate') return;
    if (admitted === 'full') { this.respond(id, { error: { code: 'DATA_BUSY' } }); return; }
    if (this.pending.size >= MAX_PENDING) { this.respond(id, { error: { code: 'DATA_BUSY' } }); return; }
    const abort = new AbortController();
    this.pending.set(id, abort);
    void (async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        if (!Number.isSafeInteger(event.timeout_ms) || event.timeout_ms < 1 || event.timeout_ms > 60_000) throw new AgentDataError('INVALID_DATA_REQUEST');
        const call = parseAgentCall(event.call_json);
        // End the reply window independently of the execution slot. A host
        // which cannot cancel an operation still occupies its slot until done.
        timer = setTimeout(() => {
          if (abort.signal.aborted) return;
          abort.abort();
          this.respond(id, { error: { code: 'DATA_TIMEOUT' } });
        }, event.timeout_ms);
        abort.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
        const result = await this.host.agent(call, abort.signal, this.runtime);
        if (abort.signal.aborted) return;
        if (Buffer.byteLength(JSON.stringify(result ?? null)) > AGENT_RESULT_BYTES) throw new AgentDataError('DATA_CAPACITY');
        if (!abort.signal.aborted) this.respond(id, { result: result ?? null });
      } catch (error) {
        if (!abort.signal.aborted) this.respond(id, { error: { code: code(error) } });
      } finally {
        clearTimeout(timer);
        abort.abort(); // Close a native prompt and prevent a late approval after timeout.
        this.pending.delete(id);
      }
    })();
  }

  private respond(requestId: string, value: { result?: unknown; error?: { code: string } }): void {
    if (this.closed) return;
    try { this.send({ type: 'data_response', request_id: requestId, result_json: JSON.stringify(value) }); }
    catch { /* A retired connection cannot answer. */ }
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const abort of this.pending.values()) abort.abort();
    this.pending.clear();
    this.seen.clear();
  }
}
