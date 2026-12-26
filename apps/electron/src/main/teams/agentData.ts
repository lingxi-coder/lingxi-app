import { DATA_PROTOCOL_VERSION } from '../../../../../packages/teams/dataset-resource.js';
import type { DataProviderTeams } from './dataProviders.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { DataQuery, ProviderCatalog, QueryPage, TableDescription } from '../../../../../packages/teams/data-providers.js';

/**
 * One call of a Desktop session's data tools (DataCatalog, DataQuery, DataWrite), as the runtime's `tool-data` crate sends it in a
 * `data_request` event. The runtime has already checked it against `packages/teams/agent-tools.json`; this parse admits only the owner's
 * requests. Shared Bots go through the Team host. Personal Bot mutations require a separate native approval.
 */
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const label = (max: number) => z.string().min(1).max(max).refine(value => !/[\u0000-\u001f\u007f]/u.test(value));
const record = { dataset: id, record: id, expectedRevision: z.number().int().min(0), schemaVersion: z.number().int().min(1), partition: id };
const datasetLabel = label(120).refine(value => !!value.trim() && !/[\u202a-\u202e\u2066-\u2069]/u.test(value));
const fieldId = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u)
  .refine(value => !['__proto__', 'prototype', 'constructor', '_revision', '_record', '_partition', '_schemaVersion', '_archived'].includes(value));
const request = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('dataset_create'), title: datasetLabel,
    fields: z.array(z.object({ id: fieldId, label: datasetLabel, type: z.enum(['string', 'integer', 'number', 'boolean']) }).strict())
      .min(1).max(32).refine(fields => new Set(fields.map(field => field.id)).size === fields.length),
  }).strict(),
  z.object({ action: z.literal('providers') }).strict(),
  z.object({ action: z.literal('tables'), provider: id, namespace: label(128).optional() }).strict(),
  z.object({ action: z.literal('describeTable'), provider: id, namespace: label(128), table: label(128) }).strict(),
  z.object({ action: z.literal('datasets'), after: id.optional() }).strict(),
  z.object({ action: z.literal('describeDataset'), dataset: id }).strict(),
  z.object({ action: z.literal('query'), dataset: id, query: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ action: z.literal('put'), ...record, value: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ action: z.literal('patch'), ...record, changes: z.record(z.string(), z.unknown()) }).strict(),
]);
const call = z.object({
  request,
  agent: z.object({ kind: z.enum(['session', 'task']), id }).strict(),
  callId: z.string().min(1).max(256),
}).strict();
export type AgentDataCall = z.infer<typeof call>;

export const AGENT_RESULT_BYTES = 65_536;

export class AgentDataError extends Error {
  constructor(readonly code: string) { super(code); }
}

export function parseAgentCall(json: string): AgentDataCall {
  if (Buffer.byteLength(json) > 512 * 1024) throw new AgentDataError('INVALID_DATA_REQUEST');
  let value: unknown;
  try { value = JSON.parse(json); } catch { throw new AgentDataError('INVALID_DATA_REQUEST'); }
  const parsed = call.safeParse(value);
  if (!parsed.success) throw new AgentDataError('INVALID_DATA_REQUEST');
  return parsed.data;
}

/** What the account's Data API and this computer's provider host offer the owner. `DataProviders` supplies it. */
interface AgentGateway {
  gateway<T>(body: { dataset?: string; operation?: string; agent?: AgentDataCall['agent']; command: Record<string, unknown> }): Promise<T>;
}

export interface AgentDataPlane extends AgentGateway {
  /** Whether this computer holds the provider. */
  holds(provider: string): Promise<boolean>;
  discover(provider: string): Promise<ProviderCatalog>;
  describeTable(provider: string, namespace: string, table: string): Promise<TableDescription>;
  /** A live dataset of a desktop provider, answered by its owner's host. */
  hostQuery(dataset: string, query: DataQuery): Promise<QueryPage>;
}

/** The write's operation ID: derived from the tool call, so a repeated delivery of one call is applied once. */
export function operationId(callId: string): string {
  return 'agent-' + createHash('sha256').update(callId).digest('base64url').slice(0, 40);
}

interface Described { mode?: string; backing?: { kind?: string; provider?: string } }

