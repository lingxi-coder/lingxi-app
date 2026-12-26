import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {AccountSkillsService, AccountSkillsStore, ACCOUNT_SKILLS_INTERVAL} from '../src/main/accountSkills.js';
import {validAccountSkill} from '../src/shared/accountSkills.js';

const skill = {name:'weekly', description:'Summarize this week', body:'Summarize recent work.', enabled:true};
const revision = '2026-11-22T11:11:11.123456Z';
const response = (skills: unknown) => Response.json({updateTime:revision, fields:{
  version:{integerValue:'1'}, content:{stringValue:JSON.stringify(skills)},
}});
function user() {
  let uid: string | undefined = 'owner';
  let epoch = 1;
  const listeners = new Set<() => void>();
  const snapshot = () => ({user:uid ? {uid, email:null, displayName:null, emailVerified:true} : null,
    busy:false, persistence:'session' as const, error:null});
  return {
    snapshot, sessionEpoch:() => epoch, execute:async () => snapshot(), getIdToken:async () => 'test',
    onChanged(callback: (state: ReturnType<typeof snapshot>) => void) {
      const publish = () => callback(snapshot());
      listeners.add(publish); return () => { listeners.delete(publish); };
    },
    select(next?:string) { uid=next; epoch++; listeners.forEach(fn => fn()); },
  };
}
function fixture(t: import('node:test').TestContext, fetcher: typeof fetch) {
  const dir = mkdtempSync(join(tmpdir(),'lx-account-skills-'));
  const account = user();
  const changes: string[] = [];
  const open = () => {
    const service: AccountSkillsService = new AccountSkillsService(account, 'demo-skills', dir,
      changed => { if (changed) changes.push(service.runtimePayload()); }, new AccountSkillsStore('demo-skills',fetcher));
    t.after(() => service.dispose());
    return service;
  };
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  return {dir,account,changes,open};
}

test('only enabled account prompts enter the engine and automatic sync never writes local content',async t => {
  const methods:string[] = [];
  const {dir,open,account} = fixture(t, async (url, init) => {
    assert.equal(String(url),'https://firestore.googleapis.com/v1/projects/demo-skills/databases/(default)/documents/users/owner/skillLibraries/default');
    methods.push(init!.method!);
    return response([skill,{...skill,name:'other',enabled:false}]);
  });
  const first = open();
  const status = await first.execute({type:'status'});
  assert.equal(status.enabled,false);
  assert.deepEqual(methods,[]);
  const owner = status.owner!;
  const result = await first.execute({type:'configure',owner,enabled:true});
  assert.equal(result.error,undefined);
  assert.equal(result.skills.length,2);
  const library = first.botLibrary()!;
  assert.deepEqual(library.skills, [skill]);
  assert.deepEqual(JSON.parse(first.runtimePayload()),[{name:skill.name,description:skill.description,body:skill.body}]);
  assert.deepEqual(readdirSync(dir).map(file => readFileSync(join(dir,file),'utf8')), ['true']);
  await first.execute({type:'refresh',owner});
  assert.equal(ACCOUNT_SKILLS_INTERVAL,600000);
  first.dispose();
  const second = open();
  const restored = await second.execute({type:'status'});
  assert.equal(second.botLibrary()?.scope, library.scope);
  assert.equal(restored.enabled,true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(methods,['GET','GET','GET']);
  account.select();
  assert.equal(second.runtimePayload(),'[]');
  assert.equal((await second.execute({type:'status'})).owner,null);
});

test('the sync deadline releases a shared token wait and a late token cannot commit the timed-out edit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const methods: string[] = [];
  const { open, account } = fixture(t, async (_url, init) => {
    methods.push(init!.method!);
    return response([skill]);
  });
  const service = open();
  const owner = (await service.execute({ type: 'status' })).owner!;
  await service.execute({ type: 'configure', owner, enabled: true });
  const token = Promise.withResolvers<string>();
  account.getIdToken = () => token.promise;
  const shared = account.getIdToken();
  const edit = service.execute({ type: 'remove', name: skill.name, owner, revision });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(19_999);
  assert.equal((await service.execute({ type: 'status' })).busy, true);
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  const timedOut = await service.execute({ type: 'status' });
  assert.equal(timedOut.busy, false);
  assert.equal(timedOut.error, 'offline');
  assert.deepEqual(await edit, timedOut);
  const retry = service.execute({ type: 'refresh', owner });
  token.resolve('shared');
  assert.equal(await shared, 'shared');
  assert.equal((await retry).error, undefined);
  assert.deepEqual(methods, ['GET', 'GET']);
});

