import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { preparePlayAssociations } from '../scripts/verify-deep-link-release.mjs';

test('association artifacts use configured iOS and verified direct Android identities', () => {
  const ios = JSON.parse(readFileSync(new URL('../public/.well-known/apple-app-site-association', import.meta.url), 'utf8'));
  const details = ios.applinks.details;
  assert.deepEqual(details.flatMap((item: { appIDs: string[] }) => item.appIDs), ['AZ4AX7J833.com.lingxi.code', 'AZ4AX7J833.com.lingxi.code.full']);
  const project = readFileSync(new URL('../../ios/native/project.yml', import.meta.url), 'utf8');
  assert.match(project, /DEVELOPMENT_TEAM: "AZ4AX7J833"/);
  for (const id of ['com.lingxi.code', 'com.lingxi.code.full']) assert.ok(project.includes(`PRODUCT_BUNDLE_IDENTIFIER: ${id}`));
  const android: Array<{ target: { sha256_cert_fingerprints: string[] } }> = JSON.parse(readFileSync(new URL('../public/.well-known/assetlinks.json', import.meta.url), 'utf8'));
  const direct = [{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: 'com.lingxi.code.direct', sha256_cert_fingerprints: ['88:61:45:6D:EC:29:98:66:09:86:8D:27:94:2D:12:33:29:AE:5E:2C:A3:AA:43:20:54:B6:6A:34:02:98:46:54'] } }];
  const play = new URL('../../../docs/deep-links/android-play-signing-cert.der', import.meta.url);
  const google = JSON.parse(readFileSync(new URL('../../android/native/app/google-services.json', import.meta.url), 'utf8'));
  assert.deepEqual(android, existsSync(play) ? preparePlayAssociations(direct, google, [new X509Certificate(readFileSync(play))]) : direct);
  const firebase = JSON.parse(readFileSync(new URL('../../../firebase.json', import.meta.url), 'utf8'));
  assert.equal(firebase.hosting.site, 'lingxi-5e4b2');
  assert.ok(!firebase.hosting.ignore.includes('**/.*'));
  assert.ok(firebase.hosting.headers.some((entry: { source: string; headers: Array<{key: string; value: string}> }) => entry.source === '/.well-known/**' && entry.headers.some(header => header.key === 'Content-Type' && header.value === 'application/json')));
});

test('association generation preserves Direct, validates the exact Play OAuth registration and is idempotent', () => {
  const direct = [{ target: { package_name: 'com.lingxi.code.direct' } }];
  const cert = { fingerprint: '01:02', fingerprint256: Array(32).fill('AB').join(':') };
  const google = { project_info: { project_id: 'lingxi-5e4b2' }, client: [{
    client_info: { android_client_info: { package_name: 'com.lingxi.code' } },
    oauth_client: [
      { client_type: 1, client_id: 'mobile.apps.googleusercontent.com', android_info: { package_name: 'com.lingxi.code', certificate_hash: '0102' } },
      { client_type: 3, client_id: 'server.apps.googleusercontent.com' }
    ]
  }] };
  const next = preparePlayAssociations(direct, google, [cert]);
  assert.equal(direct.length, 1);
  assert.deepEqual(next[0], direct[0]);
  assert.deepEqual(next[1], { relation: ['delegate_permission/common.handle_all_urls'], target: {
    namespace: 'android_app', package_name: 'com.lingxi.code', sha256_cert_fingerprints: [cert.fingerprint256]
  } });
  assert.deepEqual(preparePlayAssociations(next, google, [cert]), next);
  assert.throws(() => preparePlayAssociations(direct, google, [{ ...cert, fingerprint: '02:03' }]), /not registered/);
  assert.throws(() => preparePlayAssociations(direct, {}, [cert]), /production Play registration/);
});

test('release preflight rejects empty, partial, debug and unverified Android associations', async () => {
  const { validateAndroidReleaseAssociations } = await import('../scripts/verify-deep-link-release.mjs');
  const fingerprint = Array(32).fill('AB').join(':');
  const make = (name: string) => ({ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: name, sha256_cert_fingerprints: [fingerprint] } });
  const certificates = new Map([['com.lingxi.code', new Set([fingerprint])], ['com.lingxi.code.direct', new Set([fingerprint])]]);
  assert.throws(() => validateAndroidReleaseAssociations([], certificates), /no verified signing entries/);
  assert.throws(() => validateAndroidReleaseAssociations([make('com.lingxi.code.debug')], certificates), /configured production package/);
  assert.throws(() => validateAndroidReleaseAssociations([make('com.lingxi.code')], new Map()), /not verified/);
  assert.throws(() => validateAndroidReleaseAssociations([make('com.lingxi.code')], certificates), /Missing production association/);
  validateAndroidReleaseAssociations([make('com.lingxi.code'), make('com.lingxi.code.direct')], certificates);
  validateAndroidReleaseAssociations([make('com.lingxi.code.direct')], certificates, 'direct');
  assert.throws(() => validateAndroidReleaseAssociations([make('com.lingxi.code.direct')], certificates), /Play App Signing/);
  assert.throws(() => validateAndroidReleaseAssociations([make('com.lingxi.code.direct')], new Map(), 'play'), /Play App Signing/);
});
