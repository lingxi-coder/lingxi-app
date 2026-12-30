import { RemoteRpcError, systemClock } from '@lingxi/bridge-client/remote';
import { RemoteCommands } from '../src/main/remoteControl/remoteCommands.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DecisionHost } from '../src/main/decision.js';
import { fixtureAccountSnapshot } from './fixtures/provider-accounts-mock.js';
import { decisionModelChoices } from '../src/shared/decisionModels.js';
import { DECISION_MODEL_ID, parseDecisionConfiguration, type DecisionResult, type DecisionSnapshot } from '../src/shared/decision.js';
const configuration = { source: 'custom' as const, protocol: 'typesafe_systemone' as const, endpoint: 'http://127.0.0.1:8000/v1/systemone', model: 'laya' };
const input = { state: 'test', questions: { answer: { type: 'binary' as const, instructions: 'Is it valid?' } } };
const result: DecisionResult = { state_revision: 0, answers: { answer: { type: 'binary', probability: 0.8 } }, usage: { input_tokens: null, output_tokens: null }, actual_model: 'test', elapsed_ms: 1 };
function fixture(execute?: (value: unknown, signal: AbortSignal) => Promise<DecisionResult>) {
 const directory = mkdtempSync(join(tmpdir(), 'lingxi-decision-')); const secrets = new Map<string,string>(); const changes: DecisionSnapshot[] = []; let envelope: unknown;
 const broker = { delete: async (id: string) => { secrets.delete(id); }, preview: async (id: string) => ({ providerId:id,configured:secrets.has(id) }), set: async (id: string,key:string) => { assert.match(id, /^[a-z0-9][a-z0-9._-]{0,63}$/); secrets.set(id,key); return { providerId:id,configured:true }; }, resolve:async(id:string)=>secrets.get(id) };
 const options: ConstructorParameters<typeof DecisionHost>[0] = {userData:directory,isPackaged:false,resourcesPath:directory,broker,providerSettings:async()=>({}),changed:(value:DecisionSnapshot)=>changes.push(value),execute:execute ?? (async (value:unknown)=>{envelope=value;return result;})};
 return { broker, options, holdCredential: () => { broker.resolve = async () => new Promise<string | undefined>(() => undefined); }, host:new DecisionHost(options),reopen:()=>new DecisionHost(options),directory,secrets,changes,envelope:()=>envelope,clean:()=>rmSync(directory,{recursive:true,force:true})};
}
test('global settings survive restart and reject stale saves; secrets stay private',async()=>{
 const f=fixture();try {
  const initial=await f.host.snapshot();assert.deepEqual(initial.providers,[]);
  const saved=await f.host.command(1,{action:'save',revision:initial.revision,configuration,credential:'test-private-key'}) as DecisionSnapshot;
  assert.equal(saved.providers[0].credentialConfigured,true);assert.equal(f.changes.length,1);
  assert.deepEqual(await f.reopen().snapshot(),saved);
  assert.ok(!readFileSync(join(f.directory,'decision.json'),'utf8').includes('test-private-key'));
  assert.ok(!JSON.stringify(saved).includes('test-private-key'));
  await assert.rejects(f.host.command(1,{action:'activate',revision:initial.revision,providerId:null}),/changed/);
  await f.host.command(1,{action:'evaluate',operationId:'test-operation',input});
  assert.equal((f.envelope() as {credential:string}).credential,'test-private-key');
 }finally{f.clean();}
});
test('changing endpoint never forwards an old credential to the new server',async()=>{
 const f=fixture();try {await f.host.command(1,{action:'save',revision:'initial',configuration,credential:'secret'});
 const state=await f.host.snapshot();await f.host.command(1,{action:'save',revision:state.revision,providerId:state.activeProviderId,configuration:{...configuration,endpoint:'http://localhost:9000/v1/systemone'}});
 await f.host.command(1,{action:'evaluate',operationId:'operation',input});assert.equal((f.envelope() as {credential:unknown}).credential,null);
 }finally{f.clean();}
});
test('an interrupted settings save removes its new secret and preserves the saved binding', async () => {
 const f=fixture(); try {
  const saved=await f.host.command(1,{action:'save',revision:'initial',configuration,credential:'original'}) as DecisionSnapshot;
  await assert.rejects(f.host.command(1,{action:'save',revision:saved.revision,providerId:saved.activeProviderId,configuration,credential:'replacement'},()=>{throw new Error('Window navigated');}),/navigated/);
  assert.equal(f.secrets.size,1); assert.deepEqual([...f.secrets.values()],['original']);
  assert.deepEqual(await f.host.snapshot(),saved);
 } finally { f.clean(); }
});
test('renderer cancellation discards late results',async()=>{
 let release!:(value:DecisionResult)=>void;const f=fixture(async()=>new Promise(resolve=>{release=resolve;}));try {
  await f.host.command(1,{action:'save',revision:'initial',configuration});const pending=f.host.command(1,{action:'evaluate',operationId:'operation',input});
  await f.host.command(2,{action:'cancel',operationId:'operation'});await f.host.command(1,{action:'cancel',operationId:'operation'});release(result);await assert.rejects(pending,/cancelled/);
 }finally{f.clean();}
});
test('corrupt settings are preserved and unsupported protocols and credential URLs are rejected',async()=>{
 const f=fixture();try {writeFileSync(join(f.directory,'decision.json'),'{broken');await assert.rejects(f.host.snapshot());await assert.rejects(f.host.command(1,{action:'save',revision:'initial',configuration}));assert.equal(readFileSync(join(f.directory,'decision.json'),'utf8'),'{broken');
  for(const endpoint of ['file:///tmp/test','http://user:secret@localhost/v1/systemone','https://localhost/x?key=secret'])assert.throws(()=>parseDecisionConfiguration({...configuration,endpoint}));
  assert.throws(()=>parseDecisionConfiguration({...configuration,protocol:'openai_chat'}));
  assert.throws(()=>parseDecisionConfiguration({...configuration,source:['openai']}));
  assert.throws(()=>parseDecisionConfiguration({...configuration,protocol:['openai_decisions']}));
 }finally{f.clean();}
});

