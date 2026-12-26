import assert from 'node:assert/strict';
import test from 'node:test';
import {
  IMPORT_ROW_LIMIT, MAX_RECORD_BYTES, changedFields, classify, datasetRequest, defaultsNeeded, fieldId, fieldsOf, foldPreview, importOperation, importRecords,
  draftFromSchema, inBatches, inferCsv, mappingOf, mergeEvents, parseCsv, readActivity, schemaFromReply, schemaOf, withIds, type EventsPage, type FieldDraft, type ObjectShape,
} from '../../../packages/teams/dataset-workspace-model.js';

const draft = (label: string, kind: FieldDraft['kind'] = 'string', required = false, id = ''): FieldDraft => ({ key: label + id, id, label, kind, required });

test('a request names the contract version, the dataset, the operation and the command', () => {
  assert.deepEqual(datasetRequest('d1', 'put', { record: 'r' }, 'op1', 'grant1'),
    { protocol: 5, dataset: 'd1', via: 'grant1', operation: 'op1', command: { action: 'put', record: 'r' } });
  assert.deepEqual(datasetRequest('', 'discover', { scope: { kind: 'mine' } }), { protocol: 5, dataset: '', command: { action: 'discover', scope: { kind: 'mine' } } });
});

test('field IDs are valid IDs derived from the label and never repeat', () => {
  assert.equal(fieldId('Unit price', new Set(), 0), 'Unit_price');
  assert.equal(fieldId('名称', new Set(), 3), 'field_4');
  assert.equal(fieldId('qty', new Set(['qty', 'qty_2']), 0), 'qty_3');
  assert.match(fieldId('x'.repeat(100), new Set(), 0), /^[A-Za-z0-9_-]{1,64}$/u);
});

test('the editor rows become the Core schema subset: titles, date-time format, required, no unknown keys', () => {
  const schema = schemaOf('Orders', [draft('Quantity', 'integer', true), draft('qty2', 'number'), draft('Placed', 'datetime'), draft('ok', 'boolean')]);
  assert.deepEqual(schema, {
    type: 'object', title: 'Orders', additionalProperties: false, required: ['Quantity'],
    properties: { Quantity: { type: 'integer' }, qty2: { type: 'number' }, Placed: { type: 'string', format: 'date-time' }, ok: { type: 'boolean' } },
  });
  assert.throws(() => schemaOf('x', []), /INVALID_SCHEMA/u);
  assert.throws(() => schemaOf('x', [draft(' ')]), /INVALID_SCHEMA/u);
  const named = schemaOf('x', [draft('单价', 'number', false, 'price')]);
  assert.deepEqual(named.properties, { price: { type: 'number', title: '单价' } });
  // Round trip keeps IDs, labels and a field the editor cannot express.
  const stored: ObjectShape = { type: 'object', additionalProperties: false, required: ['a'],
    properties: { a: { type: 'string', title: 'A' }, tags: { type: 'array', items: { type: 'string' } } } };
  const rows = fieldsOf(stored);
  assert.deepEqual(rows.map(row => [row.id, row.label, row.kind, row.required]), [['a', 'A', 'string', true], ['tags', 'tags', 'other', false]]);
  assert.deepEqual(schemaOf('', rows), stored);
});

test('CSV reading handles quotes, embedded newlines, a BOM, CRLF and other delimiters', () => {
  assert.deepEqual(parseCsv('﻿a,b\r\n"x, y","line\nbreak"\r\n"say ""hi""",\r\n'), [['a', 'b'], ['x, y', 'line\nbreak'], ['say "hi"', '']]);
  assert.deepEqual(parseCsv('a;b\n1;2'), [['a', 'b'], ['1', '2']]);
  assert.deepEqual(parseCsv('a\tb\n1\t2\n\n'), [['a', 'b'], ['1', '2']]);
});

