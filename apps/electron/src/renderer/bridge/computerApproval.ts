import type { ComputerAccessRequestDto, ComputerAccessResponseDto } from '@lingxi/bridge-client';
import { tr } from '../i18n/locale';
import type { LingxiApi } from './lingxi';
import { validBundleId } from '../../shared/applicationIcon';

export function singleApplication(request: ComputerAccessRequestDto | null) {
  if (!request || request.apps.length !== 1 || request.interaction || request.tcc_state
    || request.clipboard_read || request.clipboard_write || request.system_key_combos) return undefined;
  return request.apps[0]!.label;
}

export type ApprovalListener = Parameters<LingxiApi['onEvent']>[0];

// A policy write invalidates in-flight request_access calls. Subscribe before
// replying and commit only after the runtime has finished processing approval.
export async function approveAndRemember(
  host: Pick<LingxiApi, 'approveComputerAccess' | 'computerSettings'>, listeners: Set<ApprovalListener>,
  sessionId: string, request: ComputerAccessRequestDto, response: ComputerAccessResponseDto,
  revision: string, acknowledge: () => void,
) {
  const bundleId = singleApplication(request);
  if (!validBundleId(bundleId) || response.granted_apps.length !== 1 || response.granted_apps[0] !== bundleId) {
    throw new Error('Invalid application approval');
  }
  let resolve!: (confirmed: boolean) => void;
  const promise = new Promise<boolean>(done => { resolve = done; });
  const listener: ApprovalListener = ({ sessionId: source, event }) => {
    if (source !== sessionId) return;
    if (event.type === 'tool_use_result' && (event.tool === 'mcp__computer-use__request_access' || event.tool === 'computer')) {
      if (event.is_error) return;
      try {
        const granted: unknown = JSON.parse(event.result_json)?.granted;
        if (Array.isArray(granted) && granted.some(app => (app?.bundleId ?? app) === bundleId)) resolve(true);
      } catch { /* Ignore unrelated or malformed results. */ }
    }
    if (event.type === 'turn_ended' || event.type === 'session_ended') resolve(false);
  };
  listeners.add(listener);
  const timer = setTimeout(() => resolve(false), 30000);
  try {
    await host.approveComputerAccess(sessionId, request.request_id, response);
    acknowledge();
    if (!await promise) throw new Error(tr('desktop_computer_unconfirmed'));
    await host.computerSettings.execute({ action: 'setApplication', bundleId, revision, permission: 'allow' });
  } finally {
    clearTimeout(timer);
    listeners.delete(listener);
  }
}
