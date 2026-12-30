import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionRuntime } from '../src/main/bridge';
import { FirebaseTelemetry, TelemetryUploads } from '../src/main/firebaseTelemetry';
import { CH_ASSISTANT_FEEDBACK, HostController } from '../src/main/host';
import { DiagnosticBuffer } from '../src/main/host-utils';
import { SettingsStore } from '../src/main/settings';
import { DesktopTelemetry } from '../src/main/telemetry';
import { resolveDesktopTelemetry } from '../src/main/telemetryPolicy';

const vote = { response_id: randomUUID(), revision: 1, rating: 'good' } as const;

test('only a trusted frame can submit a scoped reaction, and telemetry preferences apply on each click', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'lingxi-reactions-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const settings = new SettingsStore(directory);
  const requests: { url: string; init: RequestInit }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    return new Response(null, { status: 200 });
  });
  let epoch: number | undefined;
  const uploads = new TelemetryUploads({ epoch: () => epoch, token: async () => 'synthetic' }, '1.0', () => {});
  const telemetry = new DesktopTelemetry(resolveDesktopTelemetry({}), '1.0', undefined, uploads);
  const runtime = new SessionRuntime({
    launchConfig: () => ({ workspace: directory, trusted: true }),
    getTelemetryConfig: () => settings.getTelemetryConfig(),
  });
  Object.assign(runtime, { telemetry });
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipc = { handle: (name: string, callback: (...args: unknown[]) => unknown) => handlers.set(name, callback),
    removeHandler: (name: string) => handlers.delete(name) };
  const manager = { registerIpc() {}, registerWindow() {}, runtimeSummaries: [], foregroundRuntime: runtime };
  const host = new HostController(settings, manager as never, new DiagnosticBuffer(), undefined, ipc as never);
  const frame = { url: 'http://127.0.0.1:4242' };
  const sender = { mainFrame: frame, isDestroyed: () => false, once() {}, removeListener() {} };
  host.registerWindow(sender as never, frame.url);
  host.registerIpc();
  try {
    const submit = handlers.get(CH_ASSISTANT_FEEDBACK)!;
    const event = { sender, senderFrame: frame };
    assert.throws(() => submit({ ...event, senderFrame: {} }, vote));
    for (const invalid of [null, { ...vote, text: 'private' }, { ...vote, platform: 'web' },
      { ...vote, response_id: 'not-a-uuid' }, { ...vote, revision: 0 }, { ...vote, revision: 2147483648 },
      { ...vote, revision: 1.5 }, { ...vote, rating: 'other' }]) {
      assert.throws(() => submit(event, invalid), /Invalid assistant feedback/);
    }
    submit(event, vote); // signed out
    epoch = 1;
    submit(event, vote);
    await telemetry.forceFlush();
    settings.update({ telemetryEnabled: false });
    submit(event, { ...vote, rating: 'bad', revision: 2 });
    await telemetry.forceFlush();
    assert.equal(requests.length, 1);
    const [{ url, init }] = requests;
    assert.equal(url, 'https://us-central1-lingxi-5e4b2.cloudfunctions.net/telemetryApi/v1/telemetry/reaction');
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer synthetic');
    assert.deepEqual(JSON.parse(String(init.body)), { ...vote, platform: 'desktop' });
  } finally {
    await host.dispose();
    await telemetry.shutdown();
    await uploads.close(true);
  }
  assert.equal(handlers.has(CH_ASSISTANT_FEEDBACK), false);
});

test('a pending vote retries with identical bytes and coalesces subsequent changes without affecting turn pairs', async t => {
  const client = new FirebaseTelemetry({ epoch: () => 1, token: async () => 'synthetic' }, '1.0');
  const votes: string[] = [], batches: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const target = url.endsWith('/reaction') ? votes : batches;
    target.push(String(init.body));
    return new Response(null, { status: target === votes && votes.length === 1 ? 503 : 200 });
  });
  client.recordAssistantFeedback(vote);
  client.recordAssistantFeedback({ ...vote, rating: 'none', revision: 3 });
  client.recordAssistantFeedback({ ...vote, rating: 'bad', revision: 2 });
  client.begin(8)!.finish('completed');
  await client.flush();
  assert.equal(votes.length, 3);
  assert.equal(votes[0], votes[1]);
  assert.deepEqual(JSON.parse(votes[2]), { ...vote, platform: 'desktop', rating: 'none', revision: 3 });
  assert.equal(batches.length, 1);
  assert.equal(JSON.parse(batches[0]).events.length, 2);
  assert.equal(client.snapshot().acknowledged, 2);
});

test('switching accounts or revoking while the token is pending drops old votes', async t => {
  const send = t.mock.method(globalThis, 'fetch', async () => new Response());
  for (const revoke of [false, true]) {
    let epoch = 1;
    const token = Promise.withResolvers<string>();
    const client = new FirebaseTelemetry({ epoch: () => epoch, token: () => token.promise }, '1.0');
    client.recordAssistantFeedback(vote);
    client.recordAssistantFeedback({ ...vote, revision: 2, rating: 'none' });
    if (revoke) client.disable();
    else epoch++;
    token.resolve('synthetic');
    await client.flush();
  }
  assert.equal(send.mock.callCount(), 0);
});
