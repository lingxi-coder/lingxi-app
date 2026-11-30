import { execFile as execute } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs, parseEnv, promisify } from 'node:util';
import { notificationStartTime } from '../src/notification-cutover.mjs';

const execFile = promisify(execute);
const root = new URL('../../../', import.meta.url);
const region = 'us-central1';
const configuredFile = path => readFile(new URL(path, root), 'utf8');
const loadJSON = async path => JSON.parse(await configuredFile(path));
const lastComponent = resource => resource?.split('/').at(-1);

function indexSignature(group, { queryScope, fields }) {
  const ordered = fields.map(({ fieldPath, order, arrayConfig }) => [fieldPath, order ?? arrayConfig]);
  if (ordered.at(-1)?.[0] !== '__name__')
    ordered.push(['__name__', ordered.at(-1)?.[1] === 'DESCENDING' ? 'DESCENDING' : 'ASCENDING']);
  return JSON.stringify([group, queryScope, ordered]);
}

export function requireNotificationFieldIndexes(fieldOverrides, deployed) {
  for (const fieldPath of ['key', 'retained']) {
    const definition = fieldOverrides.find(field => field.collectionGroup === 'inboxNotices' && field.fieldPath === fieldPath);
    if (!definition?.indexes?.some(index => index.queryScope === 'COLLECTION' && index.order === 'ASCENDING'))
      throw new Error(`Firestore index definition is missing: inboxNotices COLLECTION ${fieldPath}`);

    const config = deployed.find(field => field.name?.endsWith(`/collectionGroups/inboxNotices/fields/${fieldPath}`))?.indexConfig;
    const ready = !config?.usesAncestorConfig && !config?.reverting && config?.indexes?.some(index =>
      index.state === 'READY' && index.queryScope === 'COLLECTION' &&
      index.fields?.some(field => field.fieldPath === fieldPath && field.order === 'ASCENDING'));
    if (!ready) throw new Error(`Firestore field index is missing or building: inboxNotices COLLECTION ${fieldPath}`);
  }
}

async function checkCutover() {
  const { values: { project, phase } } = parseArgs({ options: {
    project: { type: 'string' }, phase: { type: 'string', default: 'before-functions' }
  } });
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u.test(project ?? '') ||
      !['local', 'before-functions', 'after-functions'].includes(phase))
    throw new Error('Use --project <project-id> and --phase local|before-functions|after-functions');

  const config = await loadJSON('firebase.json');
  const { source } = config.functions.find(item => item.codebase === 'backend');
  const database = config.firestore.find(item => item.database === '(default)');
  const dotenv = await configuredFile(`${source}/.env.${project}`).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  const cutover = parseEnv(dotenv).NOTIFICATIONS_START_AT;
  const start = notificationStartTime(cutover);
  if (!Number.isFinite(start))
    throw new Error(`Set NOTIFICATIONS_START_AT in ${source}/.env.${project} before enabling Notifications`);
  console.log(`Notification cutover for ${project} is ${new Date(start).toISOString()}`);
  if (phase === 'local') return;

  const gcloud = async (...args) => (await execFile('gcloud', [...args, '--project', project, '--quiet'], {
    timeout: 45_000, maxBuffer: 16 * 1024 ** 2
  })).stdout;
  const gcloudJSON = async (...args) => JSON.parse(await gcloud(...args, '--format=json'));
  const accessToken = (await gcloud('auth', 'print-access-token')).trim();
  const rulesRead = async path => {
    const response = await fetch(`https://firebaserules.googleapis.com/v1/${path}`, {
      headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(45_000)
    });
    if (!response.ok) throw new Error(`Firebase Rules read failed for ${path} (HTTP ${response.status})`);
    return response.json();
  };
  const { rulesetName } = await rulesRead(`projects/${project}/releases/cloud.firestore`);
  const { source: deployedRules } = await rulesRead(rulesetName);
  const expectedRules = await configuredFile(database.rules);
  if (deployedRules.files.length !== 1 || deployedRules.files[0].content !== expectedRules)
    throw new Error(`The released (default) rules do not match ${database.rules}`);

  const { indexes, fieldOverrides } = await loadJSON(database.indexes);
  const required = indexes.filter(index => index.collectionGroup === 'inboxNotices' ||
    (index.collectionGroup === 'inbox' && index.fields.some(field => field.fieldPath === 'ref.sourceId')));
  const deployed = await gcloudJSON('firestore', 'indexes', 'composite', 'list', '--database', '(default)');
  const ready = new Set(deployed.filter(index => index.state === 'READY').map(index =>
    indexSignature(index.name.split('/').at(-3), index)));
  for (const index of required) {
    if (!ready.has(indexSignature(index.collectionGroup, index)))
      throw new Error(`Firestore index is missing or building: ${index.collectionGroup} ${index.queryScope} ${index.fields.map(field => field.fieldPath).join(', ')}`);
  }
  const fields = await gcloudJSON('firestore', 'indexes', 'fields', 'list',
    '--collection-group', 'inboxNotices', '--database', '(default)');
  requireNotificationFieldIndexes(fieldOverrides, fields);
  console.log('Released Firestore rules and required composite and single-field indexes are ready');
  if (phase === 'before-functions') return;

  const functions = await gcloudJSON('functions', 'list', '--v2', '--regions', region);
  const active = new Map(functions.filter(fn => fn.state === 'ACTIVE').map(fn => [lastComponent(fn.name), fn]));
  const inboxFunctions = [
    'inboxApi', 'teamsApi', 'inboxWork', 'inboxUnreadBackfill', 'pruneNotifications', 'prunePushRegistrations',
    'onNotificationOfferRemoved', 'onInboxNotice', 'onInboxReadBatch', 'onInboxBootstrap', 'onInboxSourceBinding',
    ...['Team', 'Service'].flatMap(scope => ['Conversation', 'Read', 'Member', 'Task', 'Policy']
      .map(trigger => `onInbox${scope}${trigger}`))
  ];
  for (const name of inboxFunctions) {
    const fn = active.get(name);
    if (!fn) throw new Error(`Missing active function ${name} in ${region}`);
    if (fn.serviceConfig.environmentVariables?.NOTIFICATIONS_START_AT !== cutover)
      throw new Error(`${name} has a mismatched NOTIFICATIONS_START_AT`);
  }
  if (functions.some(fn => lastComponent(fn.name) === 'onTeamMessage'))
    throw new Error('Retire onTeamMessage after the authoritative conversation trigger is active');

  for (const [name, concurrency, rate] of [['inboxWork', 16], ['inboxUnreadBackfill', 2, 2]]) {
    const queue = await gcloudJSON('tasks', 'queues', 'describe', name, '--location', region);
    if (queue.state !== 'RUNNING' || queue.rateLimits.maxConcurrentDispatches !== concurrency ||
        (rate !== undefined && queue.rateLimits.maxDispatchesPerSecond !== rate))
      throw new Error(`Queue ${name} is paused or has an unexpected rate limit`);
  }
  const schedule = await gcloudJSON('scheduler', 'jobs', 'describe', `firebase-schedule-pruneNotifications-${region}`,
    '--location', region);
  if (schedule.state !== 'ENABLED') throw new Error('Notification sweep schedule is disabled');
  console.log('Notification functions, queues and sweep schedule are ready');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkCutover().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