test('cancellation also terminates a stalled credential lookup before any dispatch', async () => {
 const f=fixture(); try {
  await f.host.command(1,{action:'save',revision:'initial',configuration,credential:'secret'});
  f.holdCredential(); const pending=f.host.command(1,{action:'evaluate',operationId:'lookup',input});
  await f.host.command(1,{action:'cancel',operationId:'lookup'});
  await assert.rejects(pending,/cancelled/); assert.equal(f.envelope(),undefined);
 } finally { f.clean(); }
});

test('cancelled credential preparations retain admission until the underlying work settles', async () => {
 const f=fixture(); const release: Array<() => void> = []; let lookups=0;
 try {
  await f.host.command(1,{action:'save',revision:'initial',configuration,credential:'secret'});
  const original=f.broker.resolve;
  f.broker.resolve=async()=>{lookups++;return new Promise<string>(resolve=>release.push(()=>resolve('secret')));};
  for(let index=0;index<8;index++) {
   const operationId=`lookup-${index}`;
   const pending=f.host.command(1,{action:'evaluate',operationId,input});
   await f.host.command(1,{action:'cancel',operationId});
   await assert.rejects(pending,/cancelled/);
  }
  await assert.rejects(f.host.command(1,{action:'evaluate',operationId:'overflow',input}),/busy/);
  assert.equal(lookups,8); assert.equal(f.envelope(),undefined);
  for(const finish of release.splice(0)) finish();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.envelope(),undefined,'late credential completion must not dispatch cancelled work');
  f.broker.resolve=original;
  await f.host.command(1,{action:'evaluate',operationId:'recovered',input});
  assert.ok(f.envelope(),'settled preparations release their capacity');
 } finally { for(const finish of release) finish(); f.clean(); }
});

test('saved-account evaluation requests only the configured API-key account', async () => {
 const f = fixture();
 const directory = fixtureAccountSnapshot(['openai']);
 const id = directory.accounts[0].accountId;
 let selected: string | undefined;
 try {
  f.options.directory = {
    snapshot: async () => directory,
    launchApiKeyAccount: async accountId => {
      selected = accountId;
      return {providerAccounts:directory,providerAccountCredentials:{[accountId]:{identity_generation:1,credential_revision:3,kind:{kind:'api_key',key:'selected-key'}}}};
    }
  };
  const config = {source:'openai',protocol:'openai_decisions',endpoint:'https://api.openai.com/v1/decisions',model:'gpt-6-luna',accountId:id};
  await assert.rejects(f.host.command(1,{action:'save',revision:'initial',configuration:{...config,model:'chat'}}),/Unsupported/);
  await f.host.command(1,{action:'save',revision:'initial',configuration:config});
  await f.host.command(1,{action:'evaluate',operationId:'selected',input});
  assert.equal(selected,id);
  assert.equal((f.envelope() as {credential:string}).credential,'selected-key');
 } finally { f.clean(); }
});

