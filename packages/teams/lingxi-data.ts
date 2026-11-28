import type { ReportCapture, ReportDraft, ReportPlan, ReportRequest } from './reports.js';

export type DataScope = { kind: 'personal' } | {
  kind: 'team';
  teamId: string;
  conversationId: string;
  generation: number;
};

/** The v1 requests that remain: Data source and Report commands (replaced by providers and v2 captures in D1). */
export type DataRequest = ReportRequest
  | { scope: DataScope; command: { action: 'datasets' }; operation?: never }
  | { scope: TeamDataScope; command: { action: 'privateSourceOffers' }; operation?: never };

export type TeamDataScope = Extract<DataScope, { kind: 'team' }>;
export type PrivateSourceOffer = { source: string; name: string; sharedBotId: string; botName: string };

/** The inputs a LingXi Data host reads, with their product names. */
export const DATA_SOURCE_KINDS = {
  mysql: 'MySQL', postgres: 'PostgreSQL', sqlite: 'SQLite', mongodb: 'MongoDB', redis: 'Redis', csv: 'CSV', json: 'JSON',
} as const;
export type DataSourceKind = keyof typeof DATA_SOURCE_KINDS;

export interface ManagedDataSource {
  source: string; scope: DataScope; name: string; kind: DataSourceKind;
  enabled: boolean; version: number; requesters: string[];
  pending?: true; desiredEnabled?: boolean;
  grants: { sharedBotId: string; fields: string[]; preset: string }[];
}
export type SourceDraft = { source: string; kind: ManagedDataSource['kind']; fields: string[] };
export type SourceConfiguration = Pick<ManagedDataSource, 'source' | 'scope' | 'name' | 'enabled' | 'requesters' | 'grants'> & { expectedVersion: number };
export type LocalDataSourceCommand =
  | { action: 'import'; kind?: DataSourceKind }
  | { action: 'list' }
  | { action: 'configure'; input: SourceConfiguration }
  | { action: 'captureReport'; source: string; dataset: string; scope: TeamDataScope; plan: ReportPlan }
  | { action: 'details' | 'check' | 'start' | 'stop' | 'preview'; source: string };
export type LocalDataSourceAnswer = SourceDraft | (ManagedDataSource & { running: boolean })[] | { running: boolean }
  | { rows: Record<string, unknown>[] } | (ReportDraft & { capture: ReportCapture }) | null;

export interface VisibleDataSet {
  dataset: string;
  access: 'read' | 'edit' | 'manage';
}
