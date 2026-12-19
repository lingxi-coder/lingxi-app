import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImChannels } from '../src/main/imChannels';
import { channels, secretField } from '../src/shared/imChannels';

test('IM configuration isolation, validation, revision and removal without secret access', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'im-qa-'));
  let account = 'sim-a';
  const unavailable = (): never => {
    throw Error('vault access forbidden');
  };
  const service = new ImChannels({
    root,
    account: () => account,
    bun: join(root, 'missing'),
    cli: 'unused',
    entry: 'unused',
    vault: { isEncryptionAvailable: () => false, encryptString: unavailable, decryptString: unavailable },
  });
  t.after(async () => {
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const list = () => service.execute({ action: 'list' });
  const scope = (await list())[0]!.scope;
  assert.equal((await list()).length, 17);
  assert.equal(new Set(channels.map((c) => c.id)).size, 17);
  for (const c of channels.filter((c) => c.id !== 'fakechat')) {
    assert.ok(c.fields.includes('ALLOW'));
    await assert.rejects(service.execute({ action: 'start', id: c.id, scope, revision: '' }));
    await assert.rejects(
      service.execute({ action: 'save', id: c.id, scope, revision: '', values: { ALLOW: '*' } }),
    );
  }
  for (const k of ['ACCESS_TOKEN', 'CHANNEL_SECRET', 'API_KEY', 'BOT_TOKEN', 'VERIFY_TOKEN'])
    assert.ok(secretField(k));
  const id = 'fakechat';
  const save = (PORT: string) =>
    service.execute({ action: 'save', id, scope, revision: '', values: { PORT } });
  await assert.rejects(save('80'));
  await assert.rejects(save('65536'));
  const row = (await save('43210')).find((c) => c.id === id)!;
  assert.equal(row.values.PORT, '43210');
  await assert.rejects(save('43211'));
  account = 'sim-b';
  assert.equal((await list()).find((c) => c.id === id)?.revision, '');
  await assert.rejects(save('4444'));
  account = 'sim-a';
  const restored = (await list())[0]!.scope;
  await service.execute({ action: 'start', id, scope: restored, revision: row.revision });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal((await list()).find((c) => c.id === id)?.status, 'failed');
  await service.execute({ action: 'remove', id, scope: restored, revision: row.revision });
  assert.equal((await list()).find((c) => c.id === id)?.revision, '');
});
