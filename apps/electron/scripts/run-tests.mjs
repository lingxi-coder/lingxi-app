import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { availableParallelism, freemem } from 'node:os';
import { fileURLToPath } from 'node:url';

// Reviewed pure unit suites only. New files and suites using native helpers,
// windows, shared state or ports stay serial until explicitly reviewed.
const independent = new Set([
  'base64-validation', 'bot-form', 'bot-leave-guard', 'bot-project-dir-name',
  'bot-scope-channels', 'bot-task-envelope', 'bot-workspace-requests-ui',
  'collapseStore', 'conversation-catalog', 'conversation-layout', 'cron-management',
  'custom-provider-connection-draft', 'custom-provider-draft', 'custom-provider-import',
  'decision-input-budget', 'deep-links', 'desktop-protocol-disposition',
  'errors', 'file-mentions', 'fusion-strategy', 'git-activity', 'git-scope',
  'imageInput', 'inbox-assistant-reading', 'local-app-chat', 'local-app-data-binding',
  'loop-fold', 'message-origin', 'model-picker-placement', 'narration-collapse',
  'notification-presentation', 'plan-documents', 'plugin-install-counts',
  'popup-menu', 'provider-identity', 'provider-model', 'provider-protocol',
  'roving-index', 'scheduled-task-draft', 'settings-label', 'settings-rows',
  'side-chat-state', 'side-chat-sync', 'sidebar-mode', 'slash-command-output',
  'slash-commands', 'slash-dispatch', 'slash-image-restoration', 'stage-streaming',
  'submitted-session-catalog', 'teams-chat-source', 'theme-preference',
  'usage-dashboard', 'voice-flow-segmenter', 'voice-preferences',
].map(name => name + '.test.ts'));

export function testGroups(files) {
  const serial = [], parallel = [];
  // Preserve the previous glob order within the serial group.
  const names = files.filter(name => !name.startsWith('.')).sort();
  for (const suffix of ['.test.ts', '.test.mjs']) {
    for (const file of names) {
      if (file.endsWith(suffix)) (independent.has(file) ? parallel : serial).push('test/' + file);
    }
  }
  return { serial, parallel };
}

export function workerCount(cores, bytes) {
  // Reserve 1 GiB for the runner and allow 1 GiB per worker.
  return Math.max(1, Math.min(4, cores, Math.floor(bytes / 2 ** 30) - 1));
}

function run() {
  const groups = testGroups(readdirSync('test'));
  const workers = workerCount(availableParallelism(), process.availableMemory?.() ?? freemem());
  if (!groups.parallel.length && !groups.serial.length) throw new Error('No Electron tests discovered');
  for (const [files, concurrency] of [[groups.parallel, workers], [groups.serial, 1]]) {
    if (!files.length) continue;
    const result = spawnSync(process.execPath, [
      '--no-experimental-webstorage',
      '--import', '../../packages/bridge-client/node_modules/tsx/dist/loader.mjs',
      '--import', './test/register-css-test-loader.mjs',
      '--test', '--test-reporter=tap', '--test-concurrency=' + concurrency,
      ...process.argv.slice(2), ...files,
    ], { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.signal) return 1;
    if (result.status) process.exitCode = result.status;
  }
  return process.exitCode ?? 0;
}

if (process.argv[1] && existsSync(process.argv[1])
  && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  process.exitCode = run();
}
