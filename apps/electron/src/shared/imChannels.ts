export const IM_COMMAND = 'lingxi:im:command';
export type Channel = {
  id: string;
  label: string;
  fields: string[];
  kind: 'socket' | 'poll' | 'hook' | 'local';
};
function channel(id: string, label: string, keys: string, kind: Channel['kind'] = 'socket'): Channel {
  return {
    id,
    label,
    kind,
    fields: [...(id === 'fakechat' ? [] : ['ALLOW']), ...keys.split(' ').filter(Boolean)],
  };
}
const meta = 'APP_SECRET VERIFY_TOKEN ACCESS_TOKEN GRAPH_VERSION PORT ';
export const channels = [
  channel('fakechat', 'Fakechat', 'PORT', 'local'),
  channel('weixin', '微信 · Weixin', 'BOT_TOKEN', 'poll'),
  channel('telegram', 'Telegram', 'BOT_TOKEN'),
  channel('slack', 'Slack', 'APP_TOKEN BOT_TOKEN'),
  channel('discord', 'Discord', 'BOT_TOKEN'),
  channel('imessage', 'iMessage', '', 'local'),
  channel('wecom', '企业微信 · WeCom', 'BOT_ID SECRET'),
  channel('feishu', '飞书', 'APP_ID APP_SECRET'),
  channel('lark', 'Lark', 'APP_ID APP_SECRET'),
  channel('dingtalk', '钉钉 · DingTalk', 'CLIENT_ID CLIENT_SECRET'),
  channel('whatsapp', 'WhatsApp Business', meta + 'PHONE_ID', 'hook'),
  channel('messenger', 'Messenger', meta + 'PAGE_ID', 'hook'),
  channel('instagram', 'Instagram', meta + 'ACCOUNT_ID', 'hook'),
  channel('line', 'LINE', 'CHANNEL_SECRET ACCESS_TOKEN DESTINATION PORT', 'hook'),
  channel('viber', 'Viber', 'BOT_TOKEN PORT', 'hook'),
  channel('matrix', 'Matrix', 'SERVER USER ACCESS_TOKEN ROOMS', 'poll'),
  channel('zulip', 'Zulip', 'SERVER EMAIL API_KEY', 'poll'),
];
export const secretField = (key: string) => /(TOKEN|SECRET|API_KEY)$/.test(key);
export type ImSession = {
  key: string;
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
  | 'failed'
  | 'stopping'
  | 'deliveryError';
export type ImState = {
  id: string;
  status: ImStatus;
  values: Record<string, string>;
  saved: string[];
  sessions: ImSession[];
  revision: string;
  scope: string;
};
export type ImCommand =
  | { action: 'list' }
  | {
      action: 'open' | 'save' | 'start' | 'stop' | 'remove' | 'reset' | 'pause' | 'resume';
      id: string;
      revision: string;
      scope: string;
      values?: Record<string, string>;
      key?: string;
    };
export type ImApi = (cmd: ImCommand) => Promise<ImState[]>;