test('tool cancellation reaches the global service and discards a late backend result', async () => {
 let release!:(value:DecisionResult)=>void; let observed:AbortSignal|undefined;
 const f=fixture(async(_value,signal)=>{observed=signal;return new Promise(resolve=>{release=resolve;});});
 try {
  assert.equal(await f.host.isConfigured(),false);
  await f.host.command(1,{action:'save',revision:'initial',configuration});
  assert.equal(await f.host.isConfigured(),true);
  const controller=new AbortController();const pending=f.host.evaluateTool(input,controller.signal,30_000);
  controller.abort();await assert.rejects(pending,/cancelled/);assert.equal(observed?.aborted,true);
  release(result);
 } finally {f.clean();}
});


test('removing the active provider revokes discovery immediately even while credential cleanup is pending', async () => {
 const f=fixture(); let release!:()=>void;
 try {
  const saved=await f.host.command(1,{action:'save',revision:'initial',configuration,credential:'secret'}) as DecisionSnapshot;
  const cleanup=new Promise<void>(resolve=>{release=resolve;});const remove=f.broker.delete;
  f.broker.delete=async id=>{await cleanup;await remove(id);};
  let notified=false;f.host.onConfigurationChanged(()=>{notified=true;});
  const pending=f.host.command(1,{action:'remove',revision:saved.revision,providerId:saved.activeProviderId});
  assert.equal(notified,true);assert.equal(await f.host.isConfigured(),false);
  release();await pending;
 } finally { release?.();f.clean(); }
});

test('single-provider files cannot activate a service, resolve a credential or be overwritten', async () => {
  const f = fixture();
  try {
    const path = join(f.directory, 'decision.json');
    const credentialRef = 'decision.' + 'a'.repeat(48);
    f.secrets.set(credentialRef, 'untouched');
    let previews = 0;
    f.broker.preview = async () => { previews++; throw Error('unexpected preview'); };
    for (const value of [{ configuration, credentialRef }, { configuration: null }]) {
      const text = JSON.stringify({ revision: 'unsupported', ...value });
      writeFileSync(path, text);
      await assert.rejects(f.host.snapshot(), /Invalid Decision settings/);
      await assert.rejects(f.host.command(1, { action: 'save', revision: 'unsupported', configuration }), /Invalid Decision settings/);
      assert.equal(readFileSync(path, 'utf8'), text);
      assert.equal(previews, 0);
      assert.deepEqual([...f.secrets.values()], ['untouched']);
      assert.deepEqual(f.changes, []);
    }
  } finally { f.clean(); }
});

test('dedicated credentials remain isolated when adding, testing and switching providers', async () => {
  const f = fixture();
  try {
    const original = await f.host.command(1, {
      action: 'save', revision: 'initial', configuration, credential: 'original',
    }) as DecisionSnapshot;
    assert.equal(original.activeProviderId, original.providers[0].id);
    assert.equal(original.providers[0].credentialConfigured, true);

    // Even identical endpoints have separate credentials and provider identities.
    const added = await f.host.command(1, {
      action: 'save', revision: original.revision, configuration: { ...configuration, name: 'Second' }, credential: 'second',
    }) as DecisionSnapshot;
    assert.equal(added.providers.length, 2);
    assert.equal(added.activeProviderId, original.activeProviderId);
    const second = added.providers[1];
    assert.notEqual(second.id, original.activeProviderId);
    assert.deepEqual(await f.reopen().snapshot(), added);
    assert.equal(f.secrets.size, 2);
    await f.host.command(1, { action: 'evaluate', operationId: 'test-second', input, providerId: second.id });
    assert.equal((f.envelope() as { credential: string }).credential, 'second');
    await f.host.evaluateTool(input, new AbortController().signal, 1000);
    assert.equal((f.envelope() as { credential: string }).credential, 'original');

    const activated = await f.host.command(1, { action: 'activate', revision: added.revision, providerId: second.id }) as DecisionSnapshot;
    await assert.rejects(f.host.command(1, { action: 'remove', revision: added.revision, providerId: second.id }), /changed/);
    await f.host.evaluateTool(input, new AbortController().signal, 1000);
    assert.equal((f.envelope() as { credential: string }).credential, 'second');

    const disabled = await f.host.command(1, { action: 'activate', revision: activated.revision, providerId: null }) as DecisionSnapshot;
    assert.equal(disabled.providers.length, 2);
    assert.equal(f.secrets.size, 2);
    assert.equal(await f.host.isConfigured(), false);
    await assert.rejects(f.host.evaluateTool(input, new AbortController().signal, 1000), /Choose and save/);
    const removed = await f.host.command(1, { action: 'remove', revision: disabled.revision, providerId: second.id }) as DecisionSnapshot;
    assert.deepEqual(removed.providers, original.providers);
    assert.deepEqual([...f.secrets.values()], ['original']);
    await assert.rejects(f.host.command(1, { action: 'evaluate', operationId: 'removed', input, providerId: second.id }), /Choose and save/);
  } finally {
    f.clean();
  }
});

