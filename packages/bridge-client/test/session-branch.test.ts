import assert from 'node:assert/strict';
import { test } from 'node:test';
import { wire } from './request-wire.js';

const source = '11111111-2222-4333-8444-555555555555';
const selected = '22222222-2222-4333-8444-555555555555';
const target = '33333333-2222-4333-8444-555555555555';
const path = process.platform === 'win32' ? `C:\\project\\${target}.jsonl` : `/project/${target}.jsonl`;
const result = { session_id: target, source_session_id: source, message_uuid: selected, mode: 'chat', transcript_path: path };

test('branch uses the persisted reply ID and only returns a new, matching transcript', async () => {
  const { client, sent } = wire(result);
  assert.deepEqual(await client.branchSession(source, selected, 'chat'), { sessionId: target, transcriptPath: path });
  assert.equal(sent()?.payload.method, 'session_branch');
  assert.deepEqual(sent()?.payload.params, { session_id: source, message_uuid: selected, mode: 'chat' });
  for (const changed of [{ session_id: source }, { session_id: 'i3' }, { source_session_id: target },
    { message_uuid: source }, { mode: 'code' }, { transcript_path: 'relative' }, { transcript_path: path + '\0' }]) {
    await assert.rejects(wire({ ...result, ...changed }).client.branchSession(source, selected, 'chat'), /Invalid session branch/);
  }
  const invalid = wire(result);
  await assert.rejects(invalid.client.branchSession(source, 'i1', 'chat'), /Invalid branch source/);
  assert.equal(invalid.sent(), undefined);
});
