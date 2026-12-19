import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { prepareVisualizationPackage, uploadVisualizationParts, type VisualizationUpload } from '../../../packages/teams/visualization-transfer';
import { CoreLocalAppStore } from '../src/main/local-apps/coreStore';
import { LocalAppCoreClient } from '../src/main/local-apps/coreClient';
import { LocalAppMcpManager } from '../src/main/local-apps/mcp';
import { LocalAppRuntime } from '../src/main/local-apps/runtime';
import { startVisualizationActions } from '../src/main/teams/visualizationActions';

type Call = <T>(path: string, body: Record<string, unknown>) => Promise<T>;
type Config = { run: string; host: string; ca: string; postgres: { user: string; secret: string }; referenceFixture?: string; writeback?: string };
type Oracle = { host: string; ca: string; oracleAddress: string; oraclePort: number;
  postgres: { user: string; secret: string; writerUser: string; writerSecret: string } };
type CardCall = <T>(body: Record<string, unknown>) => Promise<T>;
type OrderSummary = { groups: { region: string; count: number; total: string; reviewed: number }[];
  reference: { url: string; status: string; date: string } };
type SourceCard = { message: string; aliases: string[] };

const root = fileURLToPath(new URL('../../../scripts/tests/release-workflow/', import.meta.url));
const operation = () => randomBytes(16).toString('hex');
const storedFields = { review_status: { type: 'string' }, review_note: { type: 'string' } };
const psqlScript = 'import json,sys; from workflow import psql; print(json.dumps(psql(*json.load(sys.stdin))))';
const exec = promisify(execFile);

