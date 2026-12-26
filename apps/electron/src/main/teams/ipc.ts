import { assertDesktopDatasetRequest } from './datasetAvailability.js';
import { desktopFeatures, requireLocalApps } from '../../shared/releaseFeatures.js';
import { isVisualizationRead } from '../../shared/teamVisualizationRead.js';
import type { DatasetBindingDraft, DatasetBotScope } from '../../../../../packages/teams/dataset-run.js';
import { app, dialog, ipcMain, type BrowserWindow } from 'electron';
import type { DataProviders } from './dataProviders.js';
import { scheduledDatasetProgram, taskRecipeDigest, teamBotDatasetKey, type DatasetTaskHost } from './datasetTasks.js';
import {DesktopRoomMedia} from './roomMedia.js';
import type {RoomMedia,VoiceResponse} from '../../../../../packages/teams/index.js';
import type { TeamsService } from './service.js';
import type { ScheduledTaskService } from '../scheduled.js';

function botScope(input: Partial<DatasetBotScope>): DatasetBotScope {
  if (typeof input.team !== 'string' || typeof input.bot !== 'string' || typeof input.conversation !== 'string' ||
      ![input.team, input.bot, input.conversation].every(value => /^[A-Za-z0-9_-]{8,64}$/u.test(value))) {
    throw new Error('INVALID_INPUT');
  }
  return { team: input.team, bot: input.bot, conversation: input.conversation };
}

