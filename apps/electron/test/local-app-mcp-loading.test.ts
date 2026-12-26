import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

test('empty local apps and non-initialization requests skip the SDK, and concurrent loads retry after failure', async t => {
  let fail = true, attempts = 0;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith('@modelcontextprotocol/sdk/')) {
        attempts++;
        if (fail) throw new Error('Synthetic SDK import failure');
      }
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { LocalAppMcpManager, loadMcpTypes } = await import('../src/main/local-apps/mcp.js');
  const { LocalAppMcpGateway } = await import('../src/main/local-apps/mcpGateway.js');
  const manager = new LocalAppMcpManager();
  const gateway = new LocalAppMcpGateway('unused', manager);
  assert.deepEqual(manager.tools(), []);
  const response = { status: 0, writeHead(status: number) { this.status = status; return this; }, end() {} };
  const request = { method: 'POST', headers: {}, async *[Symbol.asyncIterator]() { yield Buffer.from('{"method":"tools/list"}'); } };
  await (gateway as any).serve(request, response, {});
  assert.equal(response.status, 400);
  assert.equal(attempts, 0);
  const initial = loadMcpTypes();
  assert.equal(initial, loadMcpTypes());
  await assert.rejects(initial, /Synthetic SDK import failure/);
  assert.equal(attempts, 1);
  fail = false;
  const retry = loadMcpTypes();
  assert.notEqual(retry, initial);
  assert.equal(retry, loadMcpTypes());
  const { McpError } = await retry;
  await assert.rejects(manager.call({ name: 'missing' }, new AbortController().signal, undefined), McpError);
  await manager.dispose();
});
