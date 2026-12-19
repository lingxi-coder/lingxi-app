/** Explicit macOS process acceptance; real isolated host/worker, synthetic provider only.
 * Run with TEAM_V3_HOST_BIN, TEAM_V3_WORKER_BIN from one build.
 * Production Firebase, signed package and physical member acceptance remain separate. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProviderAccountSnapshot } from '../src/shared/providerAccounts';
import { TeamPrivateStore } from '../src/main/teams/privateStore';
import { runTeamHost, supportsChatSchedules, type TeamOperation, type TeamHostBootstrap, type TeamHostResult } from '../src/main/teams/process';
assert.equal(process.platform,'darwin');
const companion=resolve(dirname(fileURLToPath(import.meta.url)),'../../../../harness-runtime');
const binary=(key:string,name:string)=>realpathSync(process.env[key]??join(companion,'target/debug',name));
const host=binary('TEAM_V3_HOST_BIN','harness-team-host'),worker=binary('TEAM_V3_WORKER_BIN','harness-team-worker');
const binaryHashes=()=>Object.fromEntries([['host',host],['worker',worker]].map(([name,path])=>[name,createHash('sha256').update(readFileSync(path!)).digest('hex')]));
const initialHashes=binaryHashes();
const root=realpathSync(mkdtempSync(join(tmpdir(),'shared-bot-v3-integration-')));
const directory=(name:string)=>{const path=join(root,name);mkdirSync(path,{mode:0o700});return path;};
const userData=directory('app'),home=directory('owner-home'),configHome=directory('owner-config');
writeFileSync(join(configHome,'owner-secret.txt'),'OWNER_PRIVATE_SENTINEL_DO_NOT_COPY',{mode:0o600});
const privateStore=new TeamPrivateStore(userData),paths=await privateStore.owner('fixture-owner');
const scheduleArgs = { action:'create', title:'Morning report', cron:'0 9 * * *', prompt:'Summarize new Chat messages.' };
const cachedModel = 'fixture-continuation-model';
const cachedReply = 'Recovered authorized result';
let cachedModelCalls = 0;
let scheduleCallSent = false;
const requests:any[]=[];let httpRequests=0;let headerNames:string[]=[];const model=createServer(async(req,res)=>{httpRequests++;headerNames=Object.keys(req.headers);
 try {const parts:Buffer[]=[];for await(const chunk of req)parts.push(Buffer.from(chunk));const body=JSON.parse(Buffer.concat(parts).toString('utf8'));
 if (body.model === cachedModel) {
  assert.equal(req.headers.authorization,'Bearer synthetic-model-key');
  cachedModelCalls++;
  const chunk = {id:'chatcmpl-fixture',object:'chat.completion.chunk',created:1,model:cachedModel};
  const packets = [
   {...chunk,choices:[{index:0,delta:{role:'assistant',content:cachedReply},finish_reason:null}]},
   {...chunk,choices:[{index:0,delta:{},finish_reason:'stop'}]},
   {...chunk,choices:[],usage:{prompt_tokens:10,completion_tokens:3,total_tokens:13}},
  ];
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end(packets.map(packet=>`data: ${JSON.stringify(packet)}\n\n`).join('')+'data: [DONE]\n\n');
  return;
 }
 assert.equal(req.headers['x-api-key'],'synthetic-model-key');requests.push(body);
 const text=`Fixture reply ${requests.length}`;const event=(type:string,value:unknown)=>`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`;
 const call = !scheduleCallSent && body.tools?.some((tool: { name:string }) => tool.name === 'TeamChatSchedule');
 if (call) scheduleCallSent = true;
 res.writeHead(200,{'content-type':'text/event-stream'});res.end([
 event('message_start',{type:'message_start',message:{id:`msg_${requests.length}`,type:'message',role:'assistant',content:[],model:'claude-sonnet-4-20250514',stop_reason:null,stop_sequence:null,usage:{input_tokens:100,output_tokens:0}}}),
 event('content_block_start',{type:'content_block_start',index:0,content_block: call ? {type:'tool_use',id:'tool_schedule_1',name:'TeamChatSchedule',input:{}} : {type:'text',text:''}}),
 event('content_block_delta',{type:'content_block_delta',index:0,delta:call ? {type:'input_json_delta',partial_json:JSON.stringify(scheduleArgs)} : {type:'text_delta',text}}),event('content_block_stop',{type:'content_block_stop',index:0}),
 event('message_delta',{type:'message_delta',delta:{stop_reason:call ? 'tool_use' : 'end_turn',stop_sequence:null},usage:{output_tokens:5}}),event('message_stop',{type:'message_stop'}),].join(''));
 }catch{res.writeHead(500);res.end();}
});model.listen(0,'127.0.0.1');await once(model,'listening');
try {
 const address=model.address();assert.ok(address&&typeof address!=='string');const endpoint=`http://127.0.0.1:${address.port}`;
 const fixtureModel = (providerId: string, protocol: string, modelId: string): Pick<TeamHostBootstrap, 'model' | 'credentials'> => {
   const accountId = randomUUID();
   const storeScope = 'shared_bot_fixture_' + providerId;
   const account = {
     accountId, providerId, displayName: 'Synthetic fixture', executionBindingId: providerId, authKind: 'api_key' as const,
     credentialRef: { storeScope, secretRef: `acct.${accountId}` },
     enabled: true, userPriority: 0, configRevision: 1, identityGeneration: 1,
   };
   const snapshot: ProviderAccountSnapshot = { storeScope, configRevision: 1, accounts: [account], health: [] };
   const accountsDir = join(configHome, 'provider-accounts');
   const versionDir = join(accountsDir, 'versions', storeScope);
   mkdirSync(versionDir, { recursive: true, mode: 0o700 });
   writeFileSync(join(accountsDir, `${storeScope}.json`), JSON.stringify(snapshot), { mode: 0o600 });
   writeFileSync(join(versionDir, `${accountId}.json`), JSON.stringify({
     accountId, identityGeneration: account.identityGeneration, credentialRevision: 1,
   }), { mode: 0o600 });
   const profile = {
     provider_id: providerId, profile_name: providerId, base_url: endpoint, protocol, auth: 'api_key',
     credential: { source: 'host_managed', key: 'team-selected-model' },
     models: [{
       display_model: modelId, request_model: modelId, billing_model: modelId,
       capability_support: { streaming: 'supported', tools: 'supported' },
     }],
     extra: {},
   };
   return {
     model: {
       model_provider: providerId, model_protocol: protocol, model_id: modelId, model_endpoint: endpoint, model_profile: profile,
     },
     credentials: {
       provider_account_home: configHome, provider_accounts: snapshot, provider_account_profiles: [profile],
       provider_account_credentials: {
         [accountId]: {
           credential_revision: 1, identity_generation: account.identityGeneration, kind: { kind: 'api_key', key: 'synthetic-model-key' },
         },
       },
     },
   };
 };
 const launch = fixtureModel('anthropic','anthropic_messages','claude-sonnet-4-20250514');
 const scope={teamId:'teamfixture01',sharedBotId:'sharedfixture01',conversationId:'chatfixture01',sessionEpoch:1};
 const common={version:3 as const,storageRoot:paths.runtime,workerExecutable:worker,scope};let authorizations=0;
 const operations: TeamOperation[] = [];
 const run=async(bootstrap:TeamHostBootstrap, maxAuthorizations = Infinity)=>{let checks=0;console.log(JSON.stringify({phase:bootstrap.type,root}));return runTeamHost({executable:host,home:paths.home,tmp:paths.tmp,bootstrap,signal:AbortSignal.timeout(310000),assertCurrent:()=>{},authorize:async()=>{
    authorizations++;
    if (++checks > maxAuthorizations) throw new Error('The fixture revoked this result.');
  },
    operate: async operation => {
      assert.equal(operation.tool,'chat_schedule');
      operations.push(operation);
      return { established:true, succeeded:true, result:{ schedule:{ id:'schedule_fixture', revision:1, nextRunAt:1796620800000 } } };
    }}).catch(error=>{if (maxAuthorizations === Infinity) console.error(JSON.stringify({failedPhase:bootstrap.type,authorizations,modelCalls:requests.length,httpRequests,headerNames,root,code:error.code??error.message}));throw error;});};
 let inspected=await run({...common,type:'inspect_scope'});assert.equal(inspected.cursor.sessionRevision,0);
 const input=(from:number,through:number)=>Array.from({length:through-from},(_,i)=>{const seq=from+i+1;return {messageId:`message${String(seq).padStart(6,'0')}`,seq,changeSeq:seq,changeId:`change${String(seq).padStart(6,'0')}`,author:{kind:'user',uid:seq%2?'member-one':'member-two',displayName:'Same name'},createdAt:1700000000000+seq,text:`Source ${seq}: ${'shared text '.repeat(64)}`};});
 const results:TeamHostResult[]=[];const workerDurationsMs:number[]=[];
 for(const [index,to] of [200,650].entries()){
  const from=inspected.cursor.lastMessageSeq,taskId=`taskfixture0${index+1}`,messages=input(from,to);
  const batch=await privateStore.dataRef('fixture-owner',{schemaVersion:1,batchId:taskId,...scope,expectedSessionRevision:inspected.cursor.sessionRevision,fromSeqExclusive:from,toSeqInclusive:to,lastChangeSeq:to,bootstrap:index===0,currentMessageId:messages.at(-1)!.messageId,messages,changes:[]});
  const workerStarted=performance.now();
  const result=await run({...common,type:'run',taskId,invocationId:randomUUID(),instructions:'Use only published shared information. Answer briefly. Do not call tools.',inputBatchRef:batch,knowledge:[],deadlineAt:Date.now()+300000,
   ...launch,
   limits:{max_turns:2,context_window_tokens:2000000,output_tokens_per_request:64,physical_dispatches:2}});
  workerDurationsMs.push(Math.round(performance.now()-workerStarted));
  assert.equal(result.status,'completed');assert.equal(result.cursor.lastMessageSeq,to);results.push(result);
  await privateStore.releaseDataRef('fixture-owner',batch);
  inspected=await run({...common,type:'inspect_scope'});assert.equal(inspected.cursor.lastMessageSeq,to);
  const recovered=await run({...common,type:'inspect_result',taskId});assert.equal(recovered.text,result.text);assert.equal(recovered.finishedAt,result.finishedAt);assert.equal(requests.length,index+1,'result observation must not call model');
 }
 assert.equal(requests.length,2);const modelInput=JSON.stringify(requests[1]);assert.ok(modelInput.includes('member-one')&&modelInput.includes('member-two'));assert.ok(modelInput.includes('1700000000650'));assert.ok(modelInput.includes('Fixture reply 1'));assert.ok(!modelInput.includes('OWNER_PRIVATE_SENTINEL_DO_NOT_COPY'));assert.ok(authorizations>=4);
 const scopes = readdirSync(join(paths.runtime, 'scopes'));
 assert.equal(scopes.length, 1, 'two normal turns reuse the same Chat session');
 const projection = join(paths.runtime, 'scopes', scopes[0]!, 'home', 'chat-projection.json');
 const projectionRevision = () => JSON.parse(readFileSync(projection, 'utf8')).cursor.sessionRevision;
 assert.equal(projectionRevision(), 2);
 const taskId='privatefixture01', requesterUid='fixture-requester';
 const privateScope={...scope,conversationId:taskId};
 const principal={taskId,requesterUid,teamId:scope.teamId,sharedBotId:scope.sharedBotId};
 const storageRoot=await privateStore.privateDataTask('fixture-owner',principal);
 const message={...input(0,1)[0]!,text:'PRIVATE_DATA_FIXTURE_SENTINEL',author:{kind:'user',uid:requesterUid,displayName:'Private requester'}};
 const reference=await privateStore.privateDataInput('fixture-owner',principal,{schemaVersion:1,batchId:taskId,...privateScope,
   expectedSessionRevision:0,fromSeqExclusive:0,toSeqInclusive:1,lastChangeSeq:1,bootstrap:true,currentMessageId:message.messageId,messages:[message],changes:[]});
 const privateCommon={...common,scope:privateScope,storageRoot};
 const privateResult=await run({...privateCommon,type:'run_private',taskId,invocationId:randomUUID(),instructions:'Return a short private draft.',
   inputBatchRef:reference,knowledge:[],deadlineAt:Date.now()+45000,...launch,
   limits:{max_turns:1,context_window_tokens:32768,output_tokens_per_request:64,physical_dispatches:1}});
 assert.equal(privateResult.status,'completed');assert.ok(!('document' in privateResult));
 assert.equal(requests.length,3);assert.ok(JSON.stringify(requests[2]).includes('PRIVATE_DATA_FIXTURE_SENTINEL'));
 assert.equal(requests[2].tools?.length??0,0);
 const recoveredPrivate=await run({...privateCommon,type:'inspect_result',taskId});
 assert.equal(recoveredPrivate.status,'completed');
 assert.equal((await run({...common,scope:privateScope,type:'inspect_result',taskId})).status,'not_found');
 assert.equal(requests.length,3);
 await privateStore.releasePrivateDataInput('fixture-owner',principal,reference);
 assert.equal(await supportsChatSchedules({host,worker}),true);
 const scheduleScope = { ...scope, conversationId:'schedule_chat' }, manageId = 'schedule_management', dueId = 'schedule_occurrence';
 const scheduleMessage = { ...input(0,1)[0]!, text:'Every day at 9, summarize this Chat.' };
 const manageBatch = await privateStore.dataRef('fixture-owner',{schemaVersion:1,batchId:manageId,...scheduleScope,
   expectedSessionRevision:0,fromSeqExclusive:0,toSeqInclusive:1,lastChangeSeq:1,bootstrap:true,currentMessageId:scheduleMessage.messageId,messages:[scheduleMessage],changes:[]});
 const limits={max_turns:3,context_window_tokens:32768,output_tokens_per_request:1024,physical_dispatches:3};
 const manage = await run({...common,...launch,scope:scheduleScope,type:'run',taskId:manageId,invocationId:randomUUID(),
   scheduleManagement:{timeZone:'Asia/Shanghai'},instructions:'Help the member manage their Chat schedules.',
   inputBatchRef:manageBatch,knowledge:[],deadlineAt:Date.now()+60000,limits});
 assert.equal(manage.status,'completed'); assert.equal(requests.length,5);
 assert.deepEqual(operations,[{tool:'chat_schedule',logicalStepId:manageId+'/t0/c0',arguments:{...scheduleArgs,timeZone:'Asia/Shanghai'}}]);
 assert.ok(JSON.stringify(requests[4]).includes('1796620800000'));
 await privateStore.releaseDataRef('fixture-owner',manageBatch);
 const fresh = { ...input(1,2)[0]!, text:'FRESH_CHAT_CONTEXT',author:{kind:'shared_bot',sharedBotId:scope.sharedBotId,displayName:'Shared Bot'} };
 const occurrenceRoot = (await privateStore.owner('fixture-owner',dueId)).runtime;
 const botWorkspace = join(userData, 'bots', 'testbot_01', 'workspace');
 await privateStore.bindScheduledWorkspace(occurrenceRoot, botWorkspace, dueId,
   { scheduleId: 'schedule_fixture', scheduledFor: 1796620800000, title: 'Incident report', timeZone: 'Asia/Shanghai', prompt: 'SAVED_SCHEDULE_PROMPT' });
 const dueBatch = await privateStore.dataRef('fixture-owner',{schemaVersion:1,batchId:dueId,...scheduleScope,
   expectedSessionRevision:0,fromSeqExclusive:0,toSeqInclusive:2,lastChangeSeq:2,bootstrap:true,currentMessageId:fresh.messageId,messages:[scheduleMessage,fresh],changes:[]},dueId);
 const dueRequest = {...common,...launch,scope:scheduleScope,storageRoot:occurrenceRoot,type:'run' as const,taskId:dueId,invocationId:randomUUID(),
   scheduledOccurrence:{scheduleId:'schedule_fixture',scheduledFor:1796620800000,prompt:'SAVED_SCHEDULE_PROMPT'},instructions:'Answer briefly.',
   inputBatchRef:dueBatch,knowledge:[],deadlineAt:Date.now()+60000,limits};
 const identityPath = join(occurrenceRoot, 'scheduled-directory-identities');
 const admitted = readFileSync(identityPath, 'utf8'), [workIdentity, outputIdentity] = admitted.split('\n');
 for (const invalid of [`0:0\n${outputIdentity}`, `${workIdentity}\n0:0`]) {
  writeFileSync(identityPath, invalid);
  await assert.rejects(run(dueRequest));
  assert.equal(requests.length, 5, 'an invalid directory proof consumes no model request');
 }
 writeFileSync(identityPath, admitted);
 const due = await run(dueRequest);
 assert.equal(due.status,'completed'); assert.equal(requests.length,6);
 const latest=requests.at(-1)!;
 assert.ok(!latest.tools?.some((tool:{name:string})=>tool.name==='TeamChatSchedule'));
 assert.ok(JSON.stringify(latest.messages).includes('FRESH_CHAT_CONTEXT'));
 assert.ok(JSON.stringify(latest.messages.at(-1)).includes('SAVED_SCHEDULE_PROMPT'));
 const runWorkspace = readFileSync(join(occurrenceRoot, 'scheduled-workspace'), 'utf8');
 renameSync(runWorkspace, runWorkspace + '.archived');
 assert.equal((await run({...common,scope:scheduleScope,storageRoot:occurrenceRoot,type:'inspect_result',taskId:dueId})).status,'completed');
 assert.equal(requests.length,6);
 await privateStore.releaseDataRef('fixture-owner',dueBatch,dueId);
 const recall = { ...input(0,1)[0]!, text:'', changeId:'recall_source_1', changeSeq:652, recalled:true };
 const afterRecall = { ...input(650,651)[0]!, text:'IMMEDIATELY_AFTER_RECALL' };
 const followUp = { ...input(651,652)[0]!, text:'AFTER_THE_REBUILT_CURSOR', changeSeq:653 };
 for (const [index, message] of [afterRecall, followUp].entries()) {
  if (index === 1) writeFileSync(projection, 'interrupted checkpoint', {mode:0o600});
  const taskId = 'rebuild_fixture_' + index;
  const batch = await privateStore.dataRef('fixture-owner',{schemaVersion:1,batchId:taskId,...scope,
   expectedSessionRevision:2+index,fromSeqExclusive:650+index,toSeqInclusive:message.seq,lastChangeSeq:652+index,
   bootstrap:false,currentMessageId:message.messageId,messages:[message],changes:index === 0 ? [recall] : []});
  const result = await run({...common,...launch,type:'run',taskId,invocationId:randomUUID(),instructions:'Answer briefly.',
    inputBatchRef:batch,knowledge:[],deadlineAt:Date.now()+60000,
    limits:{...limits,context_window_tokens:index === 0 ? 32768 : 2000000}});
  assert.equal(result.status,'completed');
  assert.equal(result.cursor.sessionRevision,3+index);
  assert.equal(projectionRevision(), 3+index);
  assert.equal(result.cursor.lastChangeSeq,652+index);
  const body = JSON.stringify(requests.at(-1));
  assert.ok(!body.includes('Source 2:') && !body.includes('Fixture reply 2'));
  assert.ok(body.includes('Source 650:') && body.includes('IMMEDIATELY_AFTER_RECALL'));
  if (index === 1) assert.ok(body.includes(followUp.text));
  await privateStore.releaseDataRef('fixture-owner',batch);
 }
 const partitionScope = { ...scope, sessionPartition: createHash('sha256').update('protected-answer-fixture').digest('hex') };
 const partitionCommon = { ...common, scope: partitionScope };
 assert.equal((await run({...partitionCommon,type:'inspect_scope'})).cursor.sessionRevision,0);
 const nextMessage = { ...input(0,1)[0]!, text:'AFTER_PROTECTED_ANSWER_PARTITION' };
 const nextId = 'partition_fixture_followup';
 const nextBatch = await privateStore.dataRef('fixture-owner',{
   schemaVersion:1,batchId:nextId,...partitionScope,expectedSessionRevision:0,fromSeqExclusive:0,
   toSeqInclusive:1,lastChangeSeq:1,bootstrap:true,currentMessageId:nextMessage.messageId,messages:[nextMessage],changes:[]});
 const partitioned = await run({...partitionCommon,...launch,type:'run',taskId:nextId,invocationId:randomUUID(),
   instructions:'Answer briefly.',inputBatchRef:nextBatch,knowledge:[],deadlineAt:Date.now()+60000,limits});
 assert.equal(partitioned.status,'completed');
 assert.equal(partitioned.cursor.sessionRevision,1);
 const partitionInput = JSON.stringify(requests.at(-1)?.messages);
 assert.ok(partitionInput.includes(nextMessage.text));
 assert.ok(!partitionInput.includes(followUp.text));
 assert.equal((await run({...common,type:'inspect_scope'})).cursor.sessionRevision,4);
 assert.equal((await run({...common,type:'inspect_result',taskId:nextId})).status,'not_found');
 await privateStore.releaseDataRef('fixture-owner',nextBatch);
 const cachedLaunch = fixtureModel('fixture','open_ai_chat',cachedModel);
 const cachedScope = { ...scope, conversationId:'cache_reauth_chat' };
 const cachedCommon = { ...common, scope:cachedScope, taskId:'cached_result_fixture' };
 const cachedInput = input(0,1);
 const cachedBatch = await privateStore.dataRef('fixture-owner',{schemaVersion:1,batchId:cachedCommon.taskId,...cachedScope,
   expectedSessionRevision:0,fromSeqExclusive:0,toSeqInclusive:1,lastChangeSeq:1,bootstrap:true,
   currentMessageId:cachedInput[0]!.messageId,messages:cachedInput,changes:[]});
 const cachedStart = {...cachedCommon,...cachedLaunch,type:'run' as const,invocationId:randomUUID(),instructions:'Answer briefly.',
   inputBatchRef:cachedBatch,knowledge:[],deadlineAt:Date.now()+60000,limits};
 const firstResult = await run(cachedStart);
 assert.equal(firstResult.text,cachedReply);
 const checkpoint = await run({...cachedCommon,type:'inspect_task',model:cachedLaunch.model});
 assert.ok(checkpoint.status === 'task_checkpoint' && checkpoint.checkpointDigest);
 const retry={...cachedStart,type:'continue' as const,invocationId:randomUUID(),
   continuation:{epoch:2,expected_checkpoint_digest:checkpoint.checkpointDigest}};
 const before=authorizations;
 await assert.rejects(run(retry,1),{message:'TEAM_HOST_PROTOCOL'});
 assert.equal(authorizations,before+2,'the cached result is reauthorized after the Host admission check');
 assert.equal((await run(retry)).text,firstResult.text);
 assert.equal(cachedModelCalls,1,'an authorized cached result issues no new model request');
 await privateStore.releaseDataRef('fixture-owner',cachedBatch);
 const hashes=binaryHashes();assert.deepEqual(hashes,initialHashes,'runtime binaries changed during validation');
 const receipt={schemaVersion:1,privateProtocol:3,executionVersion:2,root,hashes,modelCalls:requests.length+cachedModelCalls,authorizations,sourceRows:[200,450],workerDurationsMs,taskDeadlineMs:300000,sessionRevisions:results.map(r=>r.cursor.sessionRevision),resultRecovery:'no new model dispatch',cachedContinuationReauthorized:true,privateResultRecovery:true,chatScheduleManagement:true,scheduledOccurrence:true,longChatRecallRebuilt:true,projectionCheckpointRecovered:true,protectedAnswerPartition:true,acceptance:'synthetic provider + actual isolated processes only'};
 writeFileSync(join(root,'receipt.json'),JSON.stringify(receipt,null,2),{mode:0o600});console.log(JSON.stringify(receipt));
}finally{model.closeAllConnections();await new Promise<void>(resolve=>model.close(()=>resolve()));}
