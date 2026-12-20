export const CH_BOT_DESKTOP = 'lingxi:bots:desktop';
export const CH_BOT_DESKTOP_CHANGED = 'lingxi:bots:desktop-changed';
export const DESKTOP_PROTOCOL = 3;
export const DESKTOP_STATE = 'bot.desktop.state';
export const phases = ['confirm','working','observing','acting','approval','stopping','unconfirmed','ended','stopped','failed','interrupted'] as const;
export type Phase = typeof phases[number];
export function busy(phase?: Phase) {
  return !!phase && !['ended', 'stopped', 'failed', 'interrupted'].includes(phase);
}
export interface Target {
  id: string;
  name: string;
  allowed: boolean;
  status: 'ready' | 'disabled' | 'unsupported' | 'offline' | 'connecting' | 'pairing' | 'unavailable';
  code?: string;
  executor?: string;
  phase?: Phase;
  /** Opaque per-run identity for a window’s stop button. Never sent over Remote Control. */
  runId?: string;
  observeOnly?: boolean;
  blocked?: number;
  occupied?: boolean;
}
export type DesktopCommand =
  | { action: 'list' | 'discover'; bot: string }
  | { action: 'grant' | 'revoke'; bot: string; id: string }
  | { action: 'stop'; bot: string; id: string; runId: string }
  | { action: 'start'; bot: string; id: string; session: string; task: string; observeOnly: boolean };
export interface DesktopView { targets: Target[]; remote: 'off' | 'online' | 'error' | 'loading'; revision: number }
export const shortcut = '⌘⇧.';
export function phaseText(phase: Phase, zh: boolean) {
  const names: Record<Phase, string> = zh
    ? { confirm:'等待目标机确认', working:'处理中', observing:'正在观察', acting:'正在调用桌面工具', approval:'等待授权或答复', stopping:'正在停止', unconfirmed:'停止未确认', stopped:'已停止', ended:'回合结束', failed:'任务失败', interrupted:'连接中断' }
    : { confirm:'Awaiting confirmation', working:'Working', observing:'Observing', acting:'Using desktop tools', approval:'Awaiting input', stopping:'Stopping', unconfirmed:'Stop unconfirmed', stopped:'Stopped', ended:'Turn ended', failed:'Task failed', interrupted:'Connection lost' };
  return names[phase];
}