export async function startStageReport(options: Config, origin: string, owner: string, token: string, directory: string, call: Call) {
  assert.match(options.run, /^[a-f0-9]{7,12}$/u);
  assert.match(origin, /^https:\/\/lx-release-qa-[a-f0-9]{7,12}\.web\.app$/u);
  assert.ok(process.env.LINGXI_LOCAL_APP_CORE_BIN);
  const id = randomBytes(8).toString('hex'), provider = 'qa_report_' + id, dataset = 'qa_live_' + id;
  const data = <T>(action: string, dataset: string, fields = {}, write = false) =>
    call<T>('/datasets', { protocol: 5, dataset, ...(write ? { operation: operation() } : {}), command: { action, ...fields } });
  const core = new LocalAppCoreClient(process.env.LINGXI_LOCAL_APP_CORE_BIN, directory);
  const store = new CoreLocalAppStore(join(directory, 'local-apps/v2'), core);
  const manager = new LocalAppMcpManager();
  const runtime = new LocalAppRuntime(store, () => {}, { mcp: manager });

  let oracle: Oracle | undefined;
  if (options.writeback) {
    const info = await fs.stat(options.writeback);
    assert.equal(info.mode & 0o077, 0, 'Use an owner-only IAP database fixture');
    oracle = JSON.parse(await fs.readFile(options.writeback, 'utf8')) as Oracle;
    assert.equal(oracle.oracleAddress, '127.0.0.1');
    assert.equal(oracle.host, options.host);
  }
  const sql = (query: string): string[][] => {
    assert.ok(oracle);
    const result = execFileSync('python3', ['-B', '-c', psqlScript], { cwd: root, encoding: 'utf8', timeout: 30_000,
      input: JSON.stringify([oracle, query]), stdio: ['pipe', 'pipe', 'pipe'] });
    return JSON.parse(result);
  };
  const before = oracle ? sql('SELECT region,review_status,review_revision FROM orders WHERE id=7')[0] : undefined;
  const status = before?.[1] === 'accepted' ? 'hold' : 'accepted';
  if (oracle) {
    assert.ok(before);
    assert.equal(before[0], 'west');
    assert.match(before[2]!, /^\d+$/u);
  }
  const deployPolicy = async (flag: string) => {
    const service = new URL(origin).hostname.split('.')[0] + '-gateway';
    await exec('gcloud', ['run', 'services', 'update', service, '--project=lxi-data-https-stg-261119-e3d7',
      '--region=us-central1', flag], { timeout: 180_000 });
  };

  let registered = false, created = false, reviewDataset: string | undefined, databaseDataset: string | undefined;
  let policyInstalled = false, stopActions: (() => void) | undefined, databaseGrant: string | undefined;
  async function close() {
    stopActions?.();
    await runtime.dispose();
    await manager.dispose();
    await core.dispose();
    if (policyInstalled) await deployPolicy('--remove-env-vars=LINGXI_TEAM_VISUALIZATION_APP_ACTIONS');
    if (databaseDataset) await data('delete', databaseDataset, {}, true);
    if (reviewDataset) await data('delete', reviewDataset, {}, true);
    if (created) await data('delete', dataset, {}, true);
    if (registered) await data('removeProvider', '', { provider }, true);
  }

  try {
    await data('registerProvider', '', { provider, name: provider, kind: 'postgres', plane: 'cloud', secret: options.postgres.secret,
      connection: { host: options.host, ca: options.ca, port: 5432, database: 'lingxi_qa', user: options.postgres.user } }, true);
    registered = true;
    const { schema } = await data<{ schema: object }>('describeTable', '', {
      provider, namespace: 'public', table: 'orders', key: ['id'], columns: ['id', 'region', 'total', 'review_status'],
    });
    await data('create', dataset, { schema, mode: 'live', backing: { kind: 'table', provider, namespace: 'public',
      table: 'orders', key: ['id'], partition: 'region' } }, true);
    created = true;
    const source = join(root, 'local-app');
    await fs.mkdir(store.importsRoot, { recursive: true });
    const staged = join(store.importsRoot, randomUUID());
    await fs.mkdir(staged, { mode: 0o700 });
    for (const name of ['lingxi-app.json', 'index.html', 'tools.py']) await fs.copyFile(join(source, name), join(staged, name));
    const app = await store.publish({ staged_path: staged, publication: {
      requestId: randomUUID(), sourceDirectory: source, authoringSessionId: randomUUID(),
    } });
    app.grants = app.manifest.capabilities ?? [];
    await store.save(app);
    const appData = store.dataPath(app.id);
    await fs.mkdir(appData, { recursive: true, mode: 0o700 });
    await fs.writeFile(join(appData, 'fixture.json'), JSON.stringify({
      origin, dataset, readToken: token, referenceFixture: options.referenceFixture,
      ...(oracle ? { host: oracle.host, ca: oracle.ca, oracleAddress: oracle.oracleAddress, partitions: [before![0]],
        postgres: { port: oracle.oraclePort, psql: 'psql', writerUser: oracle.postgres.writerUser, writerSecret: oracle.postgres.writerSecret } } : {}),
    }), { mode: 0o600 });
    await runtime.start(app.id);
    const reportTool = manager.tools(id => id === app.id).find(tool => tool.description?.includes(' / order_report\n'));
    assert.ok(reportTool);
    assert.ok(!manager.tools().some(tool => tool.description?.includes(' / apply_review\n')));
    const localApps = { list: async () => [{ id: app.id, name: app.manifest.name }],
      tools: manager.tools.bind(manager), call: manager.call.bind(manager) };
    const reviewForm = await fs.readFile(join(root, 'report.html'), 'utf8');
    const html = oracle ? reviewForm.replace("review_status: 'accepted'", `review_status: '${status}'`)
      : reviewForm.replace(/<button id="review-postgres"[^\n]+\n/, '').replace(/  bindReview\('#review-postgres'[^\n]+\n/, '');

    async function approveReportBinding(teamId: string, conversationId: string): Promise<SourceCard> {
      reviewDataset = 'qa_review_' + id;
      await data('create', reviewDataset, { schema: { type: 'object', additionalProperties: false,
        required: Object.keys(storedFields), properties: storedFields } }, true);
      await data('put', reviewDataset, { record: 'order_7', expectedRevision: 0, schemaVersion: 1, partition: 'west',
        value: { review_status: 'open', review_note: '' } }, true);
      const viz = <T>(request: Record<string, unknown>) => call<T>('/visualizations', { teamId, conversationId, generation: 1, ...request });
      const bindings: Record<string, unknown>[] = [{ kind: 'share', alias: 'reviewDataset', dataset: reviewDataset, mode: 'edit' }];
      if (oracle && before) {
        databaseDataset = 'qa_review_db_' + id;
        const properties = { ...storedFields, review_revision: { type: 'integer' } };
        await data('create', databaseDataset, { schema: { type: 'object', additionalProperties: false,
          required: Object.keys(properties), properties } }, true);
        await data('put', databaseDataset, { record: 'order_7', expectedRevision: 0, schemaVersion: 1, partition: before[0],
          value: { review_status: before[1], review_note: '', review_revision: Number(before[2]) } }, true);
        // A human approves an exact grant before a Bot can inherit it for a new card.
        bindings.push({ kind: 'share', alias: 'orderDatabase', dataset: databaseDataset, mode: 'edit' });
      }
      const transfer = await prepareVisualizationPackage({ title: 'Approved QA review data', html: '<h2>Approved review fields</h2>', assets: {} });
      const { audienceDigest } = await viz<{ audienceDigest: string }>({ action: 'audience' });
      const publish = { action: 'publish', operation: operation(), audienceDigest, package: transfer.package, bindings };
      const plan = await viz<VisualizationUpload>({ ...publish, stage: 'prepare' });
      assert.equal(plan.status, 'uploading');
      await uploadVisualizationParts(viz, transfer, plan);
      const result = await viz<{ status: string }>({ ...publish, stage: 'commit' });
      assert.equal(result.status, 'published');
      if (databaseDataset) {
        const published = await viz<{ bindings: { alias: string; grant: string }[] }>({ action: 'open', message: plan.message, version: plan.version });
        const approval = published.bindings.find(item => item.alias === 'orderDatabase');
        assert.ok(approval?.grant);
        databaseGrant = approval.grant;
        const allowed = (appId: string, digest: string) => appId === app.id && digest === app.releaseDigest;
        const tool = manager.tools(allowed, 'visualization').find(item => item.description?.includes(' / apply_review\n'));
        assert.ok(tool && app.releaseDigest);
        const scope = { teamId, conversationId, owner, appId: app.id, releaseDigest: app.releaseDigest, tool: tool.name };
        const policy = { ...scope, dataset: databaseDataset, grant: approval.grant,
          alias: approval.alias, fields: Object.keys(storedFields), revisionField: 'review_revision' };
        await deployPolicy('--update-env-vars=^~^LINGXI_TEAM_VISUALIZATION_APP_ACTIONS=' + JSON.stringify([policy]));
        policyInstalled = true;
        stopActions = startVisualizationActions([scope], {
          apps: { mcpCall: manager.call.bind(manager), mcpTools: manager.tools.bind(manager) },
          account: () => ({ uid: owner, epoch: 1 }),
          command<T>(uid: string, envelope: Record<string, unknown>, signal: AbortSignal) {
            assert.equal(uid, owner);
            signal.throwIfAborted();
            return call<T>('/visualizations', envelope.request as Record<string, unknown>);
          },
        }, () => console.log(JSON.stringify({ event: 'qa_writeback_poll_retry' })));
      }
      return { message: plan.message, aliases: bindings.map(binding => String(binding.alias)) };
    }

    async function writeDatabase(card: CardCall, note: string, approved?: Record<string, unknown>) {
      assert.ok(before && databaseDataset);
      const alias = 'orderDatabase', record = 'order_7';
      const changes = { review_note: note, review_status: status };
      let request = approved;
      if (request) {
        assert.equal(request.action, 'data');
        assert.equal(request.alias, alias);
        const patch = request.request as Record<string, unknown>;
        assert.equal(patch.action, 'patch');
        assert.equal(patch.record, record);
        assert.equal(patch.partition, before[0]);
        assert.deepEqual(patch.changes, changes);
      } else {
        const snapshot = await card<{ data: { records: { partition: string; reference: { revision: number } }[] }; schemaVersion: number }>({
          action: 'data', alias, request: { action: 'read', record },
        });
        const row = snapshot.data.records[0]!;
        assert.equal(row.partition, before[0]);
        request = { action: 'data', alias, operation: operation(), request: {
          action: 'patch', record, partition: row.partition, expectedRevision: row.reference.revision,
          schemaVersion: snapshot.schemaVersion, changes,
        } };
      }
      const payload = request;
      const deadline = Date.now() + 30_000;
      const send = () => card<{ status: string; operation: string }>(payload);
      let result = await send();
      while (result.status === 'pending' && Date.now() < deadline) {
        await sleep(400);
        result = await send();
      }
      assert.equal(result.status, 'applied');
      assert.match(result.operation, /^[A-Za-z0-9_-]{43}$/u);
      assert.deepEqual(await send(), result);
      const revision = Number(before[2]) + 1;
      const persisted = sql(`SELECT review_status,review_note,review_revision,
        (SELECT count(*) FROM order_review_receipts WHERE operation='${result.operation}') FROM orders WHERE id=7`);
      assert.deepEqual(persisted, [[status, note, String(revision), '1']]);
      return { revision, reviewedDelta: status === 'accepted' ? 1 : -1 };
    }

    async function revokeDatabase() {
      assert.ok(databaseDataset && databaseGrant);
      await data('revokeShare', databaseDataset, { grant: databaseGrant }, true);
    }

    function modelHtml(summary: OrderSummary) {
      assert.ok(Array.isArray(summary.groups) && summary.groups.length === 3);
      const rows = summary.groups.map(({ region, count, total, reviewed }) => {
        assert.match(region, /^(east|north|west)$/u);
        assert.match(total, /^\d+\.\d{2}$/u);
        assert.equal(count, 40);
        assert.ok(Number.isSafeInteger(reviewed));
        return `<li data-region="${region}" data-count="${count}" data-total="${total}" data-reviewed="${reviewed}">${region} · ${count} orders · ${total} · ${reviewed} reviewed</li>`;
      });
      assert.equal(summary.reference.status, 'available');
      assert.match(summary.reference.date, /^\d{4}-\d{2}-\d{2}$/u);
      assert.equal(summary.reference.url, 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml');
      return `<ul>${rows.join('')}</ul><p data-source-date="${summary.reference.date}">${summary.reference.url}</p>${html}`;
    }

    async function structuredModelReport(endpoint: string, model: string, summary: OrderSummary, source: SourceCard) {
      const html = modelHtml(summary);
      const facts = Object.fromEntries(summary.groups.map(({ region, ...values }) => [region, values]));
      const exactFields = (values: Record<string, string | number>) => ({
        type: 'object',
        properties: Object.fromEntries(Object.entries(values).map(([key, value]) => [
          key, { type: typeof value === 'number' ? 'integer' : 'string', enum: [value] },
        ])),
        required: Object.keys(values),
        additionalProperties: false,
      });
      const schema = {
        type: 'object',
        properties: {
          facts: { type: 'object', properties: Object.fromEntries(
            Object.entries(facts).map(([region, values]) => [region, exactFields(values)])),
          required: Object.keys(facts), additionalProperties: false },
          reference: exactFields(summary.reference),
          headline: { type: 'string' },
          observation: { type: 'string' },
        },
        required: ['facts', 'reference', 'headline', 'observation'],
        additionalProperties: false,
      };
      const response = await fetch(endpoint + '/v1/chat/completions', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(75_000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, stream: false, temperature: 0, seed: 42, max_tokens: 800, reasoning_effort: 'none',
          messages: [
            { role: 'system', content: 'Write a concise order report. Copy the supplied facts and reference exactly. Write a short headline and an observation that names the region with the highest total and cites its exact total.' },
            { role: 'user', content: JSON.stringify({ facts, reference: summary.reference }) },
          ],
          response_format: { type: 'json_schema', json_schema: { name: 'order_report', strict: true, schema } },
        }),
      });
      assert.ok(response.ok, 'The live model rejected the structured report request');
      const completion = await response.json();
      assert.equal(completion.choices[0]?.finish_reason, 'stop');
      const authored = JSON.parse(completion.choices[0].message.content);
      assert.deepEqual(authored.facts, facts);
      assert.deepEqual(authored.reference, summary.reference);
      assert.ok(typeof authored.headline === 'string' && authored.headline.trim() && authored.headline.length <= 140);
      assert.ok(typeof authored.observation === 'string' && authored.observation.trim() && authored.observation.length <= 360);
      const highest = summary.groups.reduce((a, b) => Number(a.total) > Number(b.total) ? a : b);
      assert.ok(authored.observation.toLowerCase().includes(highest.region) && authored.observation.includes(highest.total),
        'The report observation must name the region with the highest total and cite the total');
      const escapeText = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
      return {
        title: 'QA scheduled order report',
        html: '<h2>' + escapeText(authored.headline) + '</h2><p>' + escapeText(authored.observation) + '</p>' + html,
        bindings: source.aliases.map(alias => ({ alias, messageId: source.message, sourceAlias: alias })),
      };
    }

    function readInstructions() {
      return 'Start with one TeamLocalAppCall using ' + JSON.stringify({ app: app.id, tool: reportTool.name, arguments: {} })
        + '. Wait for the current order totals and ECB reference before preparing the report.';
    }

    function authoringInstructions(source: SourceCard) {
      const bindings = source.aliases.map(alias => ({ alias, messageId: source.message, sourceAlias: alias }));
      return [
        'The preceding tool response contains the report data. Use that response for this publication.',
        'Call TeamVisualization with title "QA scheduled order report". Use its html argument to show the three returned groups and the reference URL and date. Copy the latest values exactly.',
        'For each group render <li data-region="REGION" data-count="COUNT" data-total="TOTAL" data-reviewed="REVIEWED"> with the actual values in that attribute order.',
        `Use this exact bindings array: ${JSON.stringify(bindings)}. Append this approved interaction form verbatim to the html:`,
        html,
        'Stop after publishing the visualization and a brief summary. The viewer must perform any writes through the form.',
      ].join('\n');
    }

    return { app, localApps, title: 'QA scheduled order report', reportTool: reportTool.name, approveReportBinding, readInstructions, authoringInstructions, structuredModelReport, modelHtml, close,
      writeDatabase: oracle ? writeDatabase : undefined, revokeDatabase,
      read: (record = 'order_7') => data<{ reference: { revision: number }; value: { review_note: string } }>('latest', reviewDataset!, { record }) };
  } catch (error) {
    await close();
    throw error;
  }
}
