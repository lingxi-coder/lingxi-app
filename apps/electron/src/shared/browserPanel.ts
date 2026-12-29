export const CH_BROWSER_PANEL = 'lingxi:browser-panel';
export const viewport = { width: 960, height: 800 };
export type PanelCommand =
  | { action: 'open' | 'frame' | 'close' | 'take' | 'new' }
  | { action: 'release'; lease: string; noteDocument?: string }
  | { action: 'select' | 'remove'; tabId: number }
  | { action: 'navigate'; url: string; approvalToken?: string }
  | { action: 'click' | 'pick' | 'move' | 'scroll'; x: number; y: number; delta?: number; document: string }
  | { action: 'key' | 'type'; text: string; document: string };
export interface ElementNote {
  selector: string;
  url: string;
  tag: string;
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface PanelState {
  manual: boolean;
  lease?: string;
  tabs: { id: number; url: string }[];
  tabId: number;
  document?: string;
  jpeg?: string;
  cursor?: { x: number; y: number };
  approval?: { origin: string; token: string };
  note?: ElementNote;
  blocked?: string;
}

export function isPanelCommand(value: unknown): value is PanelCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const cmd = value as Record<string, unknown>;
  const hasDocument = typeof cmd.document === 'string' && cmd.document.length > 0 && cmd.document.length <= 128;
  switch (cmd.action) {
    case 'open':
    case 'close':
    case 'new':
    case 'take':
    case 'frame':
      return !('document' in cmd);
    case 'release':
      return (
        !('document' in cmd) &&
        typeof cmd.lease === 'string' &&
        cmd.lease.length === 36 &&
        (cmd.noteDocument === undefined || (typeof cmd.noteDocument === 'string' && cmd.noteDocument.length === 64))
      );
    case 'select':
    case 'remove':
      return !('document' in cmd) && Number.isSafeInteger(cmd.tabId) && Number(cmd.tabId) > 0;
    case 'navigate':
      return (
        !('document' in cmd) &&
        typeof cmd.url === 'string' &&
        cmd.url.length <= 8192 &&
        (cmd.approvalToken === undefined || (typeof cmd.approvalToken === 'string' && cmd.approvalToken.length === 36))
      );
    case 'click':
    case 'move':
    case 'pick':
    case 'scroll':
      return (
        hasDocument &&
        typeof cmd.x === 'number' &&
        cmd.x >= 0 &&
        cmd.x < viewport.width &&
        typeof cmd.y === 'number' &&
        cmd.y >= 0 &&
        cmd.y < viewport.height &&
        (cmd.action !== 'scroll' || Number.isFinite(cmd.delta))
      );
    case 'key':
    case 'type':
      return (
        !('x' in cmd) &&
        !('y' in cmd) &&
        hasDocument &&
        typeof cmd.text === 'string' &&
        cmd.text.length <= (cmd.action === 'key' ? 128 : 65536)
      );
    default:
      return false;
  }
}

// A captured pointer, a fractional edge or a moving window can put the event
// outside the frame. Never clamp it onto an unrelated control at the edge.
export function panelPointerCommand(
  action: 'move' | 'pick' | 'click' | 'scroll',
  document: string,
  rect: { left: number; top: number; width: number; height: number },
  event: { clientX: number; clientY: number; deltaY?: number },
): PanelCommand | undefined {
  if (!(rect.width > 0 && rect.height > 0)) return;
  if (action === 'scroll' && !event.deltaY) return;
  const cmd = {
    action,
    document,
    x: Math.floor(((event.clientX - rect.left) * viewport.width) / rect.width),
    y: Math.floor(((event.clientY - rect.top) * viewport.height) / rect.height),
    ...(action === 'scroll' ? { delta: event.deltaY } : {}),
  };
  return isPanelCommand(cmd) ? cmd : undefined;
}