test('CSV inference picks a type per column from every row and marks a column required only when no row leaves it empty', () => {
  const result = inferCsv('Name,Qty,Price,Paid,At,Note\nA,1,1.5,TRUE,2026-01-02T03:04:05Z,x\nB,2,2,false,2026-01-02T03:04:05+08:00,\n');
  assert.ok('fields' in result);
  assert.deepEqual(result.fields.map(field => [field.id, field.kind, field.required]), [
    ['Name', 'string', true], ['Qty', 'integer', true], ['Price', 'number', true], ['Paid', 'boolean', true], ['At', 'datetime', true], ['Note', 'string', false]]);
  const mixed = inferCsv('a\n1\nx\n');
  assert.ok('fields' in mixed && mixed.fields[0]!.kind === 'string');
  assert.deepEqual(inferCsv('a,b\n'), { problem: 'empty' });
  assert.deepEqual(inferCsv(''), { problem: 'noHeader' });
  assert.deepEqual(inferCsv(Array.from({ length: 65 }, (_, i) => 'c' + i).join(',') + '\n1'), { problem: 'tooManyColumns' });
  assert.deepEqual(inferCsv('a\n' + '1\n'.repeat(IMPORT_ROW_LIMIT + 1)), { problem: 'tooManyRows' });
  const headers = inferCsv('名称,价格\n茶,3\n');
  assert.ok('fields' in headers);
  assert.deepEqual(headers.fields.map(field => [field.id, field.label]), [['field_1', '名称'], ['field_2', '价格']]);
});

test('import records are typed per field, skip empty optional cells and name the first line that cannot be stored', () => {
  const result = inferCsv('Item,Qty,Paid\nTea,3,yes\nCoffee,,no\n');
  assert.ok('fields' in result);
  const fields = withIds(result.fields.map(field => field.id === 'Paid' ? { ...field, kind: 'string' as const } : field));
  const records = importRecords(fields, result.rows);
  assert.deepEqual(records, { records: [
    { record: 'row-000001', value: { Item: 'Tea', Qty: 3, Paid: 'yes' } },
    { record: 'row-000002', value: { Item: 'Coffee', Paid: 'no' } }] });
  const required = fields.map(field => field.id === 'Qty' ? { ...field, required: true } : field);
  assert.deepEqual(importRecords(required, result.rows), { line: 3, field: 'Qty', code: 'required' });
  const typed = fields.map(field => field.id === 'Paid' ? { ...field, kind: 'boolean' as const } : field);
  assert.deepEqual(importRecords(typed, result.rows), { line: 2, field: 'Paid', code: 'boolean' });
  const big = importRecords([draft('t', 'string', false, 't')], [['x'.repeat(MAX_RECORD_BYTES)]]);
  assert.deepEqual(big, { line: 2, field: '', code: 'size' });
});

test('an import attempt repeats its operation IDs, and its work runs with a fixed number in flight', async () => {
  assert.equal(importOperation('abc', 'create'), 'imp_abc_c');
  assert.equal(importOperation('abc', 0), 'imp_abc_1');
  let active = 0, peak = 0;
  const seen: number[] = [];
  await inBatches(Array.from({ length: 10 }, (_, i) => i), 3, async item => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 2));
    seen.push(item); active--;
  });
  assert.equal(peak, 3);
  assert.deepEqual([...seen].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  let started = 0;
  await assert.rejects(inBatches(Array.from({ length: 20 }, (_, i) => i), 2, async item => { started++; if (item === 1) throw new Error('boom'); await Promise.resolve(); }), /boom/u);
  assert.ok(started < 20, 'no new work starts after a failure');
});

test('an edit sends only changed fields, reports cleared optional fields and names a field that does not parse', () => {
  const fields = [draft('qty', 'integer', true, 'qty'), draft('note', 'string', false, 'note'), draft('on', 'boolean', false, 'on')];
  const stored = { qty: 1, note: 'a', on: true };
  assert.deepEqual(changedFields(fields, { qty: '2', note: 'a', on: 'true' }, stored), { changes: { qty: 2 }, cleared: [] });
  assert.deepEqual(changedFields(fields, { qty: '1', note: '', on: 'true' }, stored), { changes: {}, cleared: ['note'] });
  assert.deepEqual(changedFields(fields, { qty: 'x', note: 'a', on: 'true' }, stored).error, { field: 'qty', code: 'integer' });
  assert.deepEqual(changedFields(fields, { qty: '', note: 'a', on: 'true' }, stored).error, { field: 'qty', code: 'required' });
});

