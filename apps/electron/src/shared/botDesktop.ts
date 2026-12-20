export const CH_BOT_DESKTOP = 'lingxi:bots:desktop';
export type Phase = 'confirm' | 'working' | 'observing' | 'acting' | 'approval' | 'stopping' | 'ended' | 'stopped' | 'failed';
export function busy(phase?: Phase) {
  return !!phase && !['ended', 'stopped', 'failed'].includes(phase);
}
export interface Target {
  id: string;
  name: string;
  allowed: boolean;
  status: 'ready' | 'disabled' | 'unsupported' | 'offline' | 'connecting' | 'pairing' | 'unavailable';
  code?: string;
  executor?: string;
  phase?: Phase;
  observeOnly?: boolean;
  blocked?: number;
  occupied?: boolean;
}
export type DesktopCommand =
  | { action: 'list' | 'discover'; bot: string }
  | { action: 'grant' | 'revoke' | 'stop'; bot: string; id: string }
  | { action: 'start'; bot: string; id: string; session: string; task: string; observeOnly: boolean };
export interface DesktopView { targets: Target[]; remote: 'off' | 'online' | 'error' }
export const shortcut = '⌘⇧.';
export function phaseText(phase: Phase, zh: boolean) {
  const names: Record<Phase, string> = zh
    ? { confirm:'等待目标机确认', working:'处理中', observing:'正在观察', acting:'正在调用桌面工具', approval:'等待授权或答复', stopping:'正在停止', stopped:'已停止', ended:'回合结束', failed:'中断或失败' }
    : { confirm:'Awaiting confirmation', working:'Working', observing:'Observing', acting:'Using desktop tools', approval:'Awaiting input', stopping:'Stopping', stopped:'Stopped', ended:'Turn ended', failed:'Interrupted or failed' };
  return names[phase];
}