test('remote Decision management uses the owner’s shared Desktop state and keeps keys private', async () => {
  const f = fixture();
  let connected = true;
  let ownerAuthorized = true;
  const viewer = { account_uid: 'owner', host_id: 'desktop', device_id: 'phone', device_name: 'Phone', conn_id: 'connection', platform: 'ios' as const };
  const commands = new RemoteCommands({
    decision: f.host, allowAlwaysAllow: () => false, echo: () => {}, clock: systemClock,
    authorizeProviderAccounts: claimant => ownerAuthorized && claimant.account_uid === 'owner',
  });
  const request = async (command: object, credential?: string, caller = viewer) => JSON.parse(
    (await commands.decisionSettings(caller, { request_json: JSON.stringify(command), credential }, () => {
      if (!connected) throw new RemoteRpcError('not_approved', 'Closed');
    })).snapshot_json,
  );
  try {
    await assert.rejects(request({ action: 'get' }, undefined, { ...viewer, account_uid: 'other' }), /Desktop owner/);
    await assert.rejects(request({ action: 'evaluate' }), /Unsupported/);
    await assert.rejects(request({ action: 'get' }, 'key-only-for-save'), /Invalid Decision API key/);
    const initial = await request({ action: 'get' });
    assert.equal(initial.presets.openai.source, 'openai');
    assert.deepEqual(initial.snapshot, await f.host.snapshot());

    const saved = await request({ action: 'save', revision: initial.snapshot.revision, configuration }, 'remote-key');
    assert.deepEqual(saved.snapshot, await f.host.snapshot());
    assert.ok(!JSON.stringify(saved).includes('remote-key'));
    assert.deepEqual([...f.secrets.values()], ['remote-key']);
    await assert.rejects(request({ action: 'activate', revision: initial.snapshot.revision, providerId: null }), /Refresh and try again/);

    const originalSet = f.broker.set;
    f.broker.set = async (...args) => {
      const result = await originalSet(...args);
      connected = false;
      return result;
    };
    await assert.rejects(request({
      action: 'save', revision: saved.snapshot.revision, providerId: saved.snapshot.activeProviderId, configuration,
    }, 'replacement'), /Closed/);
    assert.deepEqual([...f.secrets.values()], ['remote-key']);
    assert.deepEqual(saved.snapshot, await f.host.snapshot());

    connected = true;
    ownerAuthorized = false;
    await assert.rejects(request({ action: 'remove', revision: saved.snapshot.revision, providerId: saved.snapshot.activeProviderId }), /Desktop owner/);
    ownerAuthorized = true;
    const removed = await request({ action: 'remove', revision: saved.snapshot.revision, providerId: saved.snapshot.activeProviderId });
    assert.deepEqual(removed.snapshot.providers, []);
    assert.equal(f.secrets.size, 0);
    const directory=fixtureAccountSnapshot(['openai','gemini']);
    f.options.directory={snapshot:async()=>directory,launchApiKeyAccount:async()=>{throw new Error('No credential access');}};
    const binding={profileId:'gemini',model:'gemini-decision-2',accountId:directory.accounts[1].accountId};
    const savedModel = await f.host.command(1,{action:'selectModel',binding,revision:removed.snapshot.revision}) as DecisionSnapshot;
    const shared = await request({action:'get'});
    assert.deepEqual(shared.snapshot,savedModel);
    assert.deepEqual(shared.accounts,[{accountId:directory.accounts[0].accountId,displayName:directory.accounts[0].displayName}]);
    assert.doesNotMatch(JSON.stringify(shared),/secretRef|credentialRef|fixture-key/);
    await assert.rejects(request({action:'selectModel',binding,revision:shared.snapshot.revision}),/Unsupported/);
    const off = await request({action:'activate',providerId:null,revision:shared.snapshot.revision});
    assert.equal(off.snapshot.activeProviderId,null);
    directory.accounts[1].enabled=false;
    directory.health[0].status='needs_auth';
    assert.deepEqual((await request({action:'get'})).accounts,[]);
    await assert.rejects(request({action:'activate',providerId:DECISION_MODEL_ID,revision:off.snapshot.revision}),/Unable to update/);
  } finally {
    f.clean();
  }
});

