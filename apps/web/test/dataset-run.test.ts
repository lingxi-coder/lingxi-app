import assert from 'node:assert/strict';
import test from 'node:test';
import { DatasetRunSession } from '../../../packages/teams/dataset-run.js';

const approval = { permit: 'permit', planDigest: 'digest', credential: 'synthetic' };
const execution = { executor: 'teamBot', task: 'task', logicalRun: 'persistent-run', recipeSha256: 'recipe' } as const;

test('Dataset run advances more than 60 snapshot pages without the idle backoff', async () => {
  let calls = 0;
  const run = await DatasetRunSession.open('https://example.test', approval, execution, {
    fetch: async (_, options) => {
      assert.equal(JSON.parse(String(options?.body)).logicalRun, execution.logicalRun);
      calls++;
      return Response.json(calls <= 200 ? { status: 'preparing', blocks: calls - 1 } : {
        inputs: [{ kind: 'snapshot', dataset: 'orders', snapshot: 'frozen' }],
        automaticSteps: [], outputBindings: [], credential: 'synthetic-run', expires: Date.now() / 1000 + 60,
      });
    },
  });
  assert.equal(calls, 201);
  assert.equal(run.inputs[0].kind, 'snapshot');
});


test('independent inputs overlap in order and immutable snapshot preparation is sequenced', async () => {
  let active = 0, peak = 0;
  const reads = new Map<number, number>();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const inputs = Array.from({length: 5}, (_, i) => ({kind: 'snapshot', dataset: 'orders', snapshot: 'frozen' + i}));
  const run = await DatasetRunSession.open('https://example.test', approval, execution, {fetch: async (_, options) => {
    const {command} = JSON.parse(String(options?.body));
    if (command.action === 'start') return Response.json({inputs, automaticSteps: [], outputBindings: [],
      credential: 'synthetic-run', expires: Date.now() / 1000 + 120});
    const index = command.index;
    active++;
    peak = Math.max(peak, active);
    const first = !reads.has(index);
    reads.set(index, (reads.get(index) ?? 0) + 1);
    if (index === 0) await gate;
    await Promise.resolve();
    active--;
    return Response.json(first ? {status: 'preparing'} : {records: [{value: index}]});
  }});
  const request = run.modelInputs();
  await new Promise(resolve => setImmediate(resolve));
  release();
  const result = await request;
  assert.equal(peak, 3);
  assert.deepEqual([...reads.values()], [2,2,2,2,2]);
  assert.deepEqual(result.map(item => JSON.parse(item.content).records[0].value), [0,1,2,3,4]);
});

test('oversized input aborts other workers and stops scheduling more requests', async () => {
  const requested: number[] = [];
  const inputs = Array.from({length: 6}, (_, i) => ({kind: 'snapshot', dataset: 'orders', snapshot: 'frozen' + i}));
  const run = await DatasetRunSession.open('https://example.test', approval, execution, {fetch: async (_, options) => {
    const {command} = JSON.parse(String(options?.body));
    if (command.action === 'start') return Response.json({inputs, automaticSteps: [], outputBindings: [],
      credential: 'synthetic-run', expires: Date.now() / 1000 + 120});
    requested.push(command.index);
    if (command.index === 0) return Response.json({records: [{value: '界'.repeat(24000)}]});
    return new Promise<Response>((_, reject) => options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason)));
  }});
  await assert.rejects(run.modelInputs(), /exceed/);
  assert.deepEqual(requested, [0,1,2]);
});
