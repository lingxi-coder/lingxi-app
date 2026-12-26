// One private stdio connection per storage channel. No file handle or ACL verdict
// survives a request. Only the native helper makes authorization decisions.
import { parentPort, workerData } from 'node:worker_threads';
import { spawn } from 'node:child_process';

const child = spawn(workerData, ['--windows-bot-storage'], {
  windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
});
let pending;
let data = '';
let failed = false;

function complete({ words, id }, value, failure = -1) {
  if (id !== undefined) {
    parentPort.postMessage({ id, value, failed: failure === -2 });
    return;
  }
  // Publish the length last. Zero means pending, negative means refusal.
  for (let i = 0; i < value.length; ++i) words[i + 1] = value.charCodeAt(i);
  Atomics.store(words, 0, value.length || failure);
  Atomics.notify(words, 0);
}

function stop() {
  if (failed) return;
  failed = true;
  if (pending) complete(pending, '', -2);
  pending = undefined;
  child.kill();
}

child.on('error', stop);
child.on('close', stop);
child.stdin.on('error', stop);
child.stdout.on('error', stop);
child.stdout.setEncoding('utf8');
child.stdout.on('data', chunk => {
  data += chunk;
  if (!pending || data.length > 40) return stop();
  if (!data.includes('\n')) return;
  const reply = data.slice(0, -1);
  if (!data.endsWith('\n') || !/^(?:DENIED|[0-9]{1,10}:[0-9]{1,20})$/.test(reply)) return stop();
  const request = pending;
  pending = undefined;
  data = '';
  complete(request, reply === 'DENIED' ? '' : reply);
});

parentPort.on('message', request => {
  if (failed || pending) return complete(request, '', -2);
  pending = request;
  const { kind, path } = request;
  child.stdin.write(JSON.stringify([kind, path]) + '\n');
});
parentPort.on('close', stop);