const base: ObjectShape = { type: 'object', additionalProperties: false, required: ['qty'],
  properties: { qty: { type: 'integer' }, note: { type: 'string' } } };

test('a structure change is compatible only when Core would accept it as a new schema version', () => {
  assert.equal(classify(base, base), 'none');
  assert.equal(classify(base, { ...base, title: 'Orders' }), 'compatible');
  assert.equal(classify(base, { ...base, properties: { ...base.properties, qty: { type: 'integer', title: 'Quantity' } } }), 'compatible');
  assert.equal(classify(base, { ...base, properties: { ...base.properties, due: { type: 'string', format: 'date-time' } } }), 'compatible');
  assert.equal(classify(base, { ...base, required: [] }), 'compatible');
  assert.equal(classify(base, { ...base, required: ['qty', 'note'] }), 'migration');
  assert.equal(classify(base, { ...base, properties: { qty: { type: 'integer' } } }), 'migration');
  assert.equal(classify(base, { ...base, properties: { ...base.properties, qty: { type: 'number' } } }), 'migration');
});

test('a migration asks for values for fields that become required, and drops removed fields', () => {
  const next: ObjectShape = { type: 'object', additionalProperties: false, required: ['qty', 'note', 'due'],
    properties: { qty: { type: 'integer' }, note: { type: 'string' }, due: { type: 'string' } } };
  assert.deepEqual(defaultsNeeded(base, next), ['note', 'due']);
  assert.deepEqual(mappingOf(base, next, { note: '', due: 'soon' }), { rename: {}, defaults: { note: '', due: 'soon' }, drop: [] });
  assert.deepEqual(mappingOf(base, { ...base, properties: { qty: { type: 'integer' } } }, {}), { rename: {}, defaults: {}, drop: ['note'] });
});

test('preview pages fold into one plan: counts add up and a changed plan digest is refused', () => {
  const page = (digest: string, valid: number, invalidRecords: string[], next: string | null) => ({ planDigest: digest, valid, invalidRecords, next });
  assert.deepEqual(foldPreview([page('d', 12, ['r1'], 'r12'), page('d', 3, ['r20'], null)]), { planDigest: 'd', valid: 15, invalid: ['r1', 'r20'] });
  assert.throws(() => foldPreview([page('d', 1, [], 'x'), page('e', 1, [], null)]), /DATA_CONFLICT/u);
});

