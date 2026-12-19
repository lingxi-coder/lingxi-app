// Explicit acceptance against the isolated Stage project. Uses two new principals, a private Team,
// the production Desktop connector and actual host/worker with a loopback fixture model.
// Set LINGXI_SCHEDULE_STAGE to the guarded project ID and TEAM_V3_HOST_BIN / TEAM_V3_WORKER_BIN
// to one runtime build. LINGXI_SCHEDULE_STAGE_SMOKE=hosting checks management and one natural tick per Chat on the default Hosting origin.
// Requires gcloud access to provision and delete the two QA principals in this project.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { initializeApp, deleteApp } from 'firebase/app';
import { getAuth, signInWithEmailAndPassword } from 'firebase/auth';
import * as sdk from 'firebase/firestore';
import { TeamsApiError } from '../../../packages/teams';
import { createChatSourceReader } from '../../../packages/teams/chat-source';
import { TeamPrivateStore } from '../src/main/teams/privateStore';
import { TeamConnector, type TeamHostApi } from '../src/main/teams/connector';
import { completeBotVisualization, watchSharedBotScheduleFeed } from '../src/main/teams/service';
import { openVisualization } from '../../../packages/teams/visualization-transfer';
import { startStageReport } from './stage-order-report';
import { cleanScheduledWork, supportsChatSchedules } from '../src/main/teams/process';
import { botFixture } from './bot-helpers';

const projectId = 'lxi-data-https-stg-261119-e3d7', base = 'https://' + projectId + '.web.app';
if (process.env.LINGXI_SCHEDULE_STAGE !== projectId || process.env.FIRESTORE_EMULATOR_HOST || process.env.FIREBASE_AUTH_EMULATOR_HOST)
  throw Error('Explicit staging project and non-emulated services required');
const apiOrigin=process.env.LINGXI_SCHEDULE_STAGE_API ?? base;
assert.ok([base,'https://shared-schedule-qa---teamsapi-rfqfi5653a-uc.a.run.app'].includes(apiOrigin)
  || /^https:\/\/lx-release-qa-[a-f0-9]{7,12}\.web\.app$/u.test(apiOrigin));
