import { teamsFeatures } from './releaseFeatures.js';
import type { VisualizationSnapshot } from './visualization-watch.js';

export type PageData = VisualizationSnapshot<{
  records?: { reference: { record: string; revision: number; schemaVersion: number }; value: Record<string, unknown>; partition: string; archived: boolean }[];
}> & { formFields?: unknown };

type Fields = Record<string, unknown>;
type FormField = { id: string; label: string; type: 'string' | 'integer' | 'number' | 'boolean' };
export type RecordForm = { fields: FormField[]; values: Record<string, string> };
export type Draft = { alias: string; dataset: string; changes: Fields; record?: string; partition?: string; expectedRevision?: number };
export type Prepared = { draft: Draft; previous?: Fields; changed: boolean; operation: string; request: Fields };
const object = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);

export function localActionDisabled(page: PageData) {
  return page.requiresLocalApp === true && (!teamsFeatures.localApps || page.access !== 'edit');
}

export function guestPage(page: PageData) {
  return { ...page.data, access: localActionDisabled(page) ? 'live' : page.access, canInsert: page.access === 'edit' && page.canInsert === true && !page.requiresLocalApp,
    ...(page.partitions ? { partitions: page.partitions } : {}) };
}

// Accept only the guest's proposed values. Neither its claimed authority nor a
// record revision, operation ID or schema version can authorize a mutation.
export function parseDraft(action: 'insert' | 'patch', alias: string, dataset: string, raw: unknown): Draft {
  if (!object(raw) || !object(raw.changes) || !Object.keys(raw.changes).length) throw new Error('INVALID_DATA_REQUEST');
  const changes = structuredClone(raw.changes);
  if (action === 'patch') {
    if (typeof raw.record !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/u.test(raw.record)) throw new Error('INVALID_DATA_REQUEST');
    if (typeof raw.expectedRevision !== 'number' || !Number.isSafeInteger(raw.expectedRevision) || raw.expectedRevision < 1) {
      throw new Error('INVALID_DATA_REQUEST');
    }
    return { alias, dataset, record: raw.record, changes, expectedRevision: raw.expectedRevision };
  }
  if (raw.partition !== undefined && (typeof raw.partition !== 'string' || !raw.partition)) throw new Error('INVALID_DATA_REQUEST');
  return { alias, dataset, changes, partition: raw.partition as string | undefined };
}

export function prepareDraft(draft: Draft, current: PageData): Prepared {
  if (current.access !== 'edit' || localActionDisabled(current) || !Number.isSafeInteger(current.schemaVersion) || current.schemaVersion < 1) {
    throw new Error('DATA_ACCESS_REQUIRED');
  }
  const { record, changes } = draft;
  const { schemaVersion } = current;
  const operation = crypto.randomUUID();
  if (!record) {
    if (draft.partition === undefined && current.partitions && current.partitions.length > 1) {
      throw new Error('INVALID_DATA_REQUEST');
    }
    const partition = draft.partition ?? current.partitions?.[0] ?? 'default';
    if (current.requiresLocalApp || current.canInsert !== true || (current.partitions && !current.partitions.includes(partition))) throw new Error('DATA_ACCESS_REQUIRED');
    return { draft, operation, changed: false, request: { action: 'insert', partition, schemaVersion, value: changes } };
  }
  const row = current.data.records?.[0];
  if (!row || row.archived || row.reference.record !== record) throw new Error('DATA_NOT_FOUND');
  const expectedRevision = row.reference.revision;
  return { draft, operation, previous: row.value,
    changed: draft.expectedRevision !== undefined && draft.expectedRevision !== expectedRevision,
    request: { action: 'patch', record, changes, partition: row.partition, expectedRevision, schemaVersion } };
}

// The guest can identify a target, but cannot supply field definitions,
// defaults, or an unreviewed change in the host-owned form.
export function formTarget(alias: string, dataset: string, raw: unknown): Draft {
  if (object(raw)) {
    if (Object.keys(raw).length === 1 && raw.partition === 'default') {
      return { alias, dataset, changes: {}, partition: 'default' };
    }
    if (Object.keys(raw).length === 2 && typeof raw.record === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(raw.record)
      && typeof raw.expectedRevision === 'number' && Number.isSafeInteger(raw.expectedRevision) && raw.expectedRevision > 0) {
      return { alias, dataset, changes: {}, record: raw.record, expectedRevision: raw.expectedRevision };
    }
  }
  throw new Error('INVALID_DATA_REQUEST');
}

function fieldValue(type: FormField['type'], text: string): string | number | boolean | undefined {
  if (!text.trim()) return;
  if (type === 'string') return text;
  if (type === 'boolean') return text === 'true' ? true : text === 'false' ? false : undefined;
  if (!/^-?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/u.test(text)) return;
  const number = Number(text);
  if (type === 'integer' ? Number.isSafeInteger(number) : Number.isFinite(number)) return number;
}

export function openRecordForm(page: PageData, prepared: Prepared, prior?: RecordForm): RecordForm {
  const source = page.formFields;
  if (page.requiresLocalApp || !Array.isArray(source) || !source.length || source.length > 32) throw new Error('DATA_READ_ONLY');
  if (prepared.draft.record && !object(prepared.previous)) throw new Error('INVALID_DATA_REQUEST');
  const ids = new Set<string>();
  const fields = source.map(field => {
    if (!object(field) || typeof field.id !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(field.id)
        || ['__proto__', 'prototype', 'constructor'].includes(field.id) || ids.has(field.id)
        || typeof field.label !== 'string' || !field.label.trim() || field.label.length > 120
        || typeof field.type !== 'string' || !['string', 'integer', 'number', 'boolean'].includes(field.type)) {
      throw new Error('INVALID_DATA_REQUEST');
    }
    ids.add(field.id);
    return { id: field.id, label: field.label, type: field.type as FormField['type'] };
  });
  if (prior && JSON.stringify(prior.fields) !== JSON.stringify(fields)) throw new Error('DATA_ACCESS_REQUIRED');
  const values = Object.fromEntries(fields.map(({ id, type }) => {
    if (!prepared.previous) return [id, ''];
    const current = prepared.previous[id];
    if (!Object.prototype.hasOwnProperty.call(prepared.previous, id) || current == null
        || (type === 'string' ? typeof current !== 'string' : fieldValue(type, String(current)) !== current)) {
      throw new Error('INVALID_DATA_REQUEST');
    }
    // After a conflict, retain only what the user actually edited. Untouched
    // fields must follow the other writer's version, never overwrite it.
    return [id, prior && Object.prototype.hasOwnProperty.call(prepared.draft.changes, id) ? prior.values[id] : String(current)];
  }));
  return { fields, values };
}

export function recordChanges(form: RecordForm, previous?: Fields): Fields | undefined {
  const changes: Fields = {};
  for (const { id, type } of form.fields) {
    const value = fieldValue(type, form.values[id] ?? '');
    if (value === undefined) return;
    if (value !== previous?.[id]) changes[id] = value;
  }
  return Object.keys(changes).length ? changes : undefined;
}
