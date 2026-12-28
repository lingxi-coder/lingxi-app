import type { ComputerAccessRequestDto, ComputerAccessResponseDto } from '@lingxi/bridge-client';
import { tr } from '../i18n/locale';
import type { LingxiApi } from './lingxi';
import { validBundleId } from '../../shared/applicationIcon';
import { isTerminalModelError } from '../../shared/turnOutcome';

export function singleApplication(request: ComputerAccessRequestDto | null) {
  if (!request || request.apps.length !== 1 || request.interaction || request.tcc_state
    || request.clipboard_read || request.clipboard_write || request.system_key_combos) return undefined;
  return request.apps[0]!.label;
}

type ApprovalEvent = Parameters<Parameters<LingxiApi['onEvent']>[0]>[0];
type ApprovalHost = Pick<LingxiApi, 'approveComputerAccess' | 'computerSettings'>;
interface PendingApproval {
  sessionId: string;
  revision: string;
  bundleId: string;
  confirmed: boolean;
  finish(batch?: { next: Promise<string> }): void;
}

// The native adapter returns an object. Its MCP facade sends the same JSON in
// one text block. Never infer permission from prose or mixed tool results.
function grantedApps(result: string): unknown[] {
  try {
    const parsed = JSON.parse(result);
    const blocks = Array.isArray(parsed) ? parsed : parsed?.content ?? parsed?.data?.content;
    if (blocks === undefined) return Array.isArray(parsed?.granted) ? parsed.granted : [];
    if (!Array.isArray(blocks) || blocks.length !== 1 || blocks[0]?.type !== 'text' || typeof blocks[0].text !== 'string') return [];
    const body = JSON.parse(blocks[0].text);
    return Array.isArray(body?.granted) ? body.granted : [];
  } catch { return []; }
}

/** Every device-policy write invalidates running Computer Use turns. Record
 * the grant immediately but defer permanent access until this turn succeeds. */
export class ComputerApprovals {
  private pending = new Set<PendingApproval>();

  interrupt(sessionId?: string) {
    for (const item of this.pending) {
      if (!sessionId || item.sessionId === sessionId) item.finish();
    }
  }

  onEvent({ sessionId, event }: ApprovalEvent) {
    if (!this.pending.size) return;
    if (isTerminalModelError(event) || event.type === 'session_ended' || event.type === 'session_started'
        || event.type === 'session_resumed' || event.type === 'turn_started') {
      this.interrupt(sessionId);
    } else if (event.type === 'tool_use_result' && !event.is_error
        && (event.tool === 'mcp__computer-use__request_access' || event.tool === 'computer')) {
      const granted = grantedApps(event.result_json);
      for (const item of this.pending) {
        if (item.sessionId === sessionId && granted.some(app => app === item.bundleId
          || (app && typeof app === 'object' && 'bundleId' in app && app.bundleId === item.bundleId))) item.confirmed = true;
      }
    } else if (event.type === 'turn_ended') {
      // Serialize multiple verified grants from the same revision. A change
      // in another window still fails the host's revision check.
      const batches = new Map<string, { next: Promise<string> }>();
      for (const item of this.pending) {
        if (item.sessionId !== sessionId) continue;
        if (!item.confirmed || event.outcome?.type !== 'end_turn' || event.stop_reason === 'error') {
          item.finish();
          continue;
        }
        const batch = batches.get(item.revision) ?? { next: Promise.resolve(item.revision) };
        batches.set(item.revision, batch);
        item.finish(batch);
      }
    }
  }

  async approveAndRemember(
    host: ApprovalHost, sessionId: string, request: ComputerAccessRequestDto, response: ComputerAccessResponseDto,
    revision: string, acknowledge: () => void,
  ) {
    const bundleId = singleApplication(request);
    if (!validBundleId(bundleId) || response.granted_apps.length !== 1 || response.granted_apps[0] !== bundleId) {
      throw new Error('Invalid application approval');
    }
    let resolve!: PendingApproval['finish'];
    const completed = new Promise<{ next: Promise<string> } | undefined>(done => { resolve = done; });
    const item: PendingApproval = {
      sessionId, revision, bundleId, confirmed: false,
      finish: batch => { this.pending.delete(item); resolve(batch); },
    };
    this.pending.add(item);
    const timer = setTimeout(() => { if (!item.confirmed) item.finish(); }, 30_000);
    try {
      await host.approveComputerAccess(sessionId, request.request_id, response);
      acknowledge();
      const batch = await completed;
      if (!batch) throw new Error(tr('desktop_computer_unconfirmed'));
      batch.next = batch.next.then(async current => {
        const state = await host.computerSettings.execute({ action: 'setApplication', bundleId, revision: current, permission: 'allow' });
        return state.revision;
      });
      await batch.next;
    } finally {
      clearTimeout(timer);
      this.pending.delete(item);
    }
  }
}