const hostingSmoke=process.env.LINGXI_SCHEDULE_STAGE_SMOKE==='hosting';
const fixedAccountsPath = process.env.LINGXI_SCHEDULE_STAGE_ACCOUNTS;
const fixedAccounts = fixedAccountsPath ? (() => {
  assert.ok(hostingSmoke, 'Fixed accounts are for the hosting smoke test, which leaves friendships intact');
  assert.equal(statSync(fixedAccountsPath).mode & 0o077, 0, 'Use an owner-only Stage account receipt');
  const data = JSON.parse(readFileSync(fixedAccountsPath, 'utf8'));
  assert.equal(data.project, projectId);
  return data.accounts as Record<'owner' | 'editor', { email: string; password: string; uid: string }>;
})() : undefined;
if (hostingSmoke) {
  const deployed = await fetch(apiOrigin + '/__/firebase/init.json', { redirect: 'error' }).then(response => response.json());
  assert.equal(deployed.projectId, projectId);
}
const bins = { host:process.env.TEAM_V3_HOST_BIN!, worker:process.env.TEAM_V3_WORKER_BIN! };
assert.equal(await supportsChatSchedules(bins), true, 'runtime schedule capability required');
const config = await fetch(base + '/__/firebase/init.json',{redirect:'error'}).then(r=>r.json());
assert.equal(config.projectId,projectId);
const reportPath = process.env.LINGXI_RELEASE_QA_REPORT_FIXTURE;
const webReview = process.env.LINGXI_RELEASE_QA_WEB_REVIEW === '1';
let webLogin: { email: string; password: string } | undefined;
if (reportPath) assert.equal(statSync(reportPath).mode & 0o077, 0, 'Use an owner-only database fixture');
const reportOptions = reportPath ? JSON.parse(readFileSync(reportPath, 'utf8')) : undefined;
if (webReview) assert.ok(reportOptions?.writeback, 'The Web workflow requires both review destinations');
const run = reportOptions?.run ?? randomBytes(5).toString('hex');
assert.match(run, /^[a-f0-9]{7,12}$/u);
const id = (prefix:string) => prefix + '_' + randomUUID().replaceAll('-','');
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
  if (fixedAccounts) {
    const account = fixedAccounts[i === 0 ? 'owner' : 'editor'];
    assert.ok(account?.email.endsWith('@example.test') && account.uid.startsWith('release_qa_'));
    const credential = await signInWithEmailAndPassword(auth, account.email, account.password);
    assert.equal(credential.user.uid, account.uid);
    assert.equal((await credential.user.getIdTokenResult()).claims.aud, projectId);
    return credential.user;
  }
  const uid='sched_qa_'+role+'_'+run;
  const email='lingxi-schedule-'+run+'-'+role+'@example.test', password=randomBytes(32).toString('hex');
  await adminUser('',{localId:uid,email,password,emailVerified:true,displayName:'Schedule QA '+role}); createdUids.push(uid);
  const credential=await signInWithEmailAndPassword(auth,email,password);
  assert.equal(credential.user.uid,uid);
  assert.equal((await credential.user.getIdTokenResult()).claims.aud,projectId);
  if (webReview && i === 1) webLogin = { email, password };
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
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const result = await probe();
      if (result !== undefined) return result;
    } catch (error) {
      const temporary = error instanceof TeamsApiError ? error.status >= 500
        : error instanceof Error && (error.name === 'TimeoutError' || (error instanceof TypeError && error.message === 'fetch failed'));
      if (!temporary) throw error;
      log('read_probe_retry', { check: name, code: error instanceof TeamsApiError ? error.code : 'TRANSPORT' });
    }
    await new Promise(resolve => setTimeout(resolve, 2500));
  }
  throw Error(name + ' timed out');
};
const marker='qa-fresh-'+run;
const providerId = reportOptions ? 'openai' : 'anthropic';
const protocol = reportOptions ? 'open_ai_chat' : 'anthropic_messages';
const modelId = reportOptions ? 'qa-report-model' : 'claude-sonnet-4-20250514';
const liveModelId = process.env.LINGXI_RELEASE_QA_REPORT_MODEL;
const liveModelEndpoint = process.env.LINGXI_RELEASE_QA_REPORT_MODEL_ORIGIN;
const structuredReport = process.env.LINGXI_RELEASE_QA_REPORT_STRUCTURED === '1';
if (structuredReport) assert.ok(liveModelId && liveModelEndpoint);
if (liveModelId || liveModelEndpoint) {
  assert.ok(reportOptions && liveModelId && liveModelEndpoint, 'Supply a report fixture, model, and model origin together');
  assert.match(liveModelEndpoint, /^http:\/\/127\.0\.0\.1:\d{1,5}$/u);
}
const reportPrompt = 'QA_ORDER_REPORT_' + run;
type StageReport = Awaited<ReturnType<typeof startStageReport>>;
let report: StageReport | undefined;
let reportSource: Awaited<ReturnType<StageReport['approveReportBinding']>> | undefined;
let reportReads = 0;

function sendReportCompletion(res: ServerResponse, name: string | undefined, input: Record<string, unknown>, text: string) {
  const chunk = { id: id('chatcmpl'), object: 'chat.completion.chunk', created: 1, model: modelId };
  const delta = name ? { role:'assistant', tool_calls: [{ index:0, id:id('call'), type:'function',
    function: { name, arguments:JSON.stringify(input) } }] } : { role:'assistant', content:text };
  const packets = [
    { ...chunk, choices:[{ index:0, delta, finish_reason:null }] },
    { ...chunk, choices:[{ index:0, delta:{}, finish_reason:name ? 'tool_calls' : 'stop' }] },
    { ...chunk, choices:[], usage:{ prompt_tokens:20, completion_tokens:12, total_tokens:32 } },
  ];
  res.writeHead(200, {'content-type':'text/event-stream'});
  res.end(packets.map(packet => `data: ${JSON.stringify(packet)}\n\n`).join('') + 'data: [DONE]\n\n');
}

