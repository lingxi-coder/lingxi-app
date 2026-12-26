import catalog from '../../../../resources/connect/channels.json';

export const IM_COMMAND = 'lingxi:im:command';
export type Channel = {
  id: string;
  label: string;
  fields: string[];
  kind: 'socket' | 'poll' | 'hook' | 'local';
  senderHint?: string;
};
// The same field order and identifiers drive both native configuration sheets.
export const channels = catalog as Channel[];
export const secretField = (key: string) => /(TOKEN|SECRET|API_KEY)$/.test(key);
export const validImPort = (value: string) => /^\d+$/.test(value) && Number(value) >= 1024 && Number(value) <= 65535;
export const numericSenderChannels = new Set(['telegram', 'discord', 'zulip']);

export function validImValue(channel: string, field: string, value: string): boolean {
  if (!value || value.length > 8192 || /[\0\r\n]/.test(value)) return false;
  if (field === 'PORT') return validImPort(value);
  if (field === 'ALLOW' || field === 'ROOMS') {
    const numeric = field === 'ALLOW' && numericSenderChannels.has(channel);
    return value.split(',').every(raw => {
      const id = raw.trim();
      return !!id && id.length <= 2048 && id !== '*' && (!numeric || /^\d+$/.test(id));
    });
  }
  if (field === 'SERVER') {
    const match = /^https:\/\/([A-Za-z0-9.-]+|\[[A-Fa-f0-9:.]+\])(?::[1-9][0-9]{0,4})?\/?$/.exec(value);
    if (!match || !URL.canParse(value)) return false;
    const host = match[1];
    // URL normalizes alternate numeric hosts. Never forward credentials to
    // an IPv4 address that differs from the one shown in the editor.
    return host.startsWith('[') || new URL(value).hostname === host.toLowerCase();
  }
  if (field === 'GRAPH_VERSION') return /^v\d+\.\d+$/.test(value);
  if (field === 'APP_ID' && (channel === 'feishu' || channel === 'lark')) return /^cli_[0-9a-fA-F]{16}$/.test(value);
  if (['PAGE_ID', 'PHONE_ID', 'ACCOUNT_ID'].includes(field)) return /^\d+$/.test(value);
  return true;
}
export type ImSession = {
  key: string;
  generation: string;
  sender: string;
  room: string;
  count: number;
  updated: number;
  paused: boolean;
};
export type ImStatus =
  | 'stopped'
  | 'starting'
  | 'running'
  | 'listening'
  | 'connected'
  | 'retrying'
  | 'syncGap'
  | 'failed'
  | 'stopping'
  | 'deliveryError';
export type ImState = {
  id: string;
  runId?: string;
  // Scoped to this host/account. Config revisions alone miss status and session changes.
  version?: number;
  configError?: 'damaged' | 'unreadable';
  status: ImStatus;
  values: Record<string, string>;
  saved: string[];
  sessions: ImSession[];
  revision: string;
  scope: string;
};
export type ImCommand =
  | { action: 'list'; scope?: string; known?: Record<string, number> }
  | {
      action: 'open' | 'save' | 'start' | 'stop' | 'remove' | 'reset' | 'pause' | 'resume';
      id: string;
      revision: string;
      scope: string;
      values?: Record<string, string>;
      key?: string;
      runId?: string;
      generation?: string;
    };
export type ImApi = (cmd: ImCommand) => Promise<ImState[]>;