test('Decision shares a global model binding across tests and tools, without copying account configuration', async () => {
  const f = fixture();
  const directory = fixtureAccountSnapshot(['openai', 'gemini'], ['openai/gpt', 'gemini/chat-only']);
  const account = directory.accounts[1];
  const binding = { accountId: account.accountId, profileId: 'gemini', model: 'gemini-decision-2' };
  let key = 'selected-private-key';
  const loads: string[] = [];
  f.options.directory = {
    snapshot: async () => structuredClone(directory),
    launchApiKeyAccount: async (id, provider, binding) => {
      assert.deepEqual([id, provider, binding], [account.accountId, 'gemini', 'gemini']);
      loads.push(id);
      return { providerAccounts: directory, providerAccountCredentials: {
        [id]: { credential_revision: 2, identity_generation: 1, kind: { kind: 'api_key', key } },
        other: { credential_revision: 1, identity_generation: 1, kind: { kind: 'api_key', key: 'never-forward-this' } },
      } };
    },
  };
  try {
    for (const bad of [{ ...binding, accountId: directory.accounts[0].accountId }, { ...binding, model: 'unknown' },
      { ...binding, profileId: 'openai' }, { ...binding, endpoint: 'https://invalid.example' }]) {
      await assert.rejects(f.host.command(1, {action:'selectModel', revision:'initial', binding:bad}), /unavailable|Invalid Decision/);
    }
    const selected = await f.host.command(1, { action:'selectModel', revision:'initial', binding }) as DecisionSnapshot;
    assert.equal(selected.activeProviderId, DECISION_MODEL_ID);
    assert.deepEqual(selected.modelBinding, binding);
    assert.equal(await f.reopen().isConfigured(), true);
    assert.deepEqual(await f.reopen().snapshot(), selected);
    assert.equal(f.secrets.size, 0);
    assert.deepEqual(loads, []);
    for (const value of [JSON.stringify(selected), readFileSync(join(f.directory,'decision.json'),'utf8')]) {
      assert.doesNotMatch(value, /selected-private-key|credential|endpoint|Fixture|secretRef/);
    }
    await assert.rejects(f.host.command(1, {action:'evaluate',operationId:'stale',input,providerId:DECISION_MODEL_ID,revision:'initial'}), /changed/);
    await f.host.command(1, {action:'evaluate',operationId:'test-model',input,providerId:DECISION_MODEL_ID,revision:selected.revision});
    const sent = f.envelope() as { request:{model:unknown}; credential:string; endpoint:string };
    assert.deepEqual(sent.request.model, { backend:'gemini_decisions',account:account.accountId,model:'gemini-decision-2' });
    assert.equal(sent.credential, key);
    assert.equal(sent.endpoint,'https://generativelanguage.googleapis.com/v1beta/decisions');
    assert.doesNotMatch(JSON.stringify(sent), /never-forward-this|openai/);
    key = 'rotated-key';
    await f.host.evaluateTool(input, new AbortController().signal, 1000);
    assert.equal((f.envelope() as typeof sent).credential, key);
    assert.deepEqual(loads, [account.accountId,account.accountId]);
    const dedicated = await f.host.command(1,{action:'save',revision:selected.revision,configuration,credential:'dedicated-only'}) as DecisionSnapshot;
    assert.equal(dedicated.activeProviderId,DECISION_MODEL_ID);
    const off = await f.host.command(1,{action:'activate',revision:dedicated.revision,providerId:null}) as DecisionSnapshot;
    assert.equal(await f.host.isConfigured(), false);
    assert.deepEqual(off.modelBinding,binding);
    await assert.rejects(f.host.evaluateTool(input, new AbortController().signal, 1000), /Choose and save/);
    const removed = await f.host.command(1,{action:'remove',revision:off.revision,providerId:DECISION_MODEL_ID}) as DecisionSnapshot;
    assert.equal(removed.modelBinding, undefined);
    assert.deepEqual(removed.providers, dedicated.providers);
    assert.deepEqual([...f.secrets.values()],['dedicated-only']);
  } finally { f.clean(); }
});

test('account and model revocation stops Decision discovery and dispatch without falling back', async () => {
  const f = fixture();
  const directory = fixtureAccountSnapshot(['openrouter', 'openai']);
  const account = directory.accounts[0];
  const binding = { accountId: account.accountId, profileId: 'openrouter', model: 'typesafe/jev-1.16' };
  let loads = 0;
  f.options.directory = {
    snapshot: async () => structuredClone(directory),
    launchApiKeyAccount: async () => {
      ++loads;
      return { providerAccounts: directory, providerAccountCredentials: {
        [account.accountId]: {credential_revision:1,identity_generation:2,kind:{kind:'api_key',key:'stale-grant'}},
      } };
    },
  };
  try {
    await f.host.command(1,{action:'selectModel',revision:'initial',binding});
    account.enabled = false;
    assert.equal(await f.host.isConfigured(),false);
    await assert.rejects(f.host.evaluateTool(input,new AbortController().signal,1000),/unavailable/);
    account.enabled = true;
    f.options.providerSettings = async () => ({providerRegion:'china_mainland'});
    assert.equal(await f.host.isConfigured(),false);
    await assert.rejects(f.host.evaluateTool(input,new AbortController().signal,1000),/unavailable/);
    assert.equal(loads,0);
    f.options.providerSettings = async () => ({});
    assert.equal(await f.host.isConfigured(),true);
    await assert.rejects(f.host.evaluateTool(input,new AbortController().signal,1000),/unavailable/);
    assert.equal(loads,1);
    assert.equal(f.envelope(),undefined);
  } finally { f.clean(); }
});