const modelRequests:{due:boolean;fresh:boolean}[]=[];
const server=createServer(async(req,res)=>{
  try{
    if (reportOptions) assert.equal(req.headers.authorization, 'Bearer isolated-fixture');
    else assert.equal(req.headers['x-api-key'], 'isolated-fixture');
    const parts:Buffer[]=[];for await(const part of req)parts.push(Buffer.from(part));
    const body=JSON.parse(Buffer.concat(parts).toString('utf8'));
    const last=body.messages.at(-1), content=JSON.stringify(last), full=JSON.stringify(body.messages);
    const due=content.includes('SCHEDULE_RUN_'+run);
    const names: string[] = (body.tools ?? []).map((tool: { name?: string; function?: { name: string } }) =>
      tool.name ?? tool.function?.name);
    const canManage = names.includes('TeamChatSchedule');
    const toolAnswer = reportOptions ? last.role === 'tool'
      : Array.isArray(last.content) && last.content.some((entry:{type?:string})=>entry.type==='tool_result');
    const previousReportTool = report && toolAnswer ? body.messages.slice(0, -1).reverse()
      .flatMap((message: { tool_calls?: Array<{ id: string; function: { name: string } }> }) => message.tool_calls ?? [])
      .find((call: { id: string }) => call.id === last.tool_call_id)?.function?.name : undefined;
    const fresh=full.includes(marker);
    const create=canManage && !due && !toolAnswer && !fresh && full.includes('Every minute');
    modelRequests.push({due,fresh});
    if (liveModelEndpoint && report && reportSource && !canManage && full.includes(reportPrompt)) {
      if (previousReportTool === 'TeamLocalAppCall') {
        const summary = JSON.parse(last.content);
        reportReads++;
        if (structuredReport) {
          assert.ok(liveModelId && names.includes('TeamVisualization'));
          const input = await report.structuredModelReport(liveModelEndpoint, liveModelId, summary, reportSource);
          log('live_structured_report_authored', { model: liveModelId, groups: summary.groups.length });
          sendReportCompletion(res, 'TeamVisualization', input, '');
          return;
        }
        report.modelHtml(summary);
      }
      const published = previousReportTool === 'TeamVisualization';
      if (published) {
        assert.deepEqual(JSON.parse(last.content), { prepared: true });
        if (structuredReport) {
          sendReportCompletion(res, undefined, {}, 'The scheduled order report is ready.');
          return;
        }
      }
      const nextTool = published ? undefined : previousReportTool === 'TeamLocalAppCall' ? 'TeamVisualization' : 'TeamLocalAppCall';
      const reportTools = (body.tools ?? []).filter((tool: { function?: { name: string } }) =>
        nextTool !== undefined && tool.function?.name === nextTool);
      assert.equal(reportTools.length, nextTool ? 1 : 0, 'The Release worker must offer the expected report tool');
      const messages = [{
        role: 'system',
        content: nextTool ? 'Use the supplied function to perform this scheduled report step. Start with the function call.'
          : 'The scheduled report is published. Give a one-sentence summary.',
      }, {
        role: 'user',
        content: published ? 'The report was prepared successfully.'
          : nextTool === 'TeamVisualization' ? last.content + '\n\n' + report.authoringInstructions(reportSource)
          : report.readInstructions(),
      }];
      const upstream = await fetch(liveModelEndpoint + '/v1/chat/completions', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(120_000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, messages, tools: reportTools, model: liveModelId,
          temperature: 0.7, top_p: 0.8, seed: 42, max_tokens: published ? 256 : 3072, reasoning_effort: 'none' }),
      });
      log('live_report_model_response', { model: liveModelId, status: upstream.status, previousTool: previousReportTool, nextTool });
      assert.ok(upstream.ok && upstream.body, 'Live report model request failed');
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'text/event-stream' });
      await pipeline(upstream.body, res);
      return;
    }
    log('fixture_model_request',{due,canManage,toolAnswer,create,fresh});
    const txt=due ? 'Occurrence result '+(fresh?marker:'awaiting fresh context') : content.includes('READY') ? 'READY' : 'Acknowledged.';
    const emit=(event:string,value:Record<string,unknown>)=>'event: '+event+'\ndata: '+JSON.stringify({type:event,...value})+'\n\n';
    let name = create ? 'TeamChatSchedule' : undefined;
    let input: Record<string, unknown> = { action:'create', title:'QA '+run, cron:'* * * * *',
      prompt: 'SCHEDULE_RUN_'+run + (report ? ' ' + reportPrompt + ' Generate the approved order report.' : ' Summarize the latest Chat context.') };
    if (create && liveModelId && report) input.prompt = String(input.prompt) + '\n' + report.readInstructions();
    if (report && reportSource && !canManage && full.includes(reportPrompt)) {
      const resultText = toolAnswer && typeof last.content === 'string' ? last.content : '';
      if (!previousReportTool) {
        name = 'TeamLocalAppTools'; input = { app: report.app.id };
      } else if (previousReportTool === 'TeamLocalAppTools') {
        assert.ok(resultText.includes(report.reportTool));
        assert.ok(!resultText.includes('apply_review'));
        name = 'TeamLocalAppCall'; input = { app: report.app.id, tool: report.reportTool, arguments: {} };
      } else if (previousReportTool === 'TeamLocalAppCall') {
        const html = report.modelHtml(JSON.parse(resultText));
        reportReads++;
        const messageId = reportSource.message;
        name = 'TeamVisualization'; input = { title: report.title, html,
          bindings: reportSource.aliases.map(alias => ({ alias, messageId, sourceAlias: alias })) };
      } else if (previousReportTool === 'TeamVisualization') {
        assert.deepEqual(JSON.parse(resultText), { prepared: true });
        log('report_tool_prepared');
      }
      if (name && !names.includes(name)) {
        log('report_tool_unavailable', { tool: name, names });
        throw new Error('Required report tool is unavailable');
      }
      if (name) log('report_tool_requested', { tool: name });
    }
    if (reportOptions) {
      sendReportCompletion(res, name, input, txt);
      return;
    }
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end([
      emit('message_start',{message:{id:id('msg'),role:'assistant',type:'message',model:'claude-sonnet-4-20250514',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:20,output_tokens:0}}}),
      emit('content_block_start',{index:0,content_block:name?{type:'tool_use',id:id('tool'),name,input:{}}:{type:'text',text:''}}),
      emit('content_block_delta',{index:0,delta:name?{type:'input_json_delta',partial_json:JSON.stringify(input)}:{type:'text_delta',text:txt}}),
      emit('content_block_stop',{index:0}),emit('message_delta',{delta:{stop_reason:name?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:12}}),emit('message_stop',{})].join(''));
  } catch (error) {
    log('fixture_model_error', { kind: error instanceof Error ? error.name : 'Unknown' });
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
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
  const endpoint='http://127.0.0.1:'+address.port,accountId=randomUUID(),storeScope='fixture_schedule';
  const account={accountId,providerId,displayName:'Stage fixture',executionBindingId:providerId,authKind:'api_key' as const,credentialRef:{storeScope,secretRef:'acct.'+accountId},enabled:true,userPriority:0,configRevision:1,identityGeneration:1};
  const providerAccounts={storeScope,configRevision:1,accounts:[account],health:[]};
  const configHome=join(f.root,'fixture-model');mkdirSync(join(configHome,'provider-accounts','versions',storeScope),{recursive:true,mode:0o700});
  writeFileSync(join(configHome,'provider-accounts',storeScope+'.json'),JSON.stringify(providerAccounts),{mode:0o600});
  writeFileSync(join(configHome,'provider-accounts','versions',storeScope,accountId+'.json'),JSON.stringify({accountId,identityGeneration:1,credentialRevision:1}),{mode:0o600});
  const profile={provider_id:providerId,profile_name:providerId,base_url:endpoint,protocol,auth:'api_key',credential:{source:'host_managed',key:'team-selected-model'},models:[{display_model:modelId,request_model:modelId,billing_model:modelId,capability_support:{streaming:'supported',tools:'supported'}}],extra:{}};
  if (reportOptions)
    report = await startStageReport(reportOptions, apiOrigin, owner!.uid, await owner!.getIdToken(), join(f.root, 'review-app'),
      <T>(path: string, body: Record<string, unknown>) => rpc(0, path, body) as Promise<T>);
  const localApps = report ? [{ id: report.app.id, name: report.app.manifest.name }] : [];
  const store = new TeamPrivateStore(f.userData, occurrence => cleanScheduledWork(bins.host, occurrence));
  const bot=f.store.create({name:'Schedule QA',model:providerId+'/'+modelId,
    ...(report ? { scope: { localApps: localApps.map(app => app.id), datasets: [] } } : {}) });
  const context={uid:owner!.uid,epoch:1}; db=sdk.getFirestore(clients[0]!);
  const reader=createChatSourceReader(sdk,db,owner!.uid,()=>true);
  const service: TeamHostApi={
    hostContext:()=>context,assertHostContext:(c:typeof context)=>assert.deepEqual(c,context),
    hostMessages:async<T>(c:typeof context,cmd:Record<string,unknown>, open?: Parameters<TeamHostApi['hostMessages']>[2])=>{
      assert.deepEqual(c,context);assert.ok(allowedTeams.has(String(cmd.teamId)));
      if (cmd.action === 'completeTask' && open) {
        return completeBotVisualization<T>(cmd, open, <V>(path: string, body: Record<string, unknown>) => rpc(0, path, body) as Promise<V>);
      }
      return await rpc(0,'/messages',cmd) as T;
    },
    hostReadChat:async(c:typeof context,q:Parameters<typeof reader.read>[0])=>{assert.deepEqual(c,context);assert.ok(allowedTeams.has(q.teamId));return reader.read(q);},
    reconcileHostSignals() {},
 watchHostChatSchedules:async(c,bot,next,failed)=>{assert.deepEqual(c,context);assert.ok(allowedTeams.has(bot.teamId));
      return watchSharedBotScheduleFeed(sdk,db!,c.uid,bot,next,failed,()=>true);},
    list:async()=>({teams:[{id:teamId,name:'Schedule acceptance',memberCount:2,generation:1,role:'owner' as const}]}),
    onChanged:()=>()=>{},onMessagesChanged:()=>()=>{},
  };
  connector=new TeamConnector({service,store:f.store,privateStore:store,binaries:()=>bins,chooseFiles:async()=>[],defaultModel:()=>undefined,
    modelRoute:async()=>({route:{model_provider:providerId,model_protocol:protocol,model_id:modelId,model_endpoint:endpoint,model_profile:profile,credential_id:providerId},profiles:[profile],assertCurrent:async()=>{}}),
    modelAccounts:async()=>({providerAccountHome:configHome,providerAccounts,providerAccountCredentials:{[accountId]:{identity_generation:1,credential_revision:1,kind:{kind:'api_key',key:'isolated-fixture'}}}}),
    ...(report ? { localApps: report.localApps } : {}),
    diagnostics:(event,details)=>log(event,details),retryMs:2500});
  const publication={teamId,generation:1,sharedBotId:botId,instanceId:bot.bot_id,publicationId:id('pub'),expectedRevision:0,usePolicy:{mode:'all' as const},role:'Use the Chat schedule tool for explicit requests. Summarize the latest Chat for occurrences.',fileTokens:[],quotas:{team:120,bot:100,member:60}, ...(report ? { scope: { localApps, datasets: [] } } : {})};
  await connector.publishLocalBot(owner!.uid,publication);
  log('qa_bot_published');
  const hostState=()=>connector!.status(owner!.uid); let lastStatus='';
  await wait('host ready',async()=>{const s=await hostState();const status=JSON.stringify(s.bots);if(status!==lastStatus){log('host_status',{bots:s.bots,isolationAvailable:s.isolationAvailable});lastStatus=status;}return s.bots.some(b=>b.state==='ready')?true:undefined;});
  log('qa_host_ready');
  await memberCall('createConversation',{conversationId:dm,kind:'bot_dm',title:'QA direct',participantUids:[member!.uid],sharedBotIds:[botId]});
  await memberCall('createConversation',{conversationId:channel,kind:'channel',title:'QA channel',participantUids:[member!.uid,owner!.uid],sharedBotIds:[botId]});
  if (report) {
    reportSource = await report.approveReportBinding(teamId, channel);
    const submitted = Date.now();
    await memberCall('submit', { ...scope(channel), messageId: id('req'), changeId: id('chg'), targets: [botId], timeZone: 'UTC',
      channelMode: 'chat', text: '/schedule Every minute, generate the latest order report.' });
    const schedule = await wait('report schedule creation', async () => (await state(channel)).find((row: { title: string }) => row.title === 'QA ' + run));
    schedules.set(channel, schedule.id);
    const messages = sdk.collection(db!, 'teams', teamId, 'conversations', channel, 'messages');
    const reportCard = async (after: number) => wait('natural report card', async () => {
      const row = (await state(channel)).find((entry: { id: string }) => entry.id === schedule.id);
      const tick = row?.lastRun;
      if (tick?.state !== 'completed' || tick.scheduledFor <= after) return undefined;
      const docs = await sdk.getDocsFromServer(sdk.query(messages, sdk.where('taskId', '==', tick.taskId)));
      const card = docs.docs.map(doc => doc.data()).find(message => message.visualization && message.author?.sharedBotId === botId);
      if (!card) return undefined;
      assert.equal(card.visualization.title, 'Scheduled report');
      const { page: message, version } = card.visualization.reference;
      const bindings = card.visualization.bindings as { alias: string; mode: string }[];
      assert.deepEqual(bindings.map(item => item.alias).sort(), [...reportSource!.aliases].sort());
      assert.ok(bindings.every(item => item.mode === 'edit'));
      const call = <T>(body: Record<string, unknown>) => rpc(1, '/visualizations', {
        teamId, conversationId: channel, generation: 1, message, version, ...body,
      }) as Promise<T>;
      const { bundle } = await openVisualization(call);
      assert.equal(bundle.title, report!.title);
      assert.match(bundle.html, /data-region="east" data-count="40" data-total="3075.00"/u);
      assert.match(bundle.html, /data-region="north" data-count="40" data-total="3025.00"/u);
      const west = /data-region="west" data-count="40" data-total="2975.00" data-reviewed="(\d+)"/u.exec(bundle.html);
      assert.ok(west);
      assert.match(bundle.html, /www\.ecb\.europa\.eu/u);
      if (liveModelId || webReview) {
        assert.match(bundle.html, /id="review-note"/u);
        assert.match(bundle.html, /id="review-dataset"/u);
        if (report!.writeDatabase) assert.match(bundle.html, /id="review-postgres"/u);
      }
      log('natural_report_card', { taskId: tick.taskId, scheduledFor: tick.scheduledFor, version, westReviewed: Number(west[1]) });
      return { tick, call, message, version, westReviewed: Number(west[1]) };
    });
    const first = await reportCard(submitted);
    const snapshot = await first.call<{ data: { records: { partition: string; reference: { revision: number } }[] }; schemaVersion: number }>({
      action: 'data', alias: 'reviewDataset', request: { action: 'read', record: 'order_7' },
    });
    const record = snapshot.data.records[0]!;
    const note = 'scheduled-review-' + run;
    const request = { action: 'data', operation: id('review'), alias: 'reviewDataset', request: {
      action: 'patch', record: 'order_7', partition: record.partition, expectedRevision: record.reference.revision,
      schemaVersion: snapshot.schemaVersion, changes: { review_note: note, review_status: 'accepted' },
    } };
    let webDatabasePatch: Record<string, unknown> | undefined;
    if (webReview) {
      assert.ok(webLogin);
      const { runStageReview } = await import('../../../scripts/tests/release-workflow/web_stage_review.mjs');
      const patches = await runStageReview({ origin: apiOrigin, teamId, conversationId: channel, cardTitle: 'Scheduled report',
        channelLabel: /^QA channel(?:\s|$)/u, login: webLogin, note, message: first.message, postgres: true,
        screenshotPath: process.env.LINGXI_RELEASE_QA_WEB_SCREENSHOT });
      assert.ok(patches.reviewDataset && patches.orderDatabase);
      assert.equal(patches.reviewDataset.request.expectedRevision, request.request.expectedRevision);
      assert.equal(patches.reviewDataset.request.record, request.request.record);
      assert.equal(patches.reviewDataset.request.partition, request.request.partition);
      Object.assign(request, patches.reviewDataset);
      webDatabasePatch = patches.orderDatabase;
      log('stage_web_review_verified', { cancellations: 2, confirmedPatches: 2 });
    }
    const write = await first.call(request);
    assert.deepEqual(await first.call(request), write);
    const saved = await report.read();
    assert.equal(saved.value.review_note, note);
    assert.equal(saved.reference.revision, record.reference.revision + 1);
    const actualDatabase = await report.writeDatabase?.(first.call, note, webDatabasePatch);
    const second = await reportCard(actualDatabase ? Date.now() : first.tick.scheduledFor);
    assert.notEqual(second.tick.taskId, first.tick.taskId);
    assert.ok(reportReads >= 2);
    if (actualDatabase) {
      assert.equal(second.westReviewed, first.westReviewed + actualDatabase.reviewedDelta);
      await report.revokeDatabase();
      await assert.rejects(second.call({ action: 'data', alias: 'orderDatabase', request: { action: 'read', record: 'order_7' } }),
        { code: 'DATA_ACCESS_REQUIRED' });
    }
    log('report_verified', { naturalOccurrences: 2, liveDatasetReads: reportReads, storedRevision: saved.reference.revision, replay: true,
      model: liveModelId ?? 'loopback fixture', ...(structuredReport ? { authoring: 'structured report' } : {}),
      ...(actualDatabase ? { postgresRevision: actualDatabase.revision, postgresReceipts: 1, freshSqlReviewCount: true, revoked: 'denied' } : {}) });
    const active = (await state(channel)).find((entry: { id: string }) => entry.id === schedule.id);
    await memberCall('changeChatSchedule', { ...scope(channel), action: 'cancel', scheduleId: schedule.id, expectedRevision: active.revision });
    schedules.delete(channel);
    const channelSettings = (actor: number, op: string, fields: Record<string, unknown> = {}) => rpc(actor, '/messages', {
      action: 'channelSettings', teamId, generation: 1, request: { conversationId: channel, op, ...fields },
    });
    const { code } = await channelSettings(0, 'createInvite', { actorChannelGeneration: 1, requestId: id('channel_invite'),
      name: 'Scheduled report rejoin QA', maxUses: 1, ttlSeconds: 3600 });
    await channelSettings(1, 'leave', { channelGeneration: 1 });
    await assert.rejects(second.call({ action: 'open' }), { code: 'DATA_ACCESS_REQUIRED' });
    const { channel: preview } = await channelSettings(1, 'preview', { code });
    const joined = await channelSettings(1, 'join', { code, channelGeneration: preview.channelGeneration, requestId: id('rejoin') });
    assert.equal(joined.status, 'joined');
    assert.ok(joined.channelGeneration > 1);
    await assert.rejects(second.call({ action: 'open' }), { code: 'DATA_ACCESS_REQUIRED' });
    assert.deepEqual(await rpc(1, '/visualizations', { action: 'checkBatch', teamId, conversationId: channel, generation: 1,
      cards: [{ message: second.message, version: second.version }] }), { active: [false] });
    log('report_membership_verified', { left: 'denied', rejoined: 'denied', channelGeneration: joined.channelGeneration });
  } else {
  await rpc(1,'/messages',{action:'channelSettings',teamId,generation:1,request:{conversationId:channel,op:'posting',actorChannelGeneration:1,posting:{mode:'posts',senders:'all',replies:'all'}}});
  const submit=(chat:string,messageId:string,text:string,targets:string[],replyTo?:string)=>{
    const message={...scope(chat),...(chat===channel?{channelMode:'posts'}:{}),messageId,changeId:id('chg'),text,...(replyTo?{replyTo}:{})};
    if(!targets.length)return rpc(1,'/messages',{action:'mutate',operation:'create',teamId,generation:1,...message});
    return memberCall('submit',{...message,targets,timeZone:'UTC'});
  };
  await submit(channel,rootId,'QA report thread',[]);
  for (const chat of [dm,channel]){
    await submit(chat,id('request'),'/schedule Every minute, summarize the newest messages here in UTC.',[botId],chat===channel&&!hostingSmoke?rootId:undefined);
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
  await pair('submit',{conversationId:pairChat,messageId:id('req'),changeId:id('chg'),text:'/schedule Every minute summarize this friend Chat in UTC.',timeZone:'UTC',targets:[botId]});
  const friendPlan=await wait('friend schedule creation',async()=>(await pair('listChatSchedules',{conversationId:pairChat})).schedules[0]);
  pairSchedule=friendPlan.id;
  assert.equal(friendPlan.creatorUid,member!.uid);
  const due=await wait('friend natural tick',async()=>{const row=(await pair('listChatSchedules',{conversationId:pairChat})).schedules[0];return row?.lastRun?.state==='completed'?row.lastRun:undefined;});
  const friendMessages=await sdk.getDocsFromServer(sdk.query(sdk.collection(db!,'teams',pairTeam!,'conversations',pairChat,'messages'),sdk.where('taskId','==',due.taskId)));
  assert.ok(friendMessages.docs.some(d=>d.get('author.sharedBotId')===botId));
  log('friend_bot_occurrence',{pairTeam,pairChat,taskId:due.taskId,scheduleId:pairSchedule});
  assert.ok(modelRequests.some(r=>r.due&&r.fresh));log('verified',{model:'loopback fixture, synthetic data',requests:modelRequests.length});
  }
  }
} finally {
  connector?.close();
  for(const chat of schedules.keys()) if(users[1]) {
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
  if (report) await report.close().catch(() => log('cleanup_report', { code: 'REPORT_CLEANUP_FAILED' }));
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