test('activity reads each shard from its own cursor, follows pages, merges newest first and resumes from the cursors', async () => {
  const event = (id: string, committedAt: string, record: string) => ({ id, committedAt, archived: false,
    reference: { kind: 'record' as const, dataset: 'd', record, revision: 1, schemaVersion: 1 } });
  const calls: [number, string | undefined][] = [];
  const read = async (shard: number, after?: string): Promise<EventsPage> => {
    calls.push([shard, after]);
    if (shard === 0 && !after) return { events: [event('e1', '2026-01-01T00:00:01Z', 'a')], cursor: 'c0', hasMore: true, state: 'catchingUp', remainingRetentionSeconds: 9 };
    if (shard === 0) return { events: [event('e3', '2026-01-01T00:00:03Z', 'c')], cursor: 'c0b', hasMore: false, state: 'current', remainingRetentionSeconds: 9 };
    if (shard === 1 && !after) return { events: [event('e2', '2026-01-01T00:00:02Z', 'b')], cursor: 'c1', hasMore: false, state: 'nearingRetention', remainingRetentionSeconds: 1 };
    return { events: [], cursor: `n${shard}`, hasMore: false, state: 'current', remainingRetentionSeconds: 9 };
  };
  const first = await readActivity(read);
  assert.deepEqual(first.events.map(item => item.id), ['e3', 'e2', 'e1']);
  assert.deepEqual([first.cursors[0], first.cursors[1], first.cursors[2]], ['c0b', 'c1', 'n2']);
  assert.equal(first.more, false);
  assert.equal(first.state, 'nearingRetention');
  assert.equal(calls.filter(([shard]) => shard === 0).length, 2, 'a shard with more pages is followed');
  assert.equal(calls.length, 17);
  calls.length = 0;
  await readActivity(read, first);
  assert.deepEqual(calls.slice(0, 2), [[0, 'c0b'], [1, 'c1']], 'a second read starts at each shard cursor');
  const limited = await readActivity(async (shard, after) => ({ events: [event(`x${shard}${after}`, '2026-01-01T00:00:00Z', 'z')], cursor: 'k', hasMore: true, state: 'current', remainingRetentionSeconds: 9 }), undefined, 1);
  assert.equal(limited.more, true);
  assert.equal(mergeEvents(first.events, first.events.map(item => ({ ...item }))).length, 3, 'a repeated event shows once');
});

test('an empty activity refresh advances cursors and retention without traversing history', async () => {
  const event = { id: 'same', committedAt: '2026-01-01T00:00:00Z', archived: false, reference: null };
  const history = await readActivity(async shard => ({
    events: shard < 2 ? [event] : [], cursor: 'a', hasMore: false, state: 'current', remainingRetentionSeconds: 600,
  }));
  let reads = 0;
  history.events = history.events.map(item => ({
    ...item, get id() { reads++; return item.id; }, get committedAt() { reads++; return item.committedAt; },
  }));
  const refreshed = await readActivity(async (shard, after) => {
    assert.equal(after, 'a');
    return { events: [], cursor: 'b', hasMore: shard === 1, state: 'nearingRetention', remainingRetentionSeconds: 1 };
  }, history, 1);
  assert.equal(refreshed.events, history.events);
  assert.equal(reads, 0);
  assert.equal(refreshed.more, true);
  assert.equal(refreshed.state, 'nearingRetention');
  assert.ok(refreshed.cursors.every(cursor => cursor === 'b'));
  assert.ok(history.cursors.every(cursor => cursor === 'a'));
  const updated = await readActivity(async shard => ({
    events: shard === 1 ? [{ ...event, archived: true }] : [], cursor: 'c', hasMore: false, state: 'current', remainingRetentionSeconds: 600,
  }), refreshed);
  assert.deepEqual(updated.events.map(item => [item.shard, item.archived]), [[1, true], [0, false]]);
  assert.equal(history.events[1]?.archived, false);
});

const fence = (body: string, tag = 'json') => '```' + tag + '\n' + body + '\n```';
const SCHEMA = { type: 'object', properties: { name: { type: 'string' } } };

test('a reply offers a schema only with exactly one json or json-schema block whose root is an object with properties', () => {
  assert.equal(schemaFromReply(`Here you go:\n${fence(JSON.stringify(SCHEMA))}\nDone.`), JSON.stringify(SCHEMA, null, 2));
  assert.equal(schemaFromReply(fence(JSON.stringify(SCHEMA), 'json-schema')), JSON.stringify(SCHEMA, null, 2));
  assert.equal(schemaFromReply('no code here'), undefined);
  assert.equal(schemaFromReply(`${fence(JSON.stringify(SCHEMA))}\n${fence(JSON.stringify(SCHEMA), 'json-schema')}`), undefined);
  assert.equal(schemaFromReply(fence('{ not json')), undefined);
  assert.equal(schemaFromReply(fence('[1, 2]')), undefined);
  assert.equal(schemaFromReply(fence(JSON.stringify({ type: 'array', properties: {} }))), undefined);
  assert.equal(schemaFromReply(fence(JSON.stringify({ type: 'object' }))), undefined);
  assert.equal(schemaFromReply(fence(JSON.stringify({ type: 'object', properties: [] }))), undefined);
  assert.equal(schemaFromReply(fence('{"a":1}', 'ts')), undefined);
});

