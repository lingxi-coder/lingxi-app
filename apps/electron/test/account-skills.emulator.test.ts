import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountSkillsStore } from '../src/main/accountSkills.js';

const auth = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const firestore = process.env.FIRESTORE_EMULATOR_HOST;
const demo = 'demo-lingxi-skills';

test('Firestore emulator: same account across devices, compare-and-swap and owner-only access', {
  skip: process.env.GCLOUD_PROJECT !== demo || !auth || !firestore,
}, async () => {
  for (const host of [auth, firestore]) assert.match(host!, /^127\.0\.0\.1:\d+$/);
  const register = async () => {
    const response = await fetch('http://' + auth + '/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({returnSecureToken:true}),
    });
    assert.equal(response.status,200);
    return await response.json() as {localId:string; idToken:string};
  };
  const owner = await register(), other = await register();
  const client = () => new AccountSkillsStore(demo, (url, init) => {
    assert.equal(new URL(String(url)).origin,'https://firestore.googleapis.com');
    return fetch(String(url).replace('https://firestore.googleapis.com', 'http://' + firestore),init);
  });
  const mac = client(), laptop = client();
  const signal = new AbortController().signal;
  const read = () => laptop.request(owner.localId,owner.idToken,signal);
  const skill = {name:'weekly',description:'Test synchronization',body:'整理进度',enabled:true};
  assert.deepEqual(await read(),{revision:null,skills:[]});
  const first = await mac.request(owner.localId,owner.idToken,signal,{revision:null,skills:[skill]});
  assert.deepEqual(await read(),first);
  await assert.rejects(laptop.request(owner.localId,other.idToken,signal),/access/);
  await assert.rejects(laptop.request(owner.localId,other.idToken,signal,{revision:first.revision,skills:[]}),/access/);
  const second = await laptop.request(owner.localId,owner.idToken,signal,{revision:first.revision,skills:[{...skill,enabled:false}]});
  await assert.rejects(mac.request(owner.localId,owner.idToken,signal,{revision:first.revision,skills:[]}),/conflict/);
  assert.deepEqual((await read()).skills,[{...skill,enabled:false}]);
  const path = 'http://' + firestore + '/v1/projects/' + demo + '/databases/(default)/documents/users/' + owner.localId + '/skillLibraries/default';
  const headers = {Authorization:'Bearer ' + owner.idToken, 'Content-Type':'application/json'};
  for (const fields of [{other:{stringValue:'test'}}, {version:{integerValue:'1'},content:{stringValue:'x'.repeat(524289)}}]) {
    assert.equal((await fetch(path,{method:'PATCH',headers,body:JSON.stringify({fields})})).status,403);
  }
  assert.equal((await fetch(path)).status,403);
  assert.equal((await fetch(path.replace('/default','/other'),{headers})).status,403);
  await mac.request(owner.localId,owner.idToken,signal,{revision:second.revision,skills:[]});
  assert.deepEqual((await read()).skills,[]);
});
