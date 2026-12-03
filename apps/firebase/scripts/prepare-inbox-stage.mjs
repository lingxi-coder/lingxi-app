import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inboxStageFunctions, inboxStageProject } from '../src/inbox-stage-config.mjs';
import { notificationStartTime } from '../src/notification-cutover.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));

export async function prepareInboxStage(output, cutoff) {
  if (!output || !Number.isFinite(notificationStartTime(cutoff)))
    throw new Error('Provide a new output directory and the existing Stage NOTIFICATIONS_START_AT');
  const target = resolve(output);
  await mkdir(target);
  const config = JSON.parse(await readFile(join(root, 'firebase.json'), 'utf8'));
  const { source, codebase, runtime, ignore } = config.functions.find(entry => entry.codebase === 'backend');
  const firestore = config.firestore.filter(db => ['(default)', 'push-notifications'].includes(db.database));
  const backend = join(target, source);
  await mkdir(backend, { recursive: true });
  await cp(join(root, source, 'src'), join(backend, 'src'), { recursive: true });
  await cp(join(root, source, 'package-lock.json'), join(backend, 'package-lock.json'));
  const pkg = JSON.parse(await readFile(join(root, source, 'package.json'), 'utf8'));
  const json = value => JSON.stringify(value, null, 2) + '\n';
  const entry = "export {\n  " + inboxStageFunctions.join(',\n  ') + "\n} from './index.mjs';\n";
  const files = firestore.flatMap(db => [db.rules, db.indexes]);
  await Promise.all([
    writeFile(join(backend, 'src/stage-entry.mjs'), entry),
    writeFile(join(backend, 'package.json'), json({ ...pkg, main: 'src/stage-entry.mjs' })),
    writeFile(join(backend, '.env.' + inboxStageProject), 'NOTIFICATIONS_START_AT=' + cutoff + '\n'),
    writeFile(join(target, 'firebase.json'), json({ functions: [{ source, codebase, runtime, ignore }], firestore })),
    writeFile(join(target, 'functions-selection.txt'),
      inboxStageFunctions.map(name => ['functions', codebase, name].join(':')).join(',') + '\n'),
    ...Array.from(new Set(files), async file => {
      await mkdir(dirname(join(target, file)), { recursive: true });
      await cp(join(root, file), join(target, file));
    })
  ]);
  return target;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = await prepareInboxStage(process.argv[2], process.env.NOTIFICATIONS_START_AT);
  console.log(target);
}
