import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runTeamHost, supportsChatSchedules, supportsTeamDataset, type TeamHostBootstrap, type TeamOperation } from '../src/main/teams/process.js';

const scope = { teamId: 'team00001', sharedBotId: 'sharedbot001', conversationId: 'chat00001', sessionEpoch: 1 };
const taskId = 'task00001';
const logicalStepId = taskId + '/t1/c2';
const pending = { status: 'pending', id: 'proposal-1' };
const result = { version: 3, type: 'result', status: 'completed',
  cursor: { scope, sessionRevision: 1, lastMessageSeq: 2, lastChangeSeq: 2, bootstrapFromSeq: 0 },
  text: 'Awaiting review', finishedAt: 1, dispatchedRequests: 1, deniedTools: 0, usage: { status: 'missing' } };

function exchange(args: Record<string, unknown>, extra: Record<string, unknown>, options: Partial<TeamHostBootstrap> = {}) {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  const stdin = new PassThrough();
  Object.assign(child, { stdin, stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, kill: () => true });
  const replies: Record<string, unknown>[] = [];
  const calls: TeamOperation[] = [];
  const send = (line: unknown) => child.stdout.emit('data', Buffer.from(JSON.stringify(line) + '\n'));
  stdin.on('data', (data: Buffer) => {
    replies.push(JSON.parse(data.toString()));
    if (replies.length === 1) setImmediate(() => send({ version: 3, type: 'operation', id: 'operation-1',
      tool: 'team_dataset', arguments: args, ...extra }));
    else setImmediate(() => { send(result); child.emit('close', 0); });
  });
  let authorized = false;
  const run = runTeamHost({ executable: '/mock', home: '/home', tmp: '/tmp', timeoutMs: 2000,
    signal: new AbortController().signal, assertCurrent() {}, spawnProcess: () => child,
    bootstrap: { version: 3, type: 'run', storageRoot: '/root', workerExecutable: '/worker', scope,
      taskId, teamDataset: true, ...options },
    authorize: async () => { authorized = true; },
    operate: async operation => {
      assert.ok(authorized);
      calls.push(operation);
      return { established: true, succeeded: true, result: 'logicalStepId' in operation ? pending : { status: 'ok' } };
    },
  });
  return { run, calls, replies };
}

test('team_dataset enforces all generated vectors and durable steps with no report offers', async () => {
  const contract = JSON.parse(await readFile(new URL('../../../packages/teams/agent-tools.json', import.meta.url), 'utf8'));
  const spec = contract.tools.TeamDataset;
  assert.ok(spec.vectors.length >= 12);
  for (const { input, valid } of spec.vectors) {
    const read = spec.actions[input.action]?.readOnly;
    const extra = read ? {} : { logicalStepId };
    const { run, calls, replies } = exchange(input, extra);
    if (valid) {
      assert.equal((await run).status, 'completed');
      assert.deepEqual(calls, [{ tool: 'team_dataset', arguments: input, ...extra }]);
      assert.deepEqual(replies[1]?.result, read ? { status: 'ok' } : pending);
      const wrong = exchange(input, read ? { logicalStepId } : {});
      await assert.rejects(wrong.run, /TEAM_HOST_PROTOCOL/u);
      assert.deepEqual(wrong.calls, []);
    } else {
      await assert.rejects(run, /TEAM_HOST_PROTOCOL/u, JSON.stringify(input));
      assert.deepEqual(calls, []);
    }
  }
});

test('missing capability, foreign task, approval, automation and private execution are refused before dispatch', async () => {
  const args = { action: 'insert', dataset: 'd', value: { cost: 32 } };
  for (const options of [
    { teamDataset: undefined }, { type: 'run_private' as const }, { type: 'inspect_scope' as const },
    { mayDecline: true }, { scheduledOccurrence: { scheduleId: 'a', scheduledFor: 1, prompt: 'save' } },
  ]) {
    const { run, calls } = exchange(args, { logicalStepId }, options);
    await assert.rejects(run, /TEAM_HOST_PROTOCOL/u);
    assert.deepEqual(calls, []);
  }
  for (const extra of [{ logicalStepId, approvalRef: 'grant' }, { logicalStepId: 'foreign/t1/c2' }]) {
    const { run, calls } = exchange(args, extra);
    await assert.rejects(run, /TEAM_HOST_PROTOCOL/u);
    assert.deepEqual(calls, []);
  }
  const resumed = exchange(args, { logicalStepId }, { type: 'continue', addressed: true, mayDecline: true });
  assert.equal((await resumed.run).status, 'completed');
  assert.deepEqual(resumed.calls, [{ tool: 'team_dataset', arguments: args, logicalStepId }]);
});

test('probe both actual binaries independently from schedule support and notice upgrades', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'team-dataset-process-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pair = { worker: join(root, 'worker'), host: join(root, 'host') };
  const old = '#!/bin/sh\nif [ "$1" = "--chat-schedules-capability" ]; then echo chat-schedules-v3; exit; fi\n';
  const current = old + 'if [ "$1" = "--team-dataset-capability" ]; then echo team-dataset-v3; fi\n';
  assert.equal(await supportsTeamDataset(pair), 'unknown');
  await writeFile(pair.host, current, { mode: 0o700 });
  await writeFile(pair.worker, old, { mode: 0o700 });
  assert.equal(await supportsChatSchedules(pair), true);
  assert.equal(await supportsTeamDataset(pair), false);
  await writeFile(pair.worker, current);
  assert.equal(await supportsTeamDataset(pair), true);
});
