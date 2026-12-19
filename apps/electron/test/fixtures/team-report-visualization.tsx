import { useMemo } from 'react';
import { VisualizationMessage } from '../../../../packages/teams/VisualizationMessage';
import { prepareVisualizationPackage } from '../../../../packages/teams/visualization-transfer';
import type { TeamsApi } from '../../../../packages/teams';
import html from '../../../../scripts/tests/release-workflow/report.html?raw';

const title = 'Scheduled order report';
const transfer = prepareVisualizationPackage({ title, html, assets: {} });
const bindings = ['orderDatabase', 'reviewDataset'].map(alias => ({
  alias, mode: 'edit' as const, grant: alias + 'Grant', reference: { kind: 'dataset' as const, dataset: alias },
}));
const scope = { teamId: 'qa_team', conversationId: 'qa_orders', generation: 1 };
const visualization = { title, reference: { kind: 'pageVersion' as const, page: 'viz_report', version: '1'.repeat(64) }, bindings };

export function TeamReportVisualization({ readOnly }: { readOnly: boolean }) {
  const api = useMemo(() => {
    const writes: { alias: string; operation: string; changes: unknown }[] = [];
    const data = new Map(bindings.map(({ alias }) => [alias, { review_status: 'open', review_note: '' }]));
    Object.assign(window, { reviewFixture: { writes, readOnly } });
    return {
      async datasets<T>(body: Record<string, unknown>): Promise<T> {
        const request = body.request as Record<string, unknown>;
        if (request.action === 'open') return {
          package: (await transfer).package, bindings, state: { version: 0, privateContent: null, modelContent: null },
        } as T;
        if (request.action === 'readPart') {
          const bytes = new Uint8Array(await (await transfer).readPart(Number(request.index)));
          return { data: btoa(String.fromCharCode(...bytes)) } as T;
        }
        if (request.action === 'checkBatch') return { active: [true] } as T;
        const alias = String(request.alias);
        const verb = request.request as { action: string; changes?: { review_status: string; review_note: string } };
        if (request.action === 'data' && verb.action === 'read' && data.has(alias)) return {
          access: readOnly ? 'live' : 'edit', schemaVersion: 1,
          data: { records: [{ partition: 'west', reference: { record: 'order_7', revision: 1 },
            value: data.get(alias), archived: false }] },
        } as T;
        if (request.action === 'data' && verb.action === 'patch' && !readOnly && verb.changes && data.has(alias)) {
          data.set(alias, verb.changes);
          writes.push({ alias, operation: String(request.operation), changes: verb.changes });
          return { status: 'applied' } as T;
        }
        throw new Error('DATA_ACCESS_REQUIRED');
      },
    } as TeamsApi;
  }, [readOnly]);
  return <VisualizationMessage api={api} scope={scope} visualization={visualization} online locale="en" />;
}
