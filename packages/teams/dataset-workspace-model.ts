import type { ProviderPlane } from './data-providers.js';
import { DATA_PROTOCOL_VERSION } from './dataset-resource.js';

/**
 * The pure part of the Datasets workspace: request shapes, the schema subset Core accepts (`lingxi-data/src/schema.rs`),
 * CSV reading and field inference, and the migration plan. No React and no network, so it is tested on its own.
 */

export const LIST_LIMIT = 25;
export const EVENTS_LIMIT = 20;
export const EVENT_SHARDS = 16;
export const MAX_FIELDS = 64;
/** A stored record body may not exceed 96 KiB (`records.rs`). */
export const MAX_RECORD_BYTES = 96 * 1024;
export const IMPORT_ROW_LIMIT = 5000;
export const IMPORT_FILE_BYTES = 4 * 1024 * 1024;
export const IMPORT_CONCURRENCY = 4;
/** Where records created from the workspace live. Partitions only matter for projections. */
export const DEFAULT_PARTITION = 'main';

export type FieldKind = 'string' | 'integer' | 'number' | 'boolean' | 'datetime';
type ScalarShape = { type: 'string' | 'integer' | 'number' | 'boolean'; title?: string; format?: 'date-time' };
export type ObjectShape = {
  type: 'object'; title?: string; additionalProperties: false;
  properties: Record<string, ScalarShape | Record<string, unknown>>; required?: string[];
};

/** One row of the schema editor. `raw` keeps a field the editor cannot express (nested, enum, nullable) exactly as stored. */
export type FieldDraft = {
  key: string; id: string; label: string; kind: FieldKind | 'other'; required: boolean; raw?: Record<string, unknown>;
};

export type Described = {
  reference: { kind: 'dataset'; dataset: string };
  schemaVersion: number;
  schema: ObjectShape;
  access: 'pinned' | 'live' | 'edit';
  canManage: boolean;
  canShare: boolean;
  /** `live` for a dataset read from a provider's table; stored datasets leave it out. */
  mode?: 'stored' | 'live';
  /** The owner sees the table and partition of a live dataset; a reader sees only its kind, provider and key. */
  backing?: { kind: 'stored' } | { kind: 'table'; provider: string; key: string[]; namespace?: string; table?: string; partition?: string };
  provider?: { id: string; name: string; plane: ProviderPlane; online: boolean };
};
export type RecordRef = { kind: 'record'; dataset: string; record: string; revision: number; schemaVersion: number };
export type Row = { reference: RecordRef; value: Record<string, unknown>; partition: string; archived: boolean };
export type RecordPage = { records: Row[]; cursor: string | null };
export type EventsPage = {
  events: { id: string; committedAt: string; reference: RecordRef | null; archived: boolean }[];
  cursor: string; hasMore: boolean; state: 'current' | 'catchingUp' | 'nearingRetention'; remainingRetentionSeconds: number;
};

export function datasetRequest(dataset: string, action: string, fields: Record<string, unknown> = {}, operation?: string, via?: string | null) {
  return { protocol: DATA_PROTOCOL_VERSION, dataset, ...(via ? { via } : {}), ...(operation ? { operation } : {}), command: { action, ...fields } };
}

export function discoverRequest(after?: string | null) {
  return datasetRequest('', 'discover', { scope: { kind: 'mine' }, limit: LIST_LIMIT, ...(after ? { after } : {}) });
}

