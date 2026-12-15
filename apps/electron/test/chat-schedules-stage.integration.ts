// Explicit acceptance against the isolated Stage project. Uses two new principals, a private Team,
// the production Desktop connector and actual host/worker with a loopback fixture model.
// Set LINGXI_SCHEDULE_STAGE to the guarded project ID and TEAM_V3_HOST_BIN / TEAM_V3_WORKER_BIN
// to one runtime build. LINGXI_SCHEDULE_STAGE_SMOKE=hosting checks management and one natural tick per Chat on the default Hosting origin.
// Requires gcloud access to provision and delete the two QA principals in this project.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { initializeApp, deleteApp } from 'firebase/app';
import { getAuth, signInWithEmailAndPassword } from 'firebase/auth';
import * as sdk from 'firebase/firestore';
import { TeamsApiError } from '../../../packages/teams';
import { createChatSourceReader } from '../../../packages/teams/chat-source';
import { TeamPrivateStore } from '../src/main/teams/privateStore';
import { TeamConnector, type TeamHostApi } from '../src/main/teams/connector';
import { watchSharedBotScheduleFeed } from '../src/main/teams/service';
import { supportsChatSchedules } from '../src/main/teams/process';
import { botFixture } from './bot-helpers';

const projectId = 'lxi-data-https-stg-261119-e3d7', base = 'https://' + projectId + '.web.app';
if (process.env.LINGXI_SCHEDULE_STAGE !== projectId || process.env.FIRESTORE_EMULATOR_HOST || process.env.FIREBASE_AUTH_EMULATOR_HOST)
  throw Error('Explicit staging project and non-emulated services required');