export function installTeamsIpc(service: TeamsService, windows: () => readonly BrowserWindow[], providers?: DataProviders, taskHost?: DatasetTaskHost,
  schedules?: ScheduledTaskService): () => void {
  const channel = 'lingxi:teams';
  const media=new DesktopRoomMedia();
  const senders = new Map<number, () => void>();
  const reads = new Map<string, AbortController>();
  const trackSender = (sender: BrowserWindow['webContents']) => {
    const senderId = sender.id;
    if (senders.has(senderId)) return;
    const prefix = `${senderId}:`;
    const release = () => {
      media.clear(senderId);
      service.releaseMessageWatches(prefix);
      service.releaseRosterWatches(prefix);
      for (const [key, read] of reads) if (key.startsWith(prefix)) {
        reads.delete(key);
        read.abort();
      }
    };
    const navigate = (_event: unknown, _url: string, inPlace: boolean, main: boolean) => { if (main && !inPlace) release(); };
    const destroyed = () => { release(); senders.get(senderId)?.(); senders.delete(senderId); };
    sender.on('render-process-gone', release);
    sender.on('destroyed', destroyed);
    sender.on('did-start-navigation', navigate);
    senders.set(senderId, () => {
      sender.off('render-process-gone', release);
      sender.off('destroyed', destroyed);
      sender.off('did-start-navigation', navigate);
    });
  };
  function readKey(senderId: number, uid: string, readId: unknown): string {
    if (typeof readId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/u.test(readId)) throw new Error('INVALID_INPUT');
    return `${senderId}:${uid}:${readId}`;
  }
  ipcMain.handle(channel, async (event, input: unknown) => {
    const window = windows().find(target => event.sender === target.webContents && event.senderFrame === target.webContents.mainFrame);
    if (!window) throw new Error('Invalid sender');
    if (!input || typeof input !== 'object') throw new Error('Invalid Team command');
    const command = input as Record<string, unknown>;
    if (typeof command.uid !== 'string' || !command.uid || command.uid.length > 128) throw new Error('Invalid account');
    try {
      let value: unknown;
      switch (command.type) {
        case 'dataProviders':
          if (!desktopFeatures.localProviders || !providers) throw new Error('DATA_UNAVAILABLE');
          value = await providers.execute(command.uid, command.request, window);
          break;
        case 'watchTeamRoster':
        case 'unwatchTeamRoster':
        case 'watchMessages':
        case 'unwatchMessages': {
          if (typeof command.leaseId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/u.test(command.leaseId)) throw new Error('INVALID_INPUT');
          const prefix = `${event.sender.id}:`;
          const lease = `${prefix}${command.leaseId}:`;
          if (command.type === 'unwatchTeamRoster') { service.releaseRosterWatches(lease); break; }
          if (command.type === 'unwatchMessages') { service.releaseMessageWatches(lease); break; }
          if (!command.scope || typeof command.scope !== 'object') throw new Error('INVALID_INPUT');
          trackSender(event.sender);
          if (command.type === 'watchTeamRoster') {
            await service.watchTeamRoster(lease, command.uid, command.scope as Parameters<TeamsService['watchTeamRoster']>[2], command.presence === true);
            break;
          }
          if (typeof command.conversationId !== 'string') throw new Error('INVALID_INPUT');
          await service.watchMessages(lease, command.uid, command.scope as Parameters<TeamsService['watchMessages']>[2], command.conversationId, command.prefetch === true, command.postId);
          break;
        }
        case 'list':
          value = await service.list(command.uid);
          break;
        case 'localBots':
          value = await service.localBots(command.uid);
          break;
        case 'publishLocalBot':
          if (!command.input || typeof command.input !== 'object') throw new Error('INVALID_INPUT');
          value = await service.publishLocalBot(command.uid, command.input as Parameters<TeamsService['publishLocalBot']>[1]);
          break;
        case 'selectSharedFiles':
          if (typeof command.instanceId !== 'string') throw new Error('INVALID_INPUT');
          value = await service.selectSharedFiles(command.uid, command.instanceId);
          break;
        case 'offerSharedBot':
          if (!command.input || typeof command.input !== 'object') throw new Error('INVALID_INPUT');
          value = await service.offerSharedBot(command.uid, command.input as Parameters<TeamsService['offerSharedBot']>[1]);
          break;
        case 'acceptSharedBot':
          if (!command.input || typeof command.input !== 'object') throw new Error('INVALID_INPUT');
          value = await service.acceptSharedBot(command.uid, command.input as Parameters<TeamsService['acceptSharedBot']>[1]);
          break;
        case 'hostStatus':
          value = await service.hostStatus(command.uid);
          break;
        case 'publishedKnowledge':
          if (typeof command.teamId !== 'string' || typeof command.sharedBotId !== 'string') throw new Error('INVALID_INPUT');
          value = await service.publishedKnowledge(command.uid, command.teamId, command.sharedBotId);
          break;
        case 'triageTargets':
          if (typeof command.instanceId !== 'string') throw new Error('INVALID_INPUT');
          value = await service.triageTargets(command.uid, command.instanceId);
          break;
        case 'triageLog':
          if (!command.request || typeof command.request !== 'object' || Array.isArray(command.request)) throw new Error('INVALID_INPUT');
          value = await service.triageLog(command.uid, command.request as Parameters<TeamsService['triageLog']>[1]);
          break;
        case 'heartbeat':
          value = await service.heartbeat(command.uid);
          break;
        case 'detail':
          if (typeof command.teamId !== 'string') throw new Error('INVALID_INPUT');
          value = await service.detail(command.teamId, command.uid);
          break;
        case 'historyPage':
          value = await service.historyPage(command.uid,command.scope as Parameters<TeamsService['historyPage']>[1],
            command.conversationId as string, command.beforeSeq as number);
          break;
        case 'teamVoice': {
          const request=command.request as Record<string,unknown>;
          if (request?.action!=='capabilities' && request?.action!=='joinRoom') throw new Error('INVALID_INPUT');
          const result=await service.voiceSeat<VoiceResponse>(command.uid,request);
          if(event.sender.isDestroyed()||event.senderFrame!==event.sender.mainFrame)throw Error('INVALID_SESSION');
          trackSender(event.sender);
          value=media.issue(event.sender.id,command.uid,result,service.voiceSession(command.uid));
          break;
        }
        case 'roomMedia': {
          media.handle(event.sender.id,command.uid,command.request as RoomMedia,
            frame=>event.sender.send('lingxi:teams:room-frame',frame));
          break;
        }
        case 'datasets': {
          if (!command.request || typeof command.request !== 'object' || Array.isArray(command.request)) throw new Error('INVALID_INPUT');
          const request = command.request as Record<string, unknown>;
          assertDesktopDatasetRequest(request);
          const action = (request.command as { action?: string } | undefined)?.action;
          if (action === 'approveTask' || action === 'revokeTask') throw new Error('NATIVE_APPROVAL_REQUIRED');
          if (command.readId === undefined) {
            value = await service.datasets(command.uid, request);
            break;
          }
          const key = readKey(event.sender.id, command.uid, command.readId);
          if (!isVisualizationRead(request) || reads.has(key)) throw new Error('INVALID_INPUT');
          trackSender(event.sender);
          const controller = new AbortController();
          reads.set(key, controller);
          try { value = await service.datasets(command.uid, request, controller.signal); }
          finally { if (reads.get(key) === controller) reads.delete(key); }
          break;
        }
        case 'cancelBotRead':
        case 'cancelVisualizationRead':
          reads.get(readKey(event.sender.id, command.uid, command.readId))?.abort();
          break;
        case 'approveDatasetTask': {
          if (!taskHost || !command.draft || typeof command.draft !== 'object') throw new Error('DATA_UNAVAILABLE');
          const d = command.draft as DatasetBindingDraft;
          if (d.executor === 'localAppAgent') requireLocalApps();
          if (!['nativeSchedule', 'teamBot', 'localAppAgent'].includes(d.executor) ||
              typeof d.dataset !== 'string' || typeof d.operation !== 'string' || !d.plan ||
              typeof d.plan !== 'object' || Array.isArray(d.plan) ||
              JSON.stringify(d).length > 96000) throw new Error('INVALID_INPUT');
          let program;
          if (d.executor === 'nativeSchedule') {
            if (!schedules || typeof d.scope !== 'string' || typeof d.task !== 'string') throw new Error('INVALID_INPUT');
            const path = schedules.resolveScope(d.scope);
            schedules.assertRoutineDataset(path, d.dataset);
            const job = (await schedules.manage(d.scope, { action: 'list' })).find(job => job.id === d.task);
            if (!job || job.permanent || job.durable === false) throw new Error('TASK_UNAVAILABLE');
            program = scheduledDatasetProgram(job, path);
          } else if (d.executor === 'teamBot') {
            const scope = botScope(d);
            program = await service.datasetBotProgram(command.uid, scope);
          } else {
            if (typeof d.task !== 'string' || !d.recipe) throw new Error('INVALID_INPUT');
            program = { executor: d.executor, task: d.task, recipe: d.recipe };
          }
          const zh = app.getLocale().toLowerCase().startsWith('zh');
          const detail = JSON.stringify({ dataset: d.dataset, task: program.task, executor: d.executor,
            ...(d.executor === 'teamBot' ? { bot: d.bot, conversation: d.conversation } : {}),
            recipeSha256: taskRecipeDigest(program), plan: d.plan }, null, 2);
          const result = await dialog.showMessageBox(window, { type: 'question', title: zh ? '数据任务授权' : 'Dataset task approval',
            message: zh ? '允许此任务按以下方案读取、写入或发布数据？' : 'Allow this task to use Data under this plan?',
            detail, buttons: zh ? ['取消', '批准方案'] : ['Cancel', 'Approve plan'], defaultId: 0, cancelId: 0, noLink: true });
          if (result.response !== 1) throw new Error('APPROVAL_CANCELLED');
          value = await taskHost.approve(program, d.dataset, d.plan, d.operation, command.uid);
          break;
        }
        case 'revokeScheduledDatasetTask':
        case 'revokeBotDatasetTask': {
          if (!taskHost) throw new Error('DATA_UNAVAILABLE');
          let program: { executor: 'nativeSchedule' | 'teamBot'; task: string };
          if (command.type === 'revokeBotDatasetTask') {
            if (!command.scope || typeof command.scope !== 'object') throw new Error('INVALID_INPUT');
            program = { executor: 'teamBot', task: teamBotDatasetKey(botScope(command.scope as Partial<DatasetBotScope>)) };
          } else {
            if (typeof command.task !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(command.task)) throw new Error('INVALID_INPUT');
            program = { executor: 'nativeSchedule', task: command.task };
          }
          const zh = app.getLocale().toLowerCase().startsWith('zh');
          const result = await dialog.showMessageBox(window, { type: 'question', message: zh ? '撤销此任务的数据许可？' : 'Revoke this task’s Dataset approval?',
            buttons: zh ? ['取消', '撤销许可'] : ['Cancel', 'Revoke approval'], defaultId: 0, cancelId: 0, noLink: true });
          if (result.response !== 1) throw new Error('APPROVAL_CANCELLED');
          await taskHost.revoke(program, command.uid);
          break;
        }
        case 'messages':
          if (!command.command || typeof command.command !== 'object') throw new Error('INVALID_INPUT');
          if (command.readId === undefined) {
            value = await service.messages(command.command as Parameters<TeamsService['messages']>[0], command.uid);
          } else {
            const read = command.command as Parameters<TeamsService['messages']>[0];
            const key = readKey(event.sender.id, command.uid, command.readId);
            if (read.action !== 'listSharedBots' || reads.has(key)) throw new Error('INVALID_INPUT');
            trackSender(event.sender);
            const controller = new AbortController();
            reads.set(key, controller);
            try { value = await service.messages(read, command.uid, controller.signal); }
            finally { if (reads.get(key) === controller) reads.delete(key); }
          }
          break;
        case 'services':
          if (!command.command || typeof command.command !== 'object') throw new Error('INVALID_INPUT');
          value = await service.services(command.command as Parameters<TeamsService['services']>[0], command.uid);
          break;
        case 'serviceMessages':
          value = await service.serviceMessages(command.command, command.uid);
          break;
        case 'execute':
          if (!command.command || typeof command.command !== 'object') throw new Error('INVALID_INPUT');
          value = await service.execute(command.command as Parameters<TeamsService['execute']>[0], command.uid);
          break;
        default:
          throw new Error('INVALID_INPUT');
      }
      return { value };
    } catch (error) {
      // Electron's invoke error serialization discards custom error fields.
      // The Data service names a query's refusal in lower case (`invalid_query`); the renderer knows every code in capitals.
      const code = error instanceof Error && /^[A-Z_]{3,60}$/u.test(error.message) ? error.message
        : error instanceof Error && /^[a-z]+(?:_[a-z]+)+$/u.test(error.message) && error.message.length <= 60 ? error.message.toUpperCase() : 'SERVICE_UNAVAILABLE';
      // Send a plain value across both IPC and contextBridge. Custom Error
      // properties cannot be relied upon after the second boundary.
      if (command.type === 'heartbeat' && (code === 'RATE_LIMITED' || (error as { status?: number })?.status === 429)) {
        const delay = (error as { retryAfterMs?: number })?.retryAfterMs;
        return { value: { retryAfterMs: Number.isFinite(delay) ? delay : 30000 } };
      }
      return { error: code };
    }
  });
  const stop = service.onChanged(event => { if(event?.invalidated)media.reconcile(); for (const target of windows()) if (!target.isDestroyed()) target.webContents.send('lingxi:teams:changed', event); });
  const stopSnapshots = service.onMessageSnapshot(event => {
    const [senderId, leaseId] = event.leaseId.split(':');
    for (const target of windows()) if (!target.isDestroyed() && String(target.webContents.id) === senderId) target.webContents.send('lingxi:teams:snapshot', { leaseId, snapshot: event.snapshot });
  });
  const stopRosters = service.onRosterSnapshot(event => {
    const [senderId, leaseId] = event.leaseId.split(':');
    for (const target of windows()) if (!target.isDestroyed() && String(target.webContents.id) === senderId) target.webContents.send(event.presence ? 'lingxi:teams:presence' : 'lingxi:teams:roster', { leaseId, snapshot: event.snapshot });
  });
  const stopMessages = service.onMessagesChanged(signal => {
    for (const target of windows()) {
      if (target.isDestroyed()) continue;
      if (signal?.botTeam && !service.watchesBotTeam(target.webContents.id + ':', signal.botTeam, signal.botGeneration)) continue;
      target.webContents.send('lingxi:teams:messages', signal);
    }
  });
  return () => {
    for (const read of reads.values()) read.abort();
    reads.clear();
    media.clear();
    for (const release of senders.values()) release();
    senders.clear();
    stopRosters(); stopSnapshots(); stopMessages(); stop();
    ipcMain.removeHandler(channel);
    service.close();
  };
}
