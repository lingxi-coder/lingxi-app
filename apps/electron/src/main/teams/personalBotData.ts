import type { MessageBoxOptions } from 'electron';
import type { SessionRuntime } from '../bridge.js';
import type { BotRecord } from '../bots/store.js';
import type { DesktopDataHost } from '../dataToolBridge.js';
import { AgentDataError, operationId, type AgentDataCall } from './agentData.js';
import type { TeamsService } from './service.js';
import { DATA_PROTOCOL_VERSION } from '../../../../../packages/teams/dataset-resource.js';

interface Options {
  ordinary: { agent(call: AgentDataCall, signal: AbortSignal): Promise<unknown> };
  teams: Pick<TeamsService, 'hostContext' | 'assertHostContext' | 'datasets'>;
  bot(runtime: SessionRuntime): Pick<BotRecord, 'bot_id' | 'name' | 'revision' | 'scope'> | undefined;
  foreground(runtime: SessionRuntime): boolean;
  zh(): boolean;
  confirm(options: MessageBoxOptions): Promise<boolean>;
}

const denied = () => new AgentDataError('DATA_ACCESS_REQUIRED');
function display(value: unknown): string {
  return JSON.stringify(value).replace(/[\u202a-\u202e\u2066-\u2069]/gu, c => '\\u' + c.charCodeAt(0).toString(16));
}

/** Only the authenticated runtime identifies the personal Bot. Neither tool
 * arguments nor the renderer can select an account, a team or an approver. */
export function personalBotData(options: Options): DesktopDataHost {
  const { teams } = options;
  return {
    async agent(call, signal, runtime) {
      const { request, agent } = call;
      if (request.action !== 'dataset_create' && request.action !== 'put' && request.action !== 'patch') {
        return options.ordinary.agent(call, signal);
      }
      if (!runtime) throw denied();
      const bot = options.bot(runtime);
      if (!bot) {
        if (runtime.appliedBotLaunchKey || request.action === 'dataset_create') throw denied();
        return options.ordinary.agent(call, signal);
      }
      if (agent.kind !== 'session' || agent.id !== runtime.sessionId) throw denied();
      const owner = teams.hostContext();
      if (!owner) throw new AgentDataError('DATA_SIGNED_OUT');
      const check = () => {
        if (signal.aborted) throw new AgentDataError('DATA_CANCELLED');
        teams.assertHostContext(owner);
        const current = options.bot(runtime);
        if (!options.foreground(runtime) || current?.bot_id !== bot.bot_id || current.revision !== bot.revision) throw denied();
      };
      check();
      const zh = options.zh();
      const operation = operationId(JSON.stringify([owner.uid, bot.bot_id, agent.id, call.callId]));
      const protocol = DATA_PROTOCOL_VERSION;
      let message: string;
      let detail: string;
      let body: Record<string, unknown>;
      if (request.action === 'dataset_create') {
        const { fields, title } = request;
        const properties = Object.fromEntries(fields.map(field => [field.id, { type: field.type, title: field.label }]));
        const schema = { type: 'object', title, additionalProperties: false, properties, required: fields.map(field => field.id) };
        body = { protocol, operation, dataset: operation, command: { action: 'create', schema } };
        message = zh ? '在个人云端创建数据表？' : 'Create a personal cloud dataset?';
        detail = [display(title), ...fields.map(field => display(field.label) + ' · ' + field.id + ' (' + field.type + ')')].join('\n');
      } else {
        const { dataset, ...command } = request;
        if (bot.scope.datasets.some(entry => entry.dataset === dataset && !entry.write)) throw denied();
        const table = await teams.datasets<{
          reference?: { kind: string; dataset: string }; schema?: { title?: string }; access?: string; mode?: string;
        }>(owner.uid, { protocol, dataset, command: { action: 'describe' } }, signal);
        check();
        if (table.reference?.kind !== 'dataset' || table.reference.dataset !== dataset || table.access !== 'edit' || table.mode !== 'stored') throw denied();
        const add = request.action === 'put' && request.expectedRevision === 0;
        message = add ? (zh ? '新增云端记录？' : 'Add a cloud record?')
          : request.action === 'put' ? (zh ? '替换云端记录？' : 'Replace this cloud record?') : (zh ? '修改云端记录？' : 'Update this cloud record?');
        body = { protocol, dataset, operation, agent, command };
        const values = request.action === 'put' ? request.value : request.changes;
        detail = [display(table.schema?.title ?? dataset) + ' · ' + dataset,
          (zh ? '记录 ' : 'Record ') + request.record + ' · ' + request.partition + ' · v' + request.expectedRevision,
          ...Object.entries(values).map(([key, value]) => display(key) + ' = ' + display(value))].join('\n');
      }
      // One confirmation covers exactly this proposal. Never truncate the visible changes.
      if (detail.length > 4096 || detail.split('\n').length > 36) throw new AgentDataError('DATA_CAPACITY');
      const accepted = await options.confirm({
        type: 'question', title: zh ? '确认数据操作' : 'Review data change', message,
        detail: 'Bot · ' + display(bot.name) + '\n\n' + detail, signal,
        buttons: zh ? ['取消', '确认'] : ['Cancel', 'Confirm'], defaultId: 0, cancelId: 0, noLink: true,
      });
      if (!accepted) throw new AgentDataError('DATA_CANCELLED');
      check();
      const result = await teams.datasets(owner.uid, body, signal);
      teams.assertHostContext(owner);
      return result;
    },
  };
}
