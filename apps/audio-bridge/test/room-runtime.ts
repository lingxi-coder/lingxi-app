import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { TeamConnector } from '../../electron/src/main/teams/connector.js';
import type { ProviderAccountLaunch } from '../../electron/src/main/provider-accounts.js';

// Same protocol and synthetic provider-account layout as teams-host-runtime.integration.ts.
// The real host and worker run the production private-turn bootstrap on a loopback-only route.
export async function roomRuntime(t: TestContext) {
  const host = realpathSync(process.env.TEAM_V3_HOST_BIN!);
  const worker = realpathSync(process.env.TEAM_V3_WORKER_BIN!);
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'room-model-')));
  const attempts: boolean[] = [];
  const server = createServer(async (req, res) => {
    try {
      const bytes: Buffer[] = [];
      for await (const chunk of req) bytes.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(bytes).toString('utf8'));
      const input = JSON.stringify(body);
      assert.equal(req.headers['x-api-key'], 'synthetic-model-key');
      assert.ok(input.includes('Synthetic question'));
      assert.ok(input.includes('Explicit published role'));
      assert.ok(!input.includes('PRIVATE_ROLE_NOT_SHARED'));
      assert.equal(body.tools?.length ?? 0, 0);
      attempts.push(true);
      const event = (type: string, data: object) =>
        'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        [
          event('message_start', {
            message: {
              id: 'msg_' + attempts.length,
              type: 'message',
              role: 'assistant',
              content: [],
              model: body.model,
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 100, output_tokens: 0 },
            },
          }),
          event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
          event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Synthetic answer' } }),
          event('content_block_stop', { index: 0 }),
          event('message_delta', {
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 5 },
          }),
          event('message_stop', {}),
        ].join(''),
      );
    } catch {
      attempts.push(false);
      res.writeHead(500);
      res.end();
    }
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(home, { recursive: true, force: true });
    const expected = process.env.LINGXI_TEST_MIXER && process.env.FIRESTORE_EMULATOR_HOST ? 5 : 3;
    t.diagnostic('Private worker requests over loopback: ' + attempts.length);
    assert.ok(
      attempts.length === expected && attempts.every(Boolean),
      'Every private request must be tool-free and use the published role',
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const endpoint = 'http://127.0.0.1:' + addr.port;
  const accountId = randomUUID(),
    storeScope = 'voice_room_fixture',
    providerId = 'anthropic';
  const account = {
    accountId,
    providerId,
    displayName: 'Synthetic fixture',
    executionBindingId: providerId,
    authKind: 'api_key' as const,
    credentialRef: { storeScope, secretRef: 'acct.' + accountId },
    enabled: true,
    userPriority: 0,
    configRevision: 1,
    identityGeneration: 1,
  };
  const launch: ProviderAccountLaunch = {
    providerAccountHome: home,
    providerAccounts: { storeScope, configRevision: 1, accounts: [account], health: [] },
    providerAccountCredentials: {
      [accountId]: {
        credential_revision: 1,
        identity_generation: 1,
        kind: { kind: 'api_key', key: 'synthetic-model-key' },
      },
    },
  };
  const dir = join(home, 'provider-accounts'),
    versions = join(dir, 'versions', storeScope);
  mkdirSync(versions, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, storeScope + '.json'), JSON.stringify(launch.providerAccounts), { mode: 0o600 });
  writeFileSync(
    join(versions, accountId + '.json'),
    JSON.stringify({ accountId, identityGeneration: 1, credentialRevision: 1 }),
    { mode: 0o600 },
  );
  const id = 'claude-sonnet-4-20250514';
  const profile = {
    provider_id: providerId,
    profile_name: providerId,
    base_url: endpoint,
    protocol: 'anthropic_messages',
    auth: 'api_key',
    credential: { source: 'host_managed', key: 'team-selected-model' },
    models: [
      {
        display_model: id,
        request_model: id,
        billing_model: id,
        capability_support: { streaming: 'supported', tools: 'supported' },
      },
    ],
    extra: {},
  };
  const route = {
    credential_id: providerId,
    model_provider: providerId,
    model_protocol: profile.protocol,
    model_id: id,
    model_endpoint: endpoint,
    model_profile: profile,
  };
  return {
    binaries: () => ({ host, worker }),
    modelRoute: async () => ({ route, profiles: [profile], assertCurrent: async () => {} }),
    modelAccounts: async () => launch,
  } satisfies Partial<ConstructorParameters<typeof TeamConnector>[0]>;
}