export function randomId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/gu, '')}`;
}

export function validId(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/u.test(value);
}

/** The error code of a failed request; the Teams API throws errors with a `code`, anything else reads as unavailable. */
export function codeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') return error.code;
  return error instanceof Error && /^[A-Z_]+$/u.test(error.message) ? error.message : 'DATA_UNAVAILABLE';
}

// ---------------------------------------------------------------------------------------------- schema fields

/** A field ID from its label: keeps `A-Za-z0-9_-`, falls back to `field_<n>`, and never repeats an ID in `taken`. */
export function fieldId(label: string, taken: ReadonlySet<string>, position: number): string {
  const cleaned = label.trim().normalize('NFKD').replace(/[^A-Za-z0-9_-]+/gu, '_').replace(/^_+|_+$/gu, '').slice(0, 56);
  const base = cleaned || `field_${position + 1}`;
  let candidate = base, suffix = 2;
  while (taken.has(candidate)) candidate = `${base}_${suffix++}`;
  return candidate;
}

let draftKeys = 0;
export function newField(label = '', kind: FieldKind = 'string', required = false): FieldDraft {
  return { key: `f${++draftKeys}`, id: '', label, kind, required };
}

function fieldKind(shape: Record<string, unknown>): FieldKind | undefined {
  const { type, format } = shape;
  if (typeof type !== 'string' || 'enum' in shape || 'x-lingxi-type' in shape) return undefined;
  if (type === 'string') return format === 'date-time' ? 'datetime' : format === undefined ? 'string' : undefined;
  return type === 'integer' || type === 'number' || type === 'boolean' ? type : undefined;
}

/** The editor rows of a stored schema. */
export function fieldsOf(schema: ObjectShape): FieldDraft[] {
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties ?? {}).map(([id, shape]) => {
    const raw = shape as Record<string, unknown>;
    const kind = fieldKind(raw);
    return { key: `f${++draftKeys}`, id, label: labelOf(id, raw), kind: kind ?? 'other', required: required.has(id), ...(kind ? {} : { raw }) };
  });
}

export type FieldProblem = 'empty' | 'tooMany' | 'blankLabel' | 'longLabel';

export function fieldProblem(fields: readonly FieldDraft[]): FieldProblem | undefined {
  if (!fields.length) return 'empty';
  if (fields.length > MAX_FIELDS) return 'tooMany';
  if (fields.some(field => !field.label.trim())) return 'blankLabel';
  if (fields.some(field => field.label.length > 80)) return 'longLabel';
  return undefined;
}

/**
 * The Core schema for the editor rows. Existing fields keep their ID; new ones get one from their label. A label that is not the ID
 * becomes the field's `title`. Throws on a row set `fieldProblem` rejects.
 */
export function schemaOf(title: string, fields: readonly FieldDraft[]): ObjectShape {
  if (fieldProblem(fields)) throw new Error('INVALID_SCHEMA');
  const taken = new Set(fields.filter(field => field.id).map(field => field.id));
  const properties: ObjectShape['properties'] = {};
  const required: string[] = [];
  fields.forEach((field, position) => {
    const id = field.id || fieldId(field.label, taken, position);
    taken.add(id);
    const label = field.label.trim();
    const named = label === id ? {} : { title: label };
    if (field.kind === 'other') properties[id] = { ...field.raw, ...named };
    else if (field.kind === 'datetime') properties[id] = { type: 'string', ...named, format: 'date-time' };
    else properties[id] = { type: field.kind, ...named };
    if (field.required) required.push(id);
  });
  const name = title.trim();
  return { type: 'object', ...(name ? { title: name } : {}), additionalProperties: false, properties, ...(required.length ? { required } : {}) };
}

/** The name the workspace shows for a field of a stored schema. */
export function labelOf(id: string, shape: unknown): string {
  const title = (shape as { title?: unknown } | undefined)?.title;
  return typeof title === 'string' && title ? title : id;
}

// ------------------------------------------------------------------------------------- schema from a reply

/** A reply this long is not a schema draft. */
const REPLY_LIMIT = 32000;

/**
 * The JSON Schema an assistant reply offers: exactly one ```json or ```json-schema block, whose root is an object with
 * `properties`. The text is returned normalised; anything else (no block, two blocks, a bigger reply, not JSON) is `undefined`.
 */
export function schemaFromReply(reply: string): string | undefined {
  if (reply.length > REPLY_LIMIT) return undefined;
  const blocks = [...reply.matchAll(/^```(?:json|json-schema)[ \t]*\r?\n([\s\S]*?)^\s*```[ \t]*$/gimu)];
  if (blocks.length !== 1) return undefined;
  try {
    const value: unknown = JSON.parse(blocks[0]![1]!);
    if (!isRecord(value) || value.type !== 'object' || !isRecord(value.properties)) return undefined;
    return JSON.stringify(value, null, 2);
  } catch { return undefined; /* Ordinary model replies need no import action. */ }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Keeps only what Core's `Shape` accepts, so a draft with `description`, `minimum` or `$ref` still creates; `undefined` when nothing is left of it. */
function coreShape(shape: unknown, depth = 0): Record<string, unknown> | undefined {
  if (!isRecord(shape) || depth > 10) return undefined;
  const { type } = shape;
  const base = Array.isArray(type) ? type.find(entry => entry !== 'null') : type;
  const nullable = Array.isArray(type) && type.length === 2 && type.includes('null');
  if (typeof base !== 'string' || (Array.isArray(type) && !nullable)) return undefined;
  const result: Record<string, unknown> = { type: nullable ? [base, 'null'] : base };
  if (typeof shape.title === 'string' && shape.title) result.title = shape.title;
  if (base === 'string' && shape.format === 'date-time') result.format = 'date-time';
  if (Array.isArray(shape.enum) && shape.enum.length > 0 && shape.enum.length <= 64
    && shape.enum.every(entry => ['string', 'number', 'boolean'].includes(typeof entry)) && new Set(shape.enum).size === shape.enum.length) result.enum = shape.enum;
  if (base === 'object') {
    const properties: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(isRecord(shape.properties) ? shape.properties : {})) {
      const inner = validId(key) ? coreShape(value, depth + 1) : undefined;
      if (inner) properties[key] = inner;
    }
    result.properties = properties;
    result.additionalProperties = false;
    const required = Array.isArray(shape.required) ? shape.required.filter((key): key is string => typeof key === 'string' && key in properties) : [];
    if (required.length) result.required = required;
  } else if (base === 'array') {
    const items = coreShape(shape.items, depth + 1);
    if (!items) return undefined;
    result.items = items;
  } else if (!['string', 'integer', 'number', 'boolean'].includes(base)) return undefined;
  return result;
}

/**
 * The editor rows for a reply's schema text (from `schemaFromReply`): each property becomes a field named by its key, scalars keep their
 * type, and a nested, array, enum or nullable property stays as it is (kind `other`). `undefined` when no field can be made or there are
 * more than 64.
 */
export function draftFromSchema(text: string): { title: string; fields: FieldDraft[] } | undefined {
  let root: unknown;
  try { root = JSON.parse(text); } catch { return undefined; }
  if (!isRecord(root) || !isRecord(root.properties)) return undefined;
  const required = new Set(Array.isArray(root.required) ? root.required.filter((key): key is string => typeof key === 'string') : []);
  const taken = new Set<string>();
  const fields: FieldDraft[] = [];
  for (const [key, value] of Object.entries(root.properties)) {
    const shape = coreShape(value) ?? { type: 'string' };
    const id = fieldId(key, taken, fields.length);
    taken.add(id);
    const { title: _title, ...stored } = shape;
    const kind = fieldKind(stored);
    fields.push({ key: `f${++draftKeys}`, id, label: key.slice(0, 80), kind: kind ?? 'other', required: required.has(key),
      ...(kind ? {} : { raw: stored }) });
  }
  if (!fields.length || fields.length > MAX_FIELDS) return undefined;
  return { title: typeof root.title === 'string' ? root.title.slice(0, 80) : '', fields };
}

// ---------------------------------------------------------------------------------------------- record values

export type CellError = 'required' | 'number' | 'integer' | 'boolean' | 'datetime' | 'json';

const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/u;
export function isDateTime(text: string): boolean {
  return RFC3339.test(text) && !Number.isNaN(Date.parse(text));
}

/** A typed value from the text of a form control; no `value` for an empty optional field. */
export function cellValue(kind: FieldKind | 'other', text: string, required: boolean): { value?: unknown; error?: CellError } {
  const trimmed = kind === 'string' ? text : text.trim();
  if (!trimmed) return required ? { error: 'required' } : {};
  switch (kind) {
    case 'string': return { value: text };
    case 'integer': return /^-?\d+$/u.test(trimmed) && Number.isSafeInteger(Number(trimmed)) ? { value: Number(trimmed) } : { error: 'integer' };
    case 'number': return Number.isFinite(Number(trimmed)) ? { value: Number(trimmed) } : { error: 'number' };
    case 'boolean': return trimmed === 'true' || trimmed === 'false' ? { value: trimmed === 'true' } : { error: 'boolean' };
    case 'datetime': return isDateTime(trimmed) ? { value: trimmed } : { error: 'datetime' };
    case 'other':
      try { return { value: JSON.parse(trimmed) as unknown }; } catch { return { error: 'json' }; }
  }
}

export function cellText(value: unknown): string {
  if (value === undefined || value === null) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** The fields whose text differs from the stored value: typed `changes`, and the optional fields that were `cleared`. `error` names the first field that does not parse. */
export function changedFields(fields: readonly FieldDraft[], texts: Readonly<Record<string, string>>, stored: Readonly<Record<string, unknown>>):
  { changes: Record<string, unknown>; cleared: string[]; error?: { field: string; code: CellError } } {
  const changes: Record<string, unknown> = {};
  const cleared: string[] = [];
  for (const field of fields) {
    const text = texts[field.id] ?? '';
    if (text === cellText(stored[field.id])) continue;
    const parsed = cellValue(field.kind, text, field.required);
    if (parsed.error) return { changes, cleared, error: { field: field.id, code: parsed.error } };
    if (parsed.value !== undefined) changes[field.id] = parsed.value;
    else if (stored[field.id] !== undefined) cleared.push(field.id);
  }
  return { changes, cleared };
}

export function recordBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

// ---------------------------------------------------------------------------------------------- CSV

/** RFC 4180 with a BOM, CRLF, quoted newlines and a `,` `;` or tab delimiter picked from the header line. */
export function parseCsv(input: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const firstLine = text.split(/\r?\n/u, 1)[0] ?? '';
  const delimiter = [',', ';', '\t'].map(candidate => ({ candidate, count: firstLine.split(candidate).length }))
    .reduce((best, item) => item.count > best.count ? item : best).candidate;
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false, touched = false;
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    if (quoted) {
      if (char === '"') { if (text[at + 1] === '"') { cell += '"'; at++; } else quoted = false; }
      else cell += char;
    } else if (char === '"' && !cell) { quoted = true; touched = true; }
    else if (char === delimiter) { row.push(cell); cell = ''; touched = true; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[at + 1] === '\n') at++;
      if (touched || cell) { row.push(cell); rows.push(row); }
      row = []; cell = ''; touched = false;
    } else { cell += char; touched = true; }
  }
  if (touched || cell) { row.push(cell); rows.push(row); }
  return rows;
}

export type CsvProblem = 'empty' | 'noHeader' | 'tooManyColumns' | 'tooManyRows' | 'tooLarge';

export type CsvImport = {
  fields: FieldDraft[];
  /** Cells per row, aligned with `fields` (a missing cell is ''). */
  rows: string[][];
};

/** Fields from the header and the types of every cell: a column is `required` when no row leaves it empty. */
export function inferCsv(text: string): CsvImport | { problem: CsvProblem } {
  if (new TextEncoder().encode(text).length > IMPORT_FILE_BYTES) return { problem: 'tooLarge' };
  const [header, ...body] = parseCsv(text);
  if (!header || header.every(cell => !cell.trim())) return { problem: 'noHeader' };
  if (!body.length) return { problem: 'empty' };
  if (header.length > MAX_FIELDS) return { problem: 'tooManyColumns' };
  if (body.length > IMPORT_ROW_LIMIT) return { problem: 'tooManyRows' };
  const rows = body.map(row => header.map((_, column) => row[column] ?? ''));
  const taken = new Set<string>();
  const fields = header.map((name, column): FieldDraft => {
    const label = name.trim() || `field_${column + 1}`;
    const id = fieldId(label, taken, column);
    taken.add(id);
    const cells = rows.map(row => row[column]!.trim());
    const filled = cells.filter(Boolean);
    const kind: FieldKind = !filled.length ? 'string'
      : filled.every(cell => /^-?\d+$/u.test(cell) && Number.isSafeInteger(Number(cell))) ? 'integer'
      : filled.every(cell => /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u.test(cell) && Number.isFinite(Number(cell))) ? 'number'
      : filled.every(cell => /^(?:true|false)$/iu.test(cell)) ? 'boolean'
      : filled.every(isDateTime) ? 'datetime' : 'string';
    return { key: `f${++draftKeys}`, id, label, kind, required: filled.length === cells.length };
  });
  return { fields, rows };
}

export type ImportRecord = { record: string; value: Record<string, unknown> };

/** The records of an import for the (possibly edited) fields; the first row that cannot be stored names its line (2 is the first data line). */
export function importRecords(fields: readonly FieldDraft[], rows: readonly string[][]):
  { records: ImportRecord[] } | { line: number; field: string; code: CellError | 'size' } {
  const records: ImportRecord[] = [];
  for (const [index, row] of rows.entries()) {
    const value: Record<string, unknown> = {};
    for (const [column, field] of fields.entries()) {
      const text = field.kind === 'boolean' ? (row[column] ?? '').trim().toLowerCase() : row[column] ?? '';
      const parsed = cellValue(field.kind, text, field.required);
      if (parsed.error) return { line: index + 2, field: field.label, code: parsed.error };
      if (parsed.value !== undefined) value[field.id] = parsed.value;
    }
    if (recordBytes(value) > MAX_RECORD_BYTES) return { line: index + 2, field: '', code: 'size' };
    records.push({ record: `row-${String(index + 1).padStart(6, '0')}`, value });
  }
  return { records };
}

/** `fields` with their IDs fixed (the CSV import writes the same IDs into the schema and into the records). */
export function withIds(fields: readonly FieldDraft[]): FieldDraft[] {
  const taken = new Set(fields.filter(field => field.id).map(field => field.id));
  return fields.map((field, position) => {
    if (field.id) return field;
    const id = fieldId(field.label, taken, position);
    taken.add(id);
    return { ...field, id };
  });
}

/** An operation ID for one step of one import; the same attempt repeats the same IDs, so a retry replays the stored result. */
export function importOperation(attempt: string, step: number | 'create'): string {
  return `imp_${attempt}_${step === 'create' ? 'c' : step + 1}`;
}

/** Run `work` over `items` with a fixed number in flight; stops handing out items after the first failure. */
export async function inBatches<T>(items: readonly T[], width: number, work: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0, failure: unknown, failed = false;
  const lane = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const index = next++;
      try { await work(items[index]!, index); } catch (error) { failed = true; failure = error; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, lane));
  if (failed) throw failure;
}

// ---------------------------------------------------------------------------------------------- structure changes

export type Change = 'none' | 'compatible' | 'migration';

/** Mirrors `Shape::compatible`: what can be applied as a new schema version without rewriting records. */
export function classify(before: ObjectShape, after: ObjectShape): Change {
  if (JSON.stringify(canonical(before)) === JSON.stringify(canonical(after))) return 'none';
  const beforeRequired = new Set(before.required ?? []);
  const compatibleRequired = (after.required ?? []).every(id => beforeRequired.has(id));
  const compatibleFields = Object.entries(before.properties).every(([id, old]) => {
    const next = after.properties[id];
    return next !== undefined && JSON.stringify(canonical(shapeIdentity(old))) === JSON.stringify(canonical(shapeIdentity(next)));
  });
  return compatibleRequired && compatibleFields ? 'compatible' : 'migration';
}

/** What `compatible` compares for a field: everything but the title. */
function shapeIdentity(shape: unknown): unknown {
  const { title: _title, ...rest } = shape as Record<string, unknown>;
  return rest;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1).map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

/** The fields a migration must be given a value for: required now, and either new or optional before (older records may lack them). */
export function defaultsNeeded(before: ObjectShape, after: ObjectShape): string[] {
  const beforeRequired = new Set(before.required ?? []);
  return (after.required ?? []).filter(id => !beforeRequired.has(id));
}

export type Mapping = { rename: Record<string, string>; defaults: Record<string, unknown>; drop: string[] };

/** The mapping of a structure change: dropped fields are removed; `defaults` are the typed values for `defaultsNeeded`. */
export function mappingOf(before: ObjectShape, after: ObjectShape, defaults: Record<string, unknown>): Mapping {
  return { rename: {}, defaults, drop: Object.keys(before.properties).filter(id => !(id in after.properties)).sort() };
}

/** One page of `previewMigration`; the plan digest is the same on every page. */
export type PreviewPage = { planDigest: string; valid: number; invalidRecords: string[]; next: string | null };
export type Preview = { planDigest: string; valid: number; invalid: string[] };

export function foldPreview(pages: readonly PreviewPage[]): Preview {
  const digest = pages[0]?.planDigest ?? '';
  if (pages.some(page => page.planDigest !== digest)) throw new Error('DATA_CONFLICT');
  return { planDigest: digest, valid: pages.reduce((sum, page) => sum + page.valid, 0), invalid: pages.flatMap(page => page.invalidRecords) };
}

export type MigrationState = { state: 'building' | 'published' | 'failed' | 'cancelled'; records?: number; invalidRecords?: string[] };

/** Before Core replies the operation is the recovery key. Afterwards we can address the migration directly. */
export type MigrationAttempt = {
  operation: string; migration?: string; expectedVersion: number; schema: ObjectShape; mapping: Mapping; planDigest: string;
};

export function migrationOperation(planDigest: string, attempt: string): string {
  return `mig_${planDigest.slice(0, 24)}_${attempt}`;
}

// ---------------------------------------------------------------------------------------------- events

export type ActivityEvent = EventsPage['events'][number] & { shard: number };
export type Activity = { events: ActivityEvent[]; cursors: (string | undefined)[]; more: boolean; state: EventsPage['state'] };

/** Events of all shards merged, newest first, without repeats. */
export function mergeEvents(previous: readonly ActivityEvent[], incoming: readonly ActivityEvent[]): ActivityEvent[] {
  const seen = new Set<string>();
  return [...incoming, ...previous].filter(event => {
    const key = `${event.shard}:${event.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => a.committedAt < b.committedAt ? 1 : a.committedAt > b.committedAt ? -1 : 0);
}

