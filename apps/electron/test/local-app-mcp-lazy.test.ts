import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LocalAppMcpManager } from '../src/main/local-apps/mcp.js';
import { LocalAppMcpGateway } from '../src/main/local-apps/mcpGateway.js';

// Run the gateway initialization branch in memory. No socket or descriptor.
test('MCP rechecks revocation, shutdown and capacity after loading the SDK', async t => {
  const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const connect = t.mock.method(Server.prototype, 'connect', async () => undefined);
  t.mock.method(StreamableHTTPServerTransport.prototype, 'handleRequest', async () => undefined);
  const init = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  } }));
  const request = { method: 'POST', headers: {}, async *[Symbol.asyncIterator]() { yield init; } };
  for (const scenario of ['revoked', 'closed', 'full', 'valid']) {
    const gateway = new LocalAppMcpGateway('unused', {} as LocalAppMcpManager);
    const internals = gateway as unknown as {
      current(): boolean; closed: boolean; pending: Set<unknown>;
      serve(req: typeof request, res: object, audience: object): Promise<void>;
    };
    let checks = 0;
    const response = {
      code: 200,
      writeHead(status: number) { this.code = status; return this; },
      end() {},
    };
    t.mock.method(internals, 'current', () => {
      if (++checks === 1) queueMicrotask(() => {
        if (scenario === 'closed') internals.closed = true;
        if (scenario === 'full') for (let i = 0; i < 128; ++i) internals.pending.add(i);
      });
      return scenario !== 'revoked' || checks === 1;
    });
    await internals.serve(request, response, {});
    assert.equal(response.code, scenario === 'valid' ? 200 : scenario === 'full' ? 429 : 403);
    assert.equal(connect.mock.callCount(), scenario === 'valid' ? 1 : 0);
  }
});
