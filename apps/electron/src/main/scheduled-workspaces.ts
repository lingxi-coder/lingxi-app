import { mkdir, lstat, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export interface ScheduledRunWorkspace {
  directory: string;
  work: string;
  outputs: string;
  memory: string;
}

async function realDirectory(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const metadata = await lstat(path);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error('Scheduled workspace must be a real directory.');
  return realpath(path);
}

const runName = (title: string, runId: string) => {
  const name = title.normalize('NFKC').replace(/[^\p{L}\p{N}-]+/gu, '-').replace(/^-+|-+$/g, '');
  const byteLimit = 255 - Buffer.byteLength(runId) - 1;
  let slug = '', bytes = 0, characters = 0;
  for (const character of name) {
    bytes += Buffer.byteLength(character);
    if (bytes > byteLimit || characters === 48) break;
    slug += character;
    characters++;
  }
  return `${slug.replace(/-+$/u, '') || 'task'}-${runId}`;
};

async function runDirectories(workspaceRoot: string, taskId: string, runId: string, title: string, date: string) {
  const taskKey = createHash('sha256').update(taskId).digest('hex');
  const workspace = await realDirectory(workspaceRoot);
  const cron = await realDirectory(join(workspace, 'cron'));
  const taskRoot = await realDirectory(join(cron, taskKey));
  const runs = await realDirectory(join(taskRoot, 'runs'));
  const day = await realDirectory(join(runs, date));
  const run = join(day, runName(title, runId));
  await mkdir(run, { mode: 0o700 });
  const directory = await realDirectory(run);
  const [work, outputs] = await Promise.all(['work', 'outputs'].map(name => realDirectory(join(directory, name))));
  return { taskRoot, directory, work, outputs };
}

/** The occurrence id and its calendar date are immutable across retries and sleep. */
export function botScheduleWorkspacePath(botWorkspace: string, taskId: string,
  occurrence: { scheduleId: string; scheduledFor: number; timeZone: string; title: string }): string {
  if (!/^[A-Za-z0-9_-]{8,64}$/u.test(taskId) || !/^[A-Za-z0-9_-]{8,64}$/u.test(occurrence.scheduleId)
    || !Number.isSafeInteger(occurrence.scheduledFor) || occurrence.scheduledFor <= 0) throw new Error('INVALID_SCHEDULE_WORKSPACE');
  const parts = new Intl.DateTimeFormat('en-US', { calendar: 'iso8601', numberingSystem: 'latn', timeZone: occurrence.timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(occurrence.scheduledFor);
  const date = ['year', 'month', 'day'].map(type => parts.find(part => part.type === type)?.value).join('-');
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) throw new Error('INVALID_SCHEDULE_WORKSPACE');
  return join(botWorkspace, 'cron', createHash('sha256').update(occurrence.scheduleId).digest('hex'), 'runs', date, runName(occurrence.title, taskId));
}

/** workspaceRoot comes from the engine's product-paths API, which owns branding. */
export async function createScheduledRunWorkspace(workspaceRoot: string, taskId: string, sessionId: string, title: string, now = new Date()): Promise<ScheduledRunWorkspace> {
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  if (!/^[a-f0-9-]{36}$/i.test(sessionId)) throw new Error('Invalid scheduled session ID.');
  const { taskRoot, directory, work, outputs } = await runDirectories(workspaceRoot, taskId, sessionId, title, date);
  const memory = join(taskRoot, 'memory.md');
  try { await writeFile(memory, '', { flag: 'wx', mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const memoryMetadata = await lstat(memory);
  if (!memoryMetadata.isFile() || memoryMetadata.isSymbolicLink()) throw new Error('Scheduled task memory must be a regular file.');
  return { directory, work, outputs, memory };
}

export function scheduledWorkspaceInstructions(workspace: Omit<ScheduledRunWorkspace, 'memory'> & { memory?: string }): string {
  return [
    'Scheduled task workspace:',
    `Use ${JSON.stringify(workspace.work)} for intermediate files, scripts, drafts, and temporary assets.`,
    `Use ${JSON.stringify(workspace.outputs)} for user-facing deliverables. Link saved deliverables from that directory in your final response.`,
    ...(workspace.memory ? [`Task memory: ${JSON.stringify(workspace.memory)}. Read it before working and update it with concise durable notes when useful.`] : []),
    'Answer inline when files are unnecessary. Do not write directly in the home directory.',
  ].join('\n');
}
