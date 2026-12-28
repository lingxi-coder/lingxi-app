import type { NativeLocale } from './nativeLocale';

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
// The native stop panel and the chat must agree even while stopping is unconfirmed.
const phaseNames: Record<NativeLocale, Record<Phase, string>> = {
  'zh-Hans': { confirm:'等待目标机确认', working:'处理中', observing:'正在观察', acting:'正在调用桌面工具', approval:'等待授权或答复', stopping:'正在停止', unconfirmed:'停止未确认', stopped:'已停止', ended:'回合结束', failed:'任务失败', interrupted:'连接中断' },
  'zh-Hant': { confirm:'等待目標電腦確認', working:'處理中', observing:'正在觀察', acting:'正在呼叫桌面工具', approval:'等待授權或答覆', stopping:'正在停止', unconfirmed:'停止未確認', stopped:'已停止', ended:'回合結束', failed:'任務失敗', interrupted:'連線中斷' },
  en: { confirm:'Awaiting confirmation', working:'Working', observing:'Observing', acting:'Using desktop tools', approval:'Awaiting input', stopping:'Stopping', unconfirmed:'Stop unconfirmed', stopped:'Stopped', ended:'Turn ended', failed:'Task failed', interrupted:'Connection lost' },
  ja: { confirm:'確認待ち', working:'処理中', observing:'観察中', acting:'デスクトップ操作中', approval:'承認または応答待ち', stopping:'停止中', unconfirmed:'停止未確認', stopped:'停止済み', ended:'ターン終了', failed:'タスク失敗', interrupted:'接続が切れました' },
  ko: { confirm:'확인 대기 중', working:'처리 중', observing:'관찰 중', acting:'데스크톱 도구 사용 중', approval:'승인 또는 응답 대기 중', stopping:'중지 중', unconfirmed:'중지 미확인', stopped:'중지됨', ended:'턴 종료', failed:'작업 실패', interrupted:'연결 끊김' },
};
export function phaseText(phase: Phase, locale: NativeLocale) {
  return phaseNames[locale][phase];
}