const RETENTION_RANK = { current: 0, catchingUp: 1, nearingRetention: 2 } as const;

/**
 * Reads every event shard from where `from` stopped (the start without it), up to `rounds` pages per shard. Each shard keeps its own
 * cursor, which also resumes after a shard is exhausted, so reading again is how new events arrive. `more` says a shard has further pages.
 */
export async function readActivity(read: (shard: number, after?: string) => Promise<EventsPage>, from?: Activity, rounds = 3): Promise<Activity> {
  const cursors = from ? [...from.cursors] : Array.from<string | undefined>({ length: EVENT_SHARDS });
  const found: ActivityEvent[][] = Array.from({ length: EVENT_SHARDS }, () => []);
  const pending = new Array<boolean>(EVENT_SHARDS).fill(false);
  let state: EventsPage['state'] = 'current';
  await Promise.all(cursors.map(async (_, shard) => {
    for (let round = 0; round < rounds; round++) {
      const page = await read(shard, cursors[shard]);
      cursors[shard] = page.cursor;
      found[shard]!.push(...page.events.map(event => ({ ...event, shard })));
      if (RETENTION_RANK[page.state] > RETENTION_RANK[state]) state = page.state;
      pending[shard] = page.hasMore;
      if (!page.hasMore) break;
    }
  }));
  const incoming = found.flat();
  const events = incoming.length ? mergeEvents(from?.events ?? [], incoming) : from?.events ?? [];
  return { events, cursors, more: pending.some(Boolean), state };
}