async function plane(data: AgentGateway, provider: string): Promise<'cloud' | 'desktop'> {
  const { providers } = await data.gateway<{ providers: Array<{ provider?: unknown; plane?: unknown }> }>({ command: { action: 'listProviders' } });
  const entry = providers.find(item => item.provider === provider);
  if (!entry) throw new AgentDataError('PROVIDER_NOT_FOUND');
  return entry.plane === 'cloud' ? 'cloud' : 'desktop';
}

/** Runs one owner call as the contract's `commands` maps it. Every Agent query and write carries its label for the dataset's audit. */
export async function runAgentCall(data: AgentDataPlane | AgentGateway, { request, agent, callId }: AgentDataCall): Promise<unknown> {
  switch (request.action) {
    // Only a verified, foreground Bot session may use the native confirmation path.
    case 'dataset_create': throw new AgentDataError('DATA_ACCESS_REQUIRED');
    case 'providers': {
      const result = await data.gateway<{ providers: Array<{ plane?: unknown }> }>({ command: { action: 'listProviders' } });
      return 'holds' in data ? result : { ...result, providers: result.providers.filter(row => row.plane === 'cloud') };
    }
    case 'tables': {
      const { provider, namespace } = request;
      if (await plane(data, provider) === 'cloud') {
        return data.gateway({ command: { action: 'discoverProvider', provider, ...(namespace ? { namespace } : {}) } });
      }
      if (!('holds' in data) || !await data.holds(provider)) throw new AgentDataError('PROVIDER_ELSEWHERE');
      const catalog = await data.discover(provider);
      return namespace ? { namespaces: catalog.namespaces.filter(entry => entry.name === namespace) } : catalog;
    }
    case 'describeTable': {
      const { provider, namespace, table } = request;
      if (await plane(data, provider) === 'cloud') return data.gateway({ command: { action: 'describeTable', provider, namespace, table } });
      if (!('holds' in data) || !await data.holds(provider)) throw new AgentDataError('PROVIDER_ELSEWHERE');
      return data.describeTable(provider, namespace, table);
    }
    case 'datasets':
      return data.gateway({ command: { action: 'discover', scope: { kind: 'mine' }, limit: 50, ...(request.after ? { after: request.after } : {}) } });
    case 'describeDataset': return data.gateway({ dataset: request.dataset, command: { action: 'describe' } });
    case 'query': {
      const { dataset, query } = request;
      const described = await data.gateway<Described>({ dataset, command: { action: 'describe' } });
      if (described.mode !== 'live') return data.gateway({ dataset, agent, command: { action: 'query', query } });
      const provider = described.backing?.provider;
      if (typeof provider !== 'string') throw new AgentDataError('NOT_LIVE_DATASET');
      if (await plane(data, provider) === 'cloud') return data.gateway({ dataset, agent, command: { action: 'queryLive', query } });
      if (!('hostQuery' in data)) throw new AgentDataError('PROVIDER_ELSEWHERE');
      // Core never sees a query a desktop host answers, so this computer records it in the dataset's Agent activity.
      const { authorizedDigest, ...page } = await data.hostQuery(dataset, query as DataQuery) as QueryPage & { authorizedDigest: string };
      if (typeof authorizedDigest !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(authorizedDigest)) throw new AgentDataError('DATA_UNAVAILABLE');
      await data.gateway({ dataset, agent, command: { action: 'agentAudit', digest: authorizedDigest, rows: page.rows.length } });
      return page;
    }
    case 'put': case 'patch': {
      const { action, dataset, ...fields } = request;
      return data.gateway({ dataset, operation: operationId(callId), agent, command: { action, ...fields } });
    }
  }
}

/** The cloud agent never constructs a provider host, reads local configuration or opens a socket. */
export function cloudAgentData(teams: DataProviderTeams) {
  return {
    async agent(call: AgentDataCall, signal?: AbortSignal): Promise<unknown> {
      const context = teams.hostContext();
      if (!context) throw new AgentDataError('DATA_SIGNED_OUT');
      return runAgentCall({
        async gateway<T>(body: Parameters<AgentGateway['gateway']>[0]): Promise<T> {
          signal?.throwIfAborted();
          teams.assertHostContext(context);
          const result = await teams.datasets<T>(context.uid, { protocol: DATA_PROTOCOL_VERSION, ...body }, body.operation ? undefined : signal);
          teams.assertHostContext(context);
          return result;
        },
      }, call);
    },
  };
}