test('only verified native resources use global API-key accounts regardless of chat models', () => {
  const directory = fixtureAccountSnapshot(['openai','openai-chatgpt','gemini','openrouter','deepseek','anthropic','qwen','qwen-intl','custom']);
  const settings = { providers: { custom: { type:'openai', baseUrl:'https://proxy.example/v1' } } };
  const list = () => decisionModelChoices(directory, settings);
  assert.deepEqual(list().map(row => [row.account.executionBindingId,row.models]), [
    ['openai',['gpt-6-luna']],
    ['gemini',['gemini-decision-2','gemini-decision-1']],
    ['openrouter',['typesafe/jev-1.16','google/gemini-decision-2','openai/gpt-6-luna-decisions']],
    ['qwen-intl',['decision-model']],
  ]);
  const cn = decisionModelChoices(directory,{...settings, providerRegion:'china_mainland'});
  assert.deepEqual(cn.map(row => row.endpoint),['https://dashscope.aliyuncs.com/compatible-mode/v1/systemone']);
  directory.health[0].status = 'needs_auth';
  directory.accounts[2].enabled = false;
  directory.accounts[3].authKind = 'oauth';
  assert.deepEqual(list().map(row => row.account.executionBindingId),['qwen-intl']);
});

test('Bailian keeps the catalog account group and uses only its regional execution profile', async () => {
  for (const [profileId,group,providerRegion,host] of [
    ['qwen','qwen-cn','china_mainland','dashscope.aliyuncs.com'],
    ['qwen-intl','qwen-sg','international','dashscope-intl.aliyuncs.com'],
  ]) {
    const f = fixture();
    const directory = fixtureAccountSnapshot([profileId]);
    directory.accounts[0].providerId = group;
    directory.modelAvailability![0].providerId = group;
    const accountId = directory.accounts[0].accountId;
    const binding = {profileId,accountId,model:'decision-model'};
    f.options.providerSettings = async () => ({providerRegion});
    f.options.directory = {
      snapshot: async () => structuredClone(directory),
      launchApiKeyAccount: async (id,provider,profile) => {
        assert.deepEqual([id,provider,profile],[accountId,group,profileId]);
        return { providerAccounts:directory, providerAccountCredentials:{
          [id]:{identity_generation:1,credential_revision:1,kind:{kind:'api_key',key:'regional-key'}},
        }};
      },
    };
    try {
      await f.host.command(1,{action:'selectModel',revision:'initial',binding});
      await f.host.evaluateTool(input,new AbortController().signal,3000);
      assert.equal((f.envelope() as {endpoint:string}).endpoint,'https://' + host + '/compatible-mode/v1/systemone');
      f.options.providerSettings = async () => ({providerRegion,providers:{[profileId]:{enabled:false}}});
      assert.equal(await f.host.isConfigured(),false);
      f.options.providerSettings = async () => ({providerRegion:providerRegion==='international'?'china_mainland':'international'});
      assert.equal(await f.host.isConfigured(),false);
    } finally { f.clean(); }
  }
});

test('custom API keys only use validated official bases and an explicit Azure Luna deployment', () => {
  const directory = fixtureAccountSnapshot(['custom']);
  const route = (profile: object) => decisionModelChoices(directory,{providers:{custom:{models:['chat'], ...profile}}})[0];
  for (const baseUrl of ['https://api.openai.com.invalid/v1','https://invalid.test/?https://api.openai.com/v1','http://api.openai.com/v1','https://k@api.openai.com/v1']) {
    assert.equal(route({type:'openai',baseUrl}), undefined);
  }
  const azure = {type:'azure-openai',baseUrl:'https://east.openai.azure.com'};
  assert.equal(route({...azure,models:[{id:'chat'}]}),undefined);
  assert.equal(route({...azure,models:[{id:'gpt-6-luna'}]}).endpoint,'https://east.openai.azure.com/openai/v1/decisions');
  assert.equal(route({...azure,models:['gpt-6-luna']}).resourceId,'azure:east');
  assert.equal(route({type:'openai',baseUrl:'https://api.typesafe.ai/v1'}).protocol,'typesafe_systemone');
  assert.equal(route({type:'openai',enabled:false,baseUrl:'https://api.typesafe.ai/v1'}),undefined);
  assert.equal(route({type:'openai',baseUrl:'https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'}).protocol,'dashscope_systemone');
  assert.equal(route({type:'openai',baseUrl:'https://workspace.cn-hongkong.maas.aliyuncs.com/compatible-mode/v1'}).resourceId,'bailian:workspace.cn-hongkong');
});