const apiOrigin=process.env.LINGXI_SCHEDULE_STAGE_API ?? base;
assert.ok([base,'https://shared-schedule-qa---teamsapi-rfqfi5653a-uc.a.run.app'].includes(apiOrigin));
const hostingSmoke=process.env.LINGXI_SCHEDULE_STAGE_SMOKE==='hosting';
if(hostingSmoke)assert.equal(apiOrigin,base);
const bins = { host:process.env.TEAM_V3_HOST_BIN!, worker:process.env.TEAM_V3_WORKER_BIN! };
assert.ok(await supportsChatSchedules(bins),'runtime schedule capability required');
const config = await fetch(base + '/__/firebase/init.json',{redirect:'error'}).then(r=>r.json());
assert.equal(config.projectId,projectId);
const run = randomBytes(5).toString('hex'), id = (prefix:string) => prefix + '_' + randomUUID().replaceAll('-','');
const teamId='team_sched_'+run, botId='shared_sched_'+run, dm='botdm_sched_'+run, channel='chan_sched_'+run, rootId=id('qa_post');
let pairTeam:string|undefined, pairSchedule:string|undefined;
const pairChat='friendbot_'+run, allowedTeams=new Set([teamId]);
const cleanup: Array<() => void> = [], f=botFixture({ after: fn => cleanup.push(fn) });
const evidence: Record<string,unknown>[] = [];
const log = (event:string, data:Record<string,unknown>={}) => {
  const entry={event,at:new Date().toISOString(),...data}; evidence.push(entry); console.log(JSON.stringify(entry));
};
const clients = [initializeApp(config,'sched-owner-'+run), initializeApp(config,'sched-member-'+run)];
let accessToken='',tokenTime=0;
async function adminUser(action:''|':delete',payload:Record<string,string|boolean>){
  if(Date.now()-tokenTime>240000){accessToken=execFileSync('gcloud',['auth','print-access-token','--project='+projectId],{encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe']}).trim();tokenTime=Date.now();}
  const url='https://identitytoolkit.googleapis.com/v1/projects/'+projectId+'/accounts'+action;
  const response=await fetch(url,{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+accessToken,'x-goog-user-project':projectId,'Content-Type':'application/json'},body:JSON.stringify(payload)});
  const result=await response.json();if(!response.ok)throw Error('Stage QA Auth '+response.status+' '+result?.error?.message);
  return result;
}
const createdUids:string[] = [];
const users: Awaited<ReturnType<typeof getUser>>[] = [];
async function getUser(i:number) {
  const role = i === 0 ? 'owner' : 'member', auth=getAuth(clients[i]!);
  const uid='sched_qa_'+role+'_'+run;
  const email='lingxi-schedule-'+run+'-'+role+'@example.test', password=randomBytes(32).toString('hex');
  await adminUser('',{localId:uid,email,password,emailVerified:true,displayName:'Schedule QA '+role}); createdUids.push(uid);
  const credential=await signInWithEmailAndPassword(auth,email,password);
  assert.equal(credential.user.uid,uid);
  assert.equal((await credential.user.getIdTokenResult()).claims.aud,projectId);
  return credential.user;
}
async function rpc(actor:number, path:string, body:Record<string,unknown>) {
  const response=await fetch(apiOrigin+(path==='/friends'?'/v1/friends':'/v1/teams'+path),{method:'POST',redirect:'error',headers:{'Content-Type':'application/json',Authorization:'Bearer '+await users[actor]!.getIdToken()},body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
  const result=await response.json(); if(!response.ok){log('rpc_rejected',{action:body.action,code:result?.error?.code,status:response.status});throw new TeamsApiError(result?.error?.code??'STAGE_API_FAILURE',response.status);}
  return result;
}
const command=(actor:number,action:string,payload:Record<string,unknown>,team=teamId)=>rpc(actor,'/messages',{schemaVersion:1,commandId:id('cmd'),generation:1,teamId:team,action,payload});
const memberCall=(action:string,p:Record<string,unknown>)=>command(1,action,p);
const scope=(chat:string)=>({conversationId:chat,...(chat===channel?{channelGeneration:1}:{})});
const state=async(chat:string)=>(await memberCall('listChatSchedules',scope(chat))).schedules;
const wait = async<T>(name:string, probe:()=>Promise<T|undefined>, ms=300000):Promise<T> => {
  const until=Date.now()+ms; while(Date.now()<until){const v=await probe();if(v!==undefined)return v;await new Promise(r=>setTimeout(r,2500));}throw Error(name+' timed out');
};
const marker='qa-fresh-'+run;
const modelRequests:{due:boolean;fresh:boolean}[]=[];
const server=createServer(async(req,res)=>{
  try{
    assert.equal(req.headers['x-api-key'],'isolated-fixture');
    const parts:Buffer[]=[];for await(const part of req)parts.push(Buffer.from(part));
    const body=JSON.parse(Buffer.concat(parts).toString('utf8'));
    const last=body.messages.at(-1), content=JSON.stringify(last), full=JSON.stringify(body.messages);
    const due=content.includes('SCHEDULE_RUN_'+run);
    const canManage=body.tools?.some((v:{name:string})=>v.name==='TeamChatSchedule');
    const create=canManage && !content.includes('"tool_result"') && !content.includes(marker) && content.includes('Every minute');
    const fresh=full.includes(marker); modelRequests.push({due,fresh});
    const txt=due ? 'Occurrence result '+(fresh?marker:'awaiting fresh context') : content.includes('READY') ? 'READY' : 'Acknowledged.';
    const emit=(event:string,value:Record<string,unknown>)=>'event: '+event+'\ndata: '+JSON.stringify({type:event,...value})+'\n\n';
    const op={action:'create',title:'QA '+run,prompt:'SCHEDULE_RUN_'+run+' Summarize the latest Chat context.',cron:'* * * * *'};
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end([
      emit('message_start',{message:{id:id('msg'),role:'assistant',type:'message',model:'claude-sonnet-4-20250514',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:20,output_tokens:0}}}),
      emit('content_block_start',{index:0,content_block:create?{type:'tool_use',id:id('tool'),name:'TeamChatSchedule',input:{}}:{type:'text',text:''}}),
      emit('content_block_delta',{index:0,delta:create?{type:'input_json_delta',partial_json:JSON.stringify(op)}:{type:'text_delta',text:txt}}),
      emit('content_block_stop',{index:0}),emit('message_delta',{delta:{stop_reason:create?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:12}}),emit('message_stop',{})].join(''));
  }catch{res.writeHead(500);res.end();}
});
let connector:TeamConnector|undefined, db:sdk.Firestore|undefined, createdTeam = false;
const schedules = new Map<string,string>();
try {
  for(let i=0;i<2;i++)users.push(await getUser(i));
  const [owner,member]=users;
  log('qa_users_created',{teamId,projectId,apiOrigin});
  await rpc(0,'',{action:'create',teamId,name:'Schedule acceptance '+run}); createdTeam = true;
  const invite=await rpc(0,'',{action:'invite',teamId,name:'Schedule QA',requestId:id('inv'),role:'member',maxUses:1,ttlSeconds:3600});
  await rpc(1,'',{action:'join',code:invite.code,requestId:id('join')}); log('qa_team_ready');
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const address=server.address();assert.ok(address && typeof address!=='string');
  const endpoint='http://127.0.0.1:'+address.port,accountId=randomUUID(),storeScope='fixture_schedule',modelId='claude-sonnet-4-20250514';
  const account={accountId,providerId:'anthropic',displayName:'Stage fixture',executionBindingId:'anthropic',authKind:'api_key' as const,credentialRef:{storeScope,secretRef:'acct.'+accountId},enabled:true,userPriority:0,configRevision:1,identityGeneration:1};
  const providerAccounts={storeScope,configRevision:1,accounts:[account],health:[]};
  const configHome=join(f.root,'fixture-model');mkdirSync(join(configHome,'provider-accounts','versions',storeScope),{recursive:true,mode:0o700});
  writeFileSync(join(configHome,'provider-accounts',storeScope+'.json'),JSON.stringify(providerAccounts),{mode:0o600});
  writeFileSync(join(configHome,'provider-accounts','versions',storeScope,accountId+'.json'),JSON.stringify({accountId,identityGeneration:1,credentialRevision:1}),{mode:0o600});
  const profile={provider_id:'anthropic',profile_name:'anthropic',base_url:endpoint,protocol:'anthropic_messages',auth:'api_key',credential:{source:'host_managed',key:'team-selected-model'},models:[{display_model:modelId,request_model:modelId,billing_model:modelId,capability_support:{streaming:'supported',tools:'supported'}}],extra:{}};
  const store=new TeamPrivateStore(f.userData), bot=f.store.create({name:'Schedule QA',model:'anthropic/'+modelId});
  const context={uid:owner!.uid,epoch:1}; db=sdk.getFirestore(clients[0]!);
  const reader=createChatSourceReader(sdk,db,owner!.uid,()=>true);
  const service: TeamHostApi={
    hostContext:()=>context,assertHostContext:(c:typeof context)=>assert.deepEqual(c,context),
    hostMessages:async<T>(c:typeof context,cmd:Record<string,unknown>)=>{assert.deepEqual(c,context);assert.ok(allowedTeams.has(String(cmd.teamId)));return await rpc(0,'/messages',cmd) as T;},
    hostReadChat:async(c:typeof context,q:Parameters<typeof reader.read>[0])=>{assert.deepEqual(c,context);assert.ok(allowedTeams.has(q.teamId));return reader.read(q);},
    reconcileHostSignals() {},
 watchHostChatSchedules:async(c,bot,next,failed)=>{assert.deepEqual(c,context);assert.ok(allowedTeams.has(bot.teamId));
      return watchSharedBotScheduleFeed(sdk,db!,c.uid,bot,next,failed,()=>true);},
    list:async()=>({teams:[{id:teamId,name:'Schedule acceptance',memberCount:2,generation:1,role:'owner' as const}]}),
    onChanged:()=>()=>{},onMessagesChanged:()=>()=>{},
  };
  connector=new TeamConnector({service,store:f.store,privateStore:store,binaries:()=>bins,chooseFiles:async()=>[],defaultModel:()=>undefined,
    modelRoute:async()=>({route:{model_provider:'anthropic',model_protocol:'anthropic_messages',model_id:modelId,model_endpoint:endpoint,model_profile:profile,credential_id:'anthropic'},profiles:[profile],assertCurrent:async()=>{}}),
    modelAccounts:async()=>({providerAccountHome:configHome,providerAccounts,providerAccountCredentials:{[accountId]:{identity_generation:1,credential_revision:1,kind:{kind:'api_key',key:'isolated-fixture'}}}}),
    diagnostics:(event,details)=>log(event,details),retryMs:2500});
  const publication={teamId,generation:1,sharedBotId:botId,instanceId:bot.bot_id,publicationId:id('pub'),expectedRevision:0,usePolicy:{mode:'all' as const},role:'Use the Chat schedule tool for explicit requests. Summarize the latest Chat for occurrences.',fileTokens:[],quotas:{team:120,bot:100,member:60}};
  await connector.publishLocalBot(owner!.uid,publication);
  log('qa_bot_published');
  const hostState=()=>connector!.status(owner!.uid); let lastStatus='';
  await wait('host ready',async()=>{const s=await hostState();const status=JSON.stringify(s.bots);if(status!==lastStatus){log('host_status',{bots:s.bots,isolationAvailable:s.isolationAvailable});lastStatus=status;}return s.bots.some(b=>b.state==='ready')?true:undefined;});
  log('qa_host_ready');
  await memberCall('createConversation',{conversationId:dm,kind:'bot_dm',title:'QA direct',participantUids:[member!.uid],sharedBotIds:[botId]});
  await memberCall('createConversation',{conversationId:channel,kind:'channel',title:'QA channel',participantUids:[member!.uid,owner!.uid],sharedBotIds:[botId]});
  await rpc(1,'/messages',{action:'channelSettings',teamId,generation:1,request:{conversationId:channel,op:'posting',actorChannelGeneration:1,posting:{mode:'posts',senders:'all',replies:'all'}}});
  const submit=(chat:string,messageId:string,text:string,targets:string[],replyTo?:string)=>{
    const message={...scope(chat),...(chat===channel?{channelMode:'posts'}:{}),messageId,changeId:id('chg'),text,...(replyTo?{replyTo}:{})};
    if(!targets.length)return rpc(1,'/messages',{action:'mutate',operation:'create',teamId,generation:1,...message});
    return memberCall('submit',{...message,targets,timeZone:'UTC'});
  };
  await submit(channel,rootId,'QA report thread',[]);
  for (const chat of [dm,channel]){
    await submit(chat,id('request'),'Every minute, summarize the newest messages here in UTC.',[botId],chat===channel&&!hostingSmoke?rootId:undefined);
    const row=await wait('schedule creation',async()=>{const rows=await state(chat);return rows.find((r:any)=>r.title==='QA '+run);});
    assert.equal(row.timeZone,'UTC');assert.equal(row.cron,'* * * * *');assert.equal(row.creatorUid,member!.uid);schedules.set(chat,row.id);
    log('created',{chat,schedule:row.id,revision:row.revision});
  }
  const original=(await state(dm)).find((r:any)=>r.id===schedules.get(dm));
  const edit=(action:string,revision:number,changes:Record<string,string>={})=>memberCall('changeChatSchedule',
    {...scope(dm),action,scheduleId:original.id,expectedRevision:revision,...changes});
  const paused=await edit('pause',original.revision);
  assert.equal(paused.schedule.status,'paused');
  await assert.rejects(edit('resume',original.revision),{code:'SCHEDULE_REVISION_CONFLICT'});
  const updated=await edit('update',paused.schedule.revision,{title:'Edited QA '+run});
  assert.equal(updated.schedule.title,'Edited QA '+run);
  const resumed=await edit('resume',updated.schedule.revision);
  assert.equal(resumed.schedule.status,'active');
  const listed=(await state(dm)).find((r:any)=>r.id===original.id);
  assert.equal(listed.revision,resumed.schedule.revision);
  log('manage_actions',{chat:dm,paused:true,changed:true,resumed:true,staleRevisionRejected:true});
  for(const chat of [dm,channel]){
    // Add genuine new context after the instructions. The user never submits these as schedule requests.
    if(chat===channel)await submit(chat,id('fresh'),marker,[],rootId);
    else await submit(chat,id('fresh'),marker,[botId]);
  }
  const completed = async (chat:string,after=0) => {
    const row=(await state(chat)).find((r:any)=>r.id===schedules.get(chat));
    return row?.lastRun?.state==='completed' && row.lastRun.scheduledFor>after ? row.lastRun : undefined;
  };
  await Promise.all([dm,channel].map(async chat=>{
    const path=sdk.collection(db!,'teams',teamId,'conversations',chat,'messages');
    const {run_,posted}=await wait('natural occurrence '+chat,async()=>{
      const r=await completed(chat);
      if(!r)return undefined;
      // A first tick can race insertion of the new Chat marker; wait for a tick that actually observed it.
      if(chat===dm && !r.resultText?.includes(marker))return undefined;
      const docs=await sdk.getDocsFromServer(sdk.query(path,sdk.where('taskId','==',r.taskId)));
      const message=docs.docs.map(d=>d.data()).find(m=>m.author?.sharedBotId===botId);
      if(!message)return undefined;
      if(chat===channel){
        assert.equal(r.resultText,undefined);
        assert.ok(message.artifactId);
        assert.ok(!message.text.includes(marker));
        const artifact=await memberCall('readArtifact',{artifactId:message.artifactId});
        if(!artifact.document.body.includes(marker))return undefined;
      } else assert.ok(message.text.includes(marker));
      return {run_:r,posted:message};
    });
    assert.equal(posted.postId??null,chat===channel&&!hostingSmoke?rootId:null);
    if(chat===channel && hostingSmoke){assert.equal(posted.channelPost,true);assert.equal(posted.replyTo,undefined);}
    log('natural_occurrence',{chat,taskId:run_.taskId,scheduledFor:run_.scheduledFor,postId:posted.postId??null,channelPost:posted.channelPost??false,fresh:true});
  }));
  if(hostingSmoke) {
    const row=(await state(channel)).find((r:any)=>r.id===schedules.get(channel));
    const pausedChannel=await memberCall('changeChatSchedule',{...scope(channel),scheduleId:row.id,action:'pause',expectedRevision:row.revision});
    assert.equal(pausedChannel.schedule.status,'paused');
    log('hosting_smoke_verified',{dmManagement:true,channelManagement:true,model:'loopback fixture'});
  } else {
  await connector.rest(30000);log('qa_host_offline');
  const asleep=(await state(dm)).find((r:any)=>r.id===schedules.get(dm));
  const firstMissed=asleep.nextRunAt;
  const secondSlot=firstMissed+60000;
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,secondSlot+2000-Date.now())));
  const stillAsleep=(await state(dm)).find((r:any)=>r.id===schedules.get(dm));
  assert.equal(stillAsleep.lastRun.taskId,asleep.lastRun.taskId);
  assert.equal(stillAsleep.nextRunAt,firstMissed);
  assert.equal(stillAsleep.pendingRun,undefined);
  connector.awake();
  const caughtUp=await wait('local clock resumes without a cloud tick',()=>completed(dm,firstMissed));
  const caughtRow=(await state(dm)).find((r:any)=>r.id===schedules.get(dm));
  assert.equal(caughtRow.pendingRun,undefined);
  const slotId=(scheduledFor:number)=>createHash('sha256').update(JSON.stringify(['chat-schedule-occurrence',schedules.get(dm),scheduledFor])).digest('hex');
  assert.equal(caughtUp.taskId,slotId(caughtUp.scheduledFor));
  const tasks=(await memberCall('listTasks',{conversationId:dm})).tasks;
  assert.ok(tasks.some((r:any)=>r.taskId===caughtUp.taskId));
  for(let prior=firstMissed;prior<caughtUp.scheduledFor;prior+=60000)
    assert.ok(!tasks.some((r:any)=>r.taskId===slotId(prior)),'missed slot must not be replayed');
  log('reconnected',{scheduledFor:caughtUp.scheduledFor,taskId:caughtUp.taskId,priorSlotsSkipped:true,missed:caughtRow.lastMissed});
  // The two new Stage principals also exercise the friendship's pair Team, which is absent from the normal Team list.
  const profileCard=await rpc(0,'/friends',{action:'profile',displayName:'Schedule QA owner'});
  await rpc(1,'/friends',{action:'profile',displayName:'Schedule QA member'});
  const friends=await rpc(1,'/friends',{action:'redeem',code:profileCard.friendCode.code,requestId:id('qa_friend')});
  assert.match(friends.teamId,/^f_[a-f0-9]{40}$/u);
  pairTeam=friends.teamId;allowedTeams.add(pairTeam!);
  await connector.publishLocalBot(owner!.uid,{...publication,teamId:pairTeam!,publicationId:id('pub_pair')});
  await wait('friend host ready',async()=>(await hostState()).bots.some(b=>b.teamId===pairTeam && b.state==='ready')?true:undefined);
  const pair=(action:string,payload:Record<string,unknown>)=>command(1,action,payload,pairTeam!);
  await pair('createConversation',{conversationId:pairChat,kind:'bot_dm',title:'QA friend Bot',participantUids:[member!.uid],sharedBotIds:[botId]});
  await pair('submit',{conversationId:pairChat,messageId:id('req'),changeId:id('chg'),text:'Every minute summarize this friend Chat in UTC.',timeZone:'UTC',targets:[botId]});
  const friendPlan=await wait('friend schedule creation',async()=>(await pair('listChatSchedules',{conversationId:pairChat})).schedules[0]);
  pairSchedule=friendPlan.id;
  assert.equal(friendPlan.creatorUid,member!.uid);
  const due=await wait('friend natural tick',async()=>{const row=(await pair('listChatSchedules',{conversationId:pairChat})).schedules[0];return row?.lastRun?.state==='completed'?row.lastRun:undefined;});
  const friendMessages=await sdk.getDocsFromServer(sdk.query(sdk.collection(db!,'teams',pairTeam!,'conversations',pairChat,'messages'),sdk.where('taskId','==',due.taskId)));
  assert.ok(friendMessages.docs.some(d=>d.get('author.sharedBotId')===botId));
  log('friend_bot_occurrence',{pairTeam,pairChat,taskId:due.taskId,scheduleId:pairSchedule});
  assert.ok(modelRequests.some(r=>r.due&&r.fresh));log('verified',{model:'loopback fixture, synthetic data',requests:modelRequests.length});
  }
} finally {
  connector?.close();
  for(const chat of [dm,channel]) if(users[1]) {
    try {for(const row of await state(chat)) if(row.creatorUid===users[1].uid && row.status!=='cancelled'){
      await memberCall('changeChatSchedule',{...scope(chat),action:'cancel',scheduleId:row.id,expectedRevision:row.revision});log('cancelled',{chat,schedule:row.id});
    }}catch(error){log('cleanup_chat',{chat,code:(error as Error).message});}
  }
  if(pairTeam && users[1]){
    try {
      const list=await command(1,'listChatSchedules',{conversationId:pairChat},pairTeam);
      for(const row of list.schedules) if(row.creatorUid===users[1].uid && row.status!=='cancelled')
        await command(1,'changeChatSchedule',{conversationId:pairChat,action:'cancel',scheduleId:row.id,expectedRevision:row.revision},pairTeam);
    }catch(error){log('cleanup_pair_schedule',{code:(error as Error).message});}
    try {await rpc(1,'/friends',{action:'remove',otherUid:users[0]!.uid});log('qa_friendship_removed');}
    catch(error){log('cleanup_friendship',{code:(error as Error).message});}
  }
  if(createdTeam) {
    try { await rpc(0,'',{action:'delete',teamId}); log('qa_team_deleted',{teamId}); }
    catch(error) { log('cleanup_team',{teamId,code:(error as Error).message}); }
  }
  if(db)await sdk.terminate(db);
  for(const uid of createdUids){assert.ok(uid.endsWith('_'+run)&&uid.startsWith('sched_qa_'));await adminUser(':delete',{localId:uid}).catch((e:any)=>log('cleanup_user',{code:e.code}));}
  await Promise.all(clients.map(a=>deleteApp(a)));
  server.closeAllConnections(); if(server.listening)await new Promise<void>(r=>server.close(()=>r()));
  const receipt=join(f.root,'..','chat-schedule-stage-'+run+'.json');writeFileSync(receipt,JSON.stringify(evidence,null,2),{mode:0o600});console.log('Stage receipt '+receipt);for(const clean of cleanup)clean();
}