test('a reply over 32000 characters is not a schema draft', () => {
  const body = JSON.stringify({ type: 'object', properties: { name: { type: 'string', title: 'x'.repeat(32000) } } });
  assert.ok(fence(body).length > 32000);
  assert.equal(schemaFromReply(fence(body)), undefined);
  const edge = fence(JSON.stringify(SCHEMA)) + ' '.repeat(32000 - fence(JSON.stringify(SCHEMA)).length);
  assert.equal(edge.length, 32000);
  assert.ok(schemaFromReply(edge));
});

test('a reply schema becomes editor rows: scalars keep their kind, everything else stays as it is (kind other with raw)', () => {
  const text = schemaFromReply(fence(JSON.stringify({
    type: 'object', title: 'Orders', required: ['Quantity', 'ghost'],
    properties: {
      Quantity: { type: 'integer', description: 'dropped', minimum: 1 },
      price: { type: 'number' }, 'Placed at': { type: 'string', format: 'date-time' }, paid: { type: 'boolean' }, note: { type: 'string' },
      tags: { type: 'array', items: { type: 'string' } },
      status: { type: 'string', enum: ['open', 'done'] },
      owner: { type: ['string', 'null'] },
      address: { type: 'object', properties: { city: { type: 'string', description: 'x' }, 'bad key': { type: 'string' } }, required: ['city', 'bad key'] },
      weird: { $ref: '#/defs/x' },
    },
  })))!;
  const result = draftFromSchema(text)!;
  assert.equal(result.title, 'Orders');
  const row = (label: string) => result.fields.find(field => field.label === label)!;
  assert.deepEqual(result.fields.map(field => field.kind), ['integer', 'number', 'datetime', 'boolean', 'string', 'other', 'other', 'other', 'other', 'string']);
  assert.equal(row('Quantity').required, true);
  assert.equal(row('price').required, false);
  assert.equal(row('Placed at').id, 'Placed_at');
  assert.equal(row('tags').raw && JSON.stringify(row('tags').raw), JSON.stringify({ type: 'array', items: { type: 'string' } }));
  assert.deepEqual(row('status').raw, { type: 'string', enum: ['open', 'done'] });
  assert.deepEqual(row('owner').raw, { type: ['string', 'null'] });
  assert.deepEqual(row('address').raw, { type: 'object', properties: { city: { type: 'string' } }, additionalProperties: false, required: ['city'] });
  assert.equal(row('weird').kind, 'string');
  assert.equal(new Set(result.fields.map(field => field.id)).size, result.fields.length);
  // The rows build a schema Core accepts: only its own keys.
  const schema = schemaOf(result.title, result.fields) as Record<string, any>;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['Quantity']);
  assert.deepEqual(Object.keys(schema.properties.address).sort(), ['additionalProperties', 'properties', 'required', 'type']);
});

test('property keys that are not valid IDs keep their label and get a derived ID; no usable field means no draft', () => {
  const result = draftFromSchema(JSON.stringify({ type: 'object', properties: { '单价': { type: 'number' }, 'a b': { type: 'string' }, a_b: { type: 'string' } } }))!;
  assert.deepEqual(result.fields.map(field => field.label), ['单价', 'a b', 'a_b']);
  assert.equal(new Set(result.fields.map(field => field.id)).size, 3);
  for (const field of result.fields) assert.match(field.id, /^[A-Za-z0-9_-]{1,64}$/u);
  assert.equal(result.title, '');
  assert.equal(draftFromSchema(JSON.stringify({ type: 'object', properties: {} })), undefined);
  assert.equal(draftFromSchema('nope'), undefined);
  const many = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`f${index}`, { type: 'string' }]));
  assert.equal(draftFromSchema(JSON.stringify({ type: 'object', properties: many })), undefined);
});
