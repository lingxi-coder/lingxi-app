import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const hub = process.env.FIREBASE_EMULATOR_HUB;
assert.ok(hub, 'Run npm run test:hosting after npm run build');
const { hosting } = await (await fetch(`http://${hub}/emulators`)).json();
const origin = `http://${hosting.host}:${hosting.port}`;
const index = readFileSync('dist/index.html', 'utf8');

async function get(route, status, type, cache) {
  const response = await fetch(origin + route, { redirect: 'manual' });
  assert.equal(response.status, status, route);
  assert.match(response.headers.get('content-type'), type, route);
  assert.equal(response.headers.get('cache-control'), cache, route);
  return response;
}

test('built assets have the expected content, MIME type and immutable lifetime', async () => {
  const assets = readdirSync('dist/assets');
  assert.ok(assets.some(name => name.endsWith('.js')) && assets.some(name => name.endsWith('.css')));
  for (const name of assets) {
    const route = '/assets/' + name;
    const type = name.endsWith('.js') ? /^(application|text)\/javascript\b/u
      : name.endsWith('.css') ? /^text\/css\b/u : name.endsWith('.html') ? /^text\/html\b/u : /^(?!text\/html\b).+/u;
    const response = await get(route, 200, type, 'public,max-age=31536000,immutable');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), readFileSync('dist' + route), route);
  }
});

test('missing chunks and directories return a revalidating 404 without the app shell', async () => {
  for (const route of ['/assets', '/assets/', '/assets/index-DeadBeef.js?v=1', '/assets/chunks/missing.css']) {
    const response = await get(route, 404, /^text\/html\b/u, 'no-cache');
    assert.notEqual(await response.text(), index, route);
  }
});

test('entry points and deep links serve the built app with the appropriate cache policy', async () => {
  for (const route of ['/', '/index.html', '/docs/api-reference', '/remote/host/bots/id', '/teams/join', '/inbox']) {
    const cache = ['/teams/join', '/inbox'].includes(route) ? 'no-store' : 'no-cache';
    const response = await get(route, 200, /^text\/html\b/u, cache);
    assert.equal(await response.text(), index, route);
  }
});