test('an account must match the published profile, current store and health, and exact Decision entitlement', () => {
  const snapshot = fixtureAccountSnapshot(['gemini']);
  const account = snapshot.accounts[0];
  const choices = () => decisionModelChoices(snapshot, {});
  const model = 'gemini-decision-2';
  const identity = { accountId: account.accountId, identityGeneration: 1 };
  snapshot.modelEntitlements = [{ ...identity, modelId: model, observedAtMs: 1, status:'forbidden' }];
  assert.deepEqual(choices()[0].models,['gemini-decision-1']);
  snapshot.modelEntitlements[0].retryAtMs = 1;
  assert.equal(choices()[0].models.length, 2);
  snapshot.scopedHealth = [{ ...identity, scopeKind:'model', scopeId:model, reason:'cooldown' }];
  assert.deepEqual(choices()[0].models,['gemini-decision-1']);
  snapshot.scopedHealth = [{ ...identity, scopeKind:'endpoint', scopeId:choices()[0].endpoint, reason:'cooldown' }];
  assert.deepEqual(choices(), []);
  snapshot.scopedHealth = [];
  const rows = snapshot.modelAvailability!;
  snapshot.modelAvailability = [];
  assert.deepEqual(choices(), []);
  snapshot.modelAvailability = [{ ...rows[0], modelId:model, forbiddenAccountIds:[account.accountId] }];
  assert.deepEqual(choices()[0].models,['gemini-decision-1']);
  snapshot.health[0].identityGeneration = 2;
  assert.deepEqual(choices(), []);
  snapshot.health[0].identityGeneration = 1;
  account.credentialRef.storeScope = 'other';
  assert.deepEqual(choices(), []);
});

test('custom profiles follow current region, connection and visible key slot without a parent fallback', () => {
  const snapshot = fixtureAccountSnapshot(['work']);
  const profile = {type:'openai', baseUrl:'https://api.openai.com/v1', models:['chat']};
  const choices = (patch:object) => decisionModelChoices(snapshot, {providers:{ work:{...profile,...patch}}});
  assert.equal(choices({})[0].protocol, 'openai_decisions');
  for (const patch of [{enabled:false},{models:[]},{regions:['china_mainland']},
      {connections:[{id:'east',enabled:false}]},{credentialIds:['one','two']}]) {
    assert.deepEqual(choices(patch), []);
  }
  const binding = (id:string) => {
    snapshot.accounts[0].executionBindingId = id;
    snapshot.modelAvailability![0].executionBindingId = id;
  };
  binding('work:east');
  const east = {id:'east',baseUrl:'https://api.typesafe.ai/v1'};
  assert.equal(choices({connections:[east]})[0].protocol,'typesafe_systemone');
  for (const patch of [{enabled:false}, {baseUrl:'https://unverified.test/v1'}, {regions:['china_mainland']}, {credentialIds:['one']}]) {
    assert.deepEqual(choices({connections:[{...east,...patch}]}), []);
  }
  binding('work:east#0');
  assert.equal(choices({connections:[east],credentialIds:['one','two']})[0].protocol,'typesafe_systemone');
  binding('work:east#1');
  assert.deepEqual(choices({connections:[east],credentialIds:['one','two']}), []);
});

test('changing an Azure resource invalidates the stored selection even across Desktop restarts', async () => {
  const f = fixture();
  const snapshot = fixtureAccountSnapshot(['work']);
  const accountId = snapshot.accounts[0].accountId;
  const binding = {accountId,profileId:'work',model:'gpt-6-luna',resourceId:'azure:east'};
  const profile = {type:'azure-openai',baseUrl:'https://east.openai.azure.com',apiVersion:'2024-10-21',models:[binding.model]};
  f.options.providerSettings = async () => ({providers:{work:profile}});
  let loads = 0;
  f.options.directory = {
    snapshot: async () => structuredClone(snapshot),
    launchApiKeyAccount: async () => {
      ++loads;
      return {providerAccounts:snapshot,providerAccountCredentials:{
        [accountId]:{identity_generation:1,credential_revision:1,kind:{kind:'api_key',key:'east-key'}},
      }};
    },
  };
  try {
    await assert.rejects(f.host.command(1,{action:'selectModel',revision:'initial',binding:{...binding,resourceId:'azure:west'}}), /unavailable/);
    const saved = await f.host.command(1,{action:'selectModel',revision:'initial',binding}) as DecisionSnapshot;
    assert.doesNotMatch(readFileSync(join(f.directory,'decision.json'),'utf8'), /https:|east-key|secretRef/);
    profile.baseUrl = 'https://west.openai.azure.com';
    const next = f.reopen();
    assert.equal(await next.isConfigured(),false);
    await assert.rejects(next.command(1,{action:'activate',providerId:DECISION_MODEL_ID,revision:saved.revision}),/unavailable/);
    await assert.rejects(next.evaluateTool(input,new AbortController().signal,1000),/unavailable/);
    assert.equal(loads,0);
    assert.equal(f.envelope(),undefined);
    profile.baseUrl = 'https://east.openai.azure.com';
    await next.evaluateTool(input,new AbortController().signal,1000);
    assert.equal((f.envelope() as {endpoint:string}).endpoint,'https://east.openai.azure.com/openai/v1/decisions');
  } finally { f.clean(); }
});