test('logout or a different account rejects late results, drafts and clears the runtime', async t => {
  let release!: (value:Response)=>void;
  const {open,account,changes} = fixture(t, async () => new Promise<Response>(resolve => {release = resolve;}));
  const service = open();
  const owner = (await service.execute({type:'status'})).owner!;
  const pending = service.execute({type:'configure',owner,enabled:true});
  await new Promise(resolve => setImmediate(resolve));
  account.select('second');
  release(response([skill]));
  await pending;
  assert.equal(service.runtimePayload(),'[]');
  assert.equal(changes.at(-1),'[]');
  assert.equal((await service.execute({type:'status'})).enabled,false);
  await assert.rejects(service.execute({type:'save',owner,revision,skill}),/Account changed/);
});

test('disable cancels a pending read and a fresh account does not inherit its active skills', async t => {
  let release!: (value:Response)=>void;
  const {open,changes} = fixture(t, async () => new Promise<Response>(resolve => {release = resolve;}));
  const service = open();
  const owner = (await service.execute({type:'status'})).owner!;
  const pending = service.execute({type:'configure',owner,enabled:true});
  await new Promise(resolve => setImmediate(resolve));
  await service.execute({type:'configure',owner,enabled:false});
  release(response([skill]));
  await pending;
  assert.equal(service.runtimePayload(),'[]');
  assert.equal((await service.execute({type:'status'})).error,undefined);
  assert.equal(changes.at(-1),'[]');
});

test('a conditional account edit never overwrites concurrent changes or an invalid library', async t => {
  let step = 0;
  const {open} = fixture(t, async (path, init) => {
    const url = new URL(String(path));
    switch (step++) {
      case 0: return Response.json({error:{status:'NOT_FOUND'}},{status:404});
      case 1:
        assert.equal(init?.method,'POST');
        assert.ok(url.pathname.endsWith('/documents:commit'));
        assert.deepEqual(JSON.parse(String(init?.body)).writes[0].currentDocument,{exists:false});
        return Response.json({writeResults:[{updateTime:revision}]});
      case 2:
        assert.deepEqual(JSON.parse(String(init?.body)).writes[0].currentDocument,{updateTime:revision});
        return Response.json({}, {status:409});
      case 3: return response([{...skill, name:'../escape'}]);
      case 4: return response([skill,skill]);
      case 5: throw new Error('offline');
      default: return Response.json({}, {status:403});
    }
  });
  const service = open();
  const owner = (await service.execute({type:'status'})).owner!;
  await service.execute({type:'configure',owner,enabled:true});
  const created = await service.execute({type:'save',owner,revision:null,skill});
  assert.equal(created.revision,revision);
  const payload = service.runtimePayload();
  assert.notEqual(payload,'[]');
  assert.equal((await service.execute({type:'remove',owner,revision,name:skill.name})).error,'conflict');
  for (const code of ['invalid','invalid','offline','access']) {
    assert.equal((await service.execute({type:'refresh',owner})).error,code);
    assert.equal(service.runtimePayload(), code==='access'?'[]':payload);
  }
});

test('account library validates text, resource bounds and supported fields',() => {
  for (const change of [{body:' '},{body:'x'.repeat(131073)},{body:'\ud800'},{description:'bad\nname'},{name:'file.py'},
    {name:'a:b'},{name:'a\n'},{name:'A'},{model:'other'},{files:['a']},{hooks:{}},{enabled:1}]) {
    assert.equal(validAccountSkill({...skill,...change}),false);
  }
  assert.equal(validAccountSkill({...skill,body:'中文说明'}),true);
});

test('a missed delivery is retried when the account library has not changed', async t => {
  const { dir, account } = fixture(t, async () => response([]));
  let rows = [skill], blocked = false, delivered = '';
  const service: AccountSkillsService = new AccountSkillsService(account, 'demo-skills', dir, refresh => {
    if (!refresh) return;
    if (blocked) throw new Error('delivery interrupted');
    delivered = service.runtimePayload();
  }, new AccountSkillsStore('demo-skills', async () => response(rows)));
  t.after(() => service.dispose());
  const owner = (await service.execute({ type: 'status' })).owner!;
  await service.execute({ type: 'configure', enabled: true, owner });
  assert.match(delivered, /weekly/);
  blocked = true;
  rows = [];
  assert.equal((await service.execute({ type: 'refresh', owner })).error, 'runtime');
  blocked = false;
  await service.execute({ type: 'refresh', owner });
  assert.equal(delivered, '[]');
});
