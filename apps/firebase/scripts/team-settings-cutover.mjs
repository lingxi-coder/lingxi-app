import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { applyTeamsSettingsCutover, planTeamsSettingsCutover } from '../src/team-settings-cutover.mjs';

export async function verifyCutoverTarget({ project, bucket }, {
  environment = process.env, functionsDirectory = new URL('../', import.meta.url),
} = {}) {
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u.test(project ?? '')) throw new Error('TEAM_CUTOVER_PROJECT_ID_REQUIRED');
  const firestoreEmulator = environment.FIRESTORE_EMULATOR_HOST;
  // Firebase Admin also accepts the Google Cloud Storage emulator override.
  const storageEmulator = environment.FIREBASE_STORAGE_EMULATOR_HOST || environment.STORAGE_EMULATOR_HOST;
  if (storageEmulator && !firestoreEmulator) throw new Error('STORAGE_EMULATOR_REQUIRES_FIRESTORE_EMULATOR');
  if (firestoreEmulator && !project.startsWith('demo-')) throw new Error('EMULATOR_REQUIRES_DEMO_PROJECT');
  if (!firestoreEmulator && project.startsWith('demo-')) throw new Error('DEMO_PROJECT_REQUIRES_FIRESTORE_EMULATOR');
  if (bucket && firestoreEmulator && !storageEmulator) throw new Error('EMULATOR_REQUIRES_LOCAL_STORAGE');
  if (!bucket || firestoreEmulator) return;

  const settings = await readFile(new URL(`.env.${project}`, functionsDirectory), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  const configuredBucket = parseEnv(settings).LINGXI_DATASET_PAGES_BUCKET;
  if (!configuredBucket)
    throw new Error(`TEAM_CUTOVER_BUCKET_UNVERIFIED (expected LINGXI_DATASET_PAGES_BUCKET in apps/firebase/.env.${project})`);
  if (bucket !== configuredBucket) throw new Error('TEAM_CUTOVER_BUCKET_MISMATCH');
}

async function main() {
  const { values } = parseArgs({ options: {
    project: { type: 'string' }, bucket: { type: 'string' }, manifest: { type: 'string' },
    apply: { type: 'boolean' }, 'old-writers-stopped': { type: 'boolean' },
  } });
  if (!values.project || !values.manifest) throw new Error('Usage: --project PROJECT --manifest FILE [--bucket BUCKET] [--apply --old-writers-stopped]');
  await verifyCutoverTarget(values);
  const app = initializeApp({ projectId: values.project }), db = getFirestore(app);
  try {
    if (!values.apply) {
      const plan = await planTeamsSettingsCutover(db);
      await writeFile(values.manifest, JSON.stringify({ project: values.project, bucket: values.bucket ?? null, plan }, null, 2) + '\n',
        { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ digest: plan.digest, ...plan.counts }));
    } else {
      const envelope = JSON.parse(await readFile(values.manifest, 'utf8'));
      if (envelope.project !== values.project || envelope.bucket !== (values.bucket ?? null)) throw new Error('TEAM_CUTOVER_TARGET_CHANGED');
      const bucket = values.bucket ? getStorage(app).bucket(values.bucket) : undefined;
      console.log(JSON.stringify(await applyTeamsSettingsCutover(db, envelope.plan, { bucket, writersStopped: values['old-writers-stopped'] })));
    }
  } finally {
    await db.terminate();
    await deleteApp(app);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