test('disable, external region change or key rotation during lookup stops execution before dispatch', async () => {
  for (const change of ['disable','region','generation','event','cancel']) {
    const f = fixture();
    const directory = fixtureAccountSnapshot(['openai']);
    const accountId = directory.accounts[0].accountId;
    const binding = {accountId, profileId:'openai',model:'gpt-6-luna'};
    let started!:()=>void, finish!:()=>void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const controller = new AbortController();
    f.options.directory = {
      snapshot: async () => structuredClone(directory),
      launchApiKeyAccount: async (_id,_provider,_profile,signal) => {
        const providerAccounts = structuredClone(directory);
        started();
        await wait;
        assert.equal(signal?.aborted,change==='cancel');
        return { providerAccounts,providerAccountCredentials:{
          [accountId]:{identity_generation:1,credential_revision:1,kind:{kind:'api_key',key:'old-key'}},
        }};
      },
    };
    try {
      await f.host.command(1,{action:'selectModel',revision:'initial',binding});
      const pending = f.host.evaluateTool(input,controller.signal,3000);
      await ready;
      if (change === 'disable') directory.accounts[0].enabled = false;
      if (change === 'region') f.options.providerSettings = async () => ({providerRegion:'china_mainland'});
      if (change === 'generation') directory.accounts[0].identityGeneration++;
      if (change === 'event') f.host.providerSettingsChanged();
      if (change === 'cancel') controller.abort();
      finish();
      await assert.rejects(pending,/unavailable|changed|cancelled/);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.envelope(),undefined,change);
    } finally { finish(); f.clean(); }
  }
});

test('discovery shares in-flight lookups and recovers when the account store becomes available', async () => {
  const f = fixture();
  const snapshot = fixtureAccountSnapshot(['openai']);
  const binding = {accountId:snapshot.accounts[0].accountId,profileId:'openai',model:'gpt-6-luna'};
  let reads=0;
  f.options.directory = {
    snapshot: async () => { reads++; return structuredClone(snapshot); },
    launchApiKeyAccount: async () => { throw new Error('Discovery must not load secrets'); },
  };
  try {
    await f.host.command(1,{action:'selectModel',revision:'initial',binding});
    snapshot.health[0].status = 'storage_unavailable';
    assert.deepEqual(await Promise.all([f.host.isConfigured(),f.host.isConfigured()]), [false,false]);
    assert.equal(reads,2);
    snapshot.health[0].status = 'ready';
    assert.equal(await f.host.isConfigured(snapshot),true);
    assert.equal(reads,2,'reuse the healthy directory from account refresh');
    f.host.providerSettingsChanged();
    assert.equal(await f.host.isConfigured(),true);
    const saved = await f.host.snapshot();
    let release!:()=>void;
    const wait = new Promise<void>(resolve => {release = resolve;});
    f.options.directory.snapshot = async () => { await wait; return snapshot; };
    const save = f.host.command(1,{action:'selectModel',revision:saved.revision,binding});
    f.host.providerSettingsChanged();
    release();
    await assert.rejects(save,/changed/);
    assert.deepEqual(await f.host.snapshot(),saved);
  } finally {f.clean();}
});

test('a missing dedicated credential cannot advertise a skill or be reactivated', async () => {
  const f=fixture();
  try {
    const saved=await f.host.command(1,{action:'save',revision:'initial',configuration,credential:'secret'}) as DecisionSnapshot;
    f.secrets.clear();
    assert.equal(await f.host.isConfigured(),false);
    assert.equal((await f.host.snapshot()).providers[0].credentialUnavailable,true);
    await assert.rejects(f.host.command(1,{action:'activate',providerId:saved.activeProviderId,revision:saved.revision}),/unavailable/);
    await assert.rejects(f.host.evaluateTool(input,new AbortController().signal,1000),/unavailable/);
  } finally {f.clean();}
});
