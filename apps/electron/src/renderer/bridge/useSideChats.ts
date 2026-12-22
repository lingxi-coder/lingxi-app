import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClientEvent, PermissionRequest, ImageRefDto } from '@lingxi/bridge-client';
import type { AllowedClientCommand } from '../../shared/clientCommands';
import { SideChatSync } from './sideChatSync';
import { appendUserPrompt } from './conversation';
import type { ImageAttachment } from './imageInput';
import { admitQueuedPrompt, editQueuedPrompt, queueSidePrompt, rejectQueuedPrompt, acknowledgeSidePrompt, disconnectSideChat, newSideChat, reduceSideChat, replaySideEvents, reconcileSideChat, sidePageStart, sideCommandInput, sidePlanPrompt, type SideChatState } from './sideChatState';
import { acknowledgeSideSlashPrompt, isSideSlashTerminalError, restoreSideSlashPromptAfterError, type SideSlashSubmissionSnapshot } from './sideSlashDraftRecovery.js';

type SideEnvelope = { type: string; side_id?: string; side_ids?: string[]; request_id?: string; events_json?: string[]; request?: PermissionRequest; event_json?: string; message?: string };
type SideSubmission = { text?: string; images?: ImageAttachment[]; slash?: SideSlashSubmissionSnapshot; queued?: SideChatState['queued'][number] };
type Pending = SideSubmission & { hostId: string; sideId?: string; resolve(value: string): void; reject(error: Error): void };
export function useSideChats(hostId?: string) {
  const [sides, setSides] = useState<Record<string, SideChatState>>({});
  const [failedHosts, setFailedHosts] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string>();
  const [open, setOpen] = useState(false);
  // Only UI preferences belong in renderer storage. Actual history and model
  // context are owned by the native host.
  const [restoredFor, setRestoredFor] = useState<string>();
  useEffect(() => {
    setRestoredFor(hostId);
    if (!hostId) { setOpen(false); return; }
    try {
      const saved = JSON.parse(localStorage.getItem('side-chat-view:' + hostId) ?? 'null');
      setSelectedId(typeof saved?.id === 'string' ? saved.id : undefined);
      setOpen(saved?.open === true);
    } catch { setOpen(false); setSelectedId(undefined); }
  }, [hostId]);
  const pending = useRef(new Map<string, Pending>());
  const pendingSlash = useRef(new Map<string, SideSlashSubmissionSnapshot>());
  const nextSlashTurn = useRef(Date.now());
  const ended = useRef(new Set<string>());
  const disconnected = useRef(new Set<string>());
  const sequences = useRef(new Map<string, number>());
  const submitting = useRef(new Set<string>());
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const ending = useRef(new Set<string>());
  const send = useCallback((sessionId: string, command: object) => {
    const host = window.lingxi;
    if (!host) return Promise.reject(new Error('Host is unavailable'));
    return host.command(sessionId, command as AllowedClientCommand);
  }, []);
  // The subscription covers background hosts too. Switching tabs does not
  // invalidate a synchronized child or its live model/control subscriptions.
  const [sync] = useState(() => new SideChatSync(send, sessionId => {
    setFailedHosts(current => new Set(current).add(sessionId));
  }));
  useEffect(() => () => sync.clear(), [sync]);
  const request = useCallback((sessionId: string, command: object, sideId?: string, submission: SideSubmission = {}) => {
    const { slash } = submission;
    const requestId = crypto.randomUUID();
    return new Promise<string>((resolve, reject) => {
      if (slash) pendingSlash.current.set(`${sessionId}:${slash.sideId}:${slash.turnId}`, slash);
      pending.current.set(requestId, { hostId: sessionId, sideId, ...submission, resolve, reject });
      void send(sessionId, { ...command, request_id: requestId }).catch((error: Error) => {
        pending.current.delete(requestId);
        if (slash) pendingSlash.current.delete(`${sessionId}:${slash.sideId}:${slash.turnId}`);
        reject(error);
      });
    });
  }, [send]);
  const hydrate = useCallback(async (sessionId: string, sideId: string) => {
    // Listings are independent admissions; they must not occupy the prompt latch.
    const commands = [{ type: 'list_models' }, { type: 'get_conversation_controls' }, { type: 'refresh_listings', which: [{ type: 'slash_commands' }] }];
    await Promise.all(commands.map((command) => request(sessionId, { type: 'side_chat_submit', side_id: sideId, command_json: JSON.stringify(command) }, sideId)));
  }, [request]);
  const refreshControls = useCallback((sessionId: string, id: string) =>
    request(sessionId, { type: 'side_chat_submit', side_id: id,
      command_json: JSON.stringify({ type: 'get_conversation_controls' }) }, id), [request]);
  const reportHydration = useCallback((sessionId: string, sideId: string) => {
    void hydrate(sessionId, sideId).catch((error) => setSides((current) => current[sideId] ? { ...current, [sideId]: { ...current[sideId], error: String(error) } } : current));
  }, [hydrate]);
  useEffect(() => {
    const host = window.lingxi;
    if (!host) return;
    return host.onEvent(({ sessionId, sequence, event: raw }) => {
      const event = raw as unknown as SideEnvelope;
      if (event.type === 'session_ended') {
        sync.reset(sessionId);
        disconnected.current.delete(sessionId);
        sequences.current.delete(sessionId);
        setFailedHosts(current => { const next = new Set(current); next.delete(sessionId); return next; });
        setSides((current) => Object.fromEntries(Object.entries(current).filter(([, side]) => side.hostId !== sessionId)));
        for (const [id, request] of pending.current) if (request.hostId === sessionId) { request.reject(new Error('Host ended')); pending.current.delete(id); }
        for (const [key, slash] of pendingSlash.current) if (slash.hostId === sessionId) pendingSlash.current.delete(key);
        return;
      }
      if (Number.isFinite(sequence)) {
        if (sequence <= (sequences.current.get(sessionId) ?? -1)) return;
        const last = sequences.current.get(sessionId);
        if (last !== undefined && sequence > last + 1) sync.invalidate(sessionId);
        sequences.current.set(sessionId, sequence);
      }
      if (!event.type.startsWith('side_chat_')) return;
      const id = event.side_id;
      if (id && ended.current.has(`${sessionId}:${id}`)) return;
      const request = event.request_id ? pending.current.get(event.request_id) : undefined;
      if (event.type === 'side_chat_created' && id) {
        // Replayed acknowledgements never reopen ended or abandoned creations.
        if (!request || request.hostId !== sessionId) return;
        setSides((current) => current[id] ? current : ({ ...current, [id]: request?.text ? acknowledgeSidePrompt(newSideChat(id, sessionId), request.text) : newSideChat(id, sessionId) }));
        sync.received(sessionId, id);
        setSelectedId(id); setOpen(true);
        request?.resolve(id);
        reportHydration(sessionId, id);
      } else if (event.type === 'side_chat_list') {
        sync.listed(sessionId, event.side_ids ?? []);
      } else if (event.type === 'side_chat_snapshot' && id) {
        try {
          if (!Array.isArray(event.events_json)) throw new Error('Missing Side Chat snapshot');
          const events = event.events_json.map(json => JSON.parse(json) as ClientEvent);
          const restored = replaySideEvents(id, sessionId, events);
          sync.received(sessionId, id);
          setSides((current) => {
            const previous = current[id];
            const side = reconcileSideChat(restored, previous);
            return { ...current, [id]: { ...side, queued: previous?.queued ?? [], draft: previous?.draft ?? '', images: previous?.images ?? [], draftRevision: previous?.draftRevision ?? side.draftRevision, closing: previous?.closing ?? false, ending: previous?.ending ?? false, error: previous?.restoring ? undefined : previous?.error } };
          });
          reportHydration(sessionId, id);
        } catch { sync.failed(sessionId, id); }
      } else if (event.type === 'side_chat_event' && id) {
        try {
          const inner = JSON.parse(event.event_json ?? '{}') as ClientEvent;
          if (inner.type === 'tool_use_result' && !inner.is_error && (inner.tool === 'EnterPlanMode' || inner.tool === 'ExitPlanMode')) {
            void refreshControls(sessionId, id).catch(() => undefined);
          }
          const turnId = inner.type === 'slash_command_result' || inner.type === 'turn_started' ? inner.turn_id : undefined;
          const key = turnId === undefined ? undefined : `${sessionId}:${id}:${turnId}`;
          const slash = key ? pendingSlash.current.get(key) : undefined;
          const slashError = slash && isSideSlashTerminalError(inner, slash);
          const restoreAfterError = slashError && slash.acknowledged;
          if (slash && key) {
            if (inner.type === 'turn_started' || (inner.type === 'slash_command_result' && !slashError)) {
              pendingSlash.current.delete(key);
            } else if (slashError && !slash.acknowledged) {
              slash.terminalError = true;
            } else if (restoreAfterError) {
              pendingSlash.current.delete(key);
            }
          }
          setSides((current) => {
            const side = current[id];
            if (!side) return current;
            // The child stores the raw skill invocation only in replay. Its first
            // live turn_started confirms that it belongs in the transcript.
            const admitted = slash && inner.type === 'turn_started'
              ? { ...side, conversation: appendUserPrompt(side.conversation, slash.text, slash.images) }
              : side;
            let next = reduceSideChat(admitted, inner);
            if (restoreAfterError && slash) next = restoreSideSlashPromptAfterError(next, slash);
            return { ...current, [id]: next };
          });
        } catch { sync.failed(sessionId, id); }
      } else if (event.type === 'side_chat_permission' && id && event.request) {
        const permission = event.request;
        setSides((current) => {
          const side = current[id];
          if (!side) return current;
          return { ...current, [id]: { ...side, permissions: [...side.permissions.filter((entry) => entry.request_id !== permission.request_id), permission] } };
        });
      } else if (event.type === 'side_chat_submitted' && id) {
        if (request?.queued || request?.text) setSides((current) => {
          const side = current[id];
          if (!side) return current;
          if (request.queued) return { ...current, [id]: admitQueuedPrompt(side, request.queued) };
          const next = request.slash
            ? acknowledgeSideSlashPrompt(side, request.slash)
            : { ...acknowledgeSidePrompt(side, request.text!, request.images), images: side.images.filter((image) => !request.images?.some((submitted) => submitted.id === image.id)) };
          return { ...current, [id]: next };
        });
        if (request?.slash) {
          const key = `${sessionId}:${request.slash.sideId}:${request.slash.turnId}`;
          if (request.slash.terminalError) pendingSlash.current.delete(key);
          else request.slash.acknowledged = true;
        }
        request?.resolve(id);
      } else if (event.type === 'side_chat_ended' && id) {
        if (ending.current.delete(`${sessionId}:${id}`)) {
          try {
            const key = 'side-chat-view:' + sessionId;
            if (JSON.parse(localStorage.getItem(key) ?? 'null')?.id === id) localStorage.removeItem(key);
          } catch { /* Optional UI preference only. */ }
          setSelectedId(current => current === id ? undefined : current);
        }
        sync.forget(sessionId, id);
        ended.current.add(`${sessionId}:${id}`);
        for (const [key, slash] of pendingSlash.current) if (slash.hostId === sessionId && slash.sideId === id) pendingSlash.current.delete(key);
        for (const [requestId, admission] of pending.current) if (admission.sideId === id && admission.hostId === sessionId) {
          admission.reject(new Error('Side Chat ended'));
          pending.current.delete(requestId);
        }
        setSides((current) => { const next = { ...current }; delete next[id]; return next; });
      } else if (event.type === 'side_chat_error') {
        if (!event.request_id && id && sync.waiting(sessionId, id)) sync.failed(sessionId, id);
        if (!id && !event.request_id && event.message === 'side_chat_local_recovery_retrying') {
          setFailedHosts(current => { const next = new Set(current); next.delete(sessionId); return next; });
          return;
        }
        if (!id && !event.request_id && event.message === 'side_chat_local_recovery_failed') {
          setFailedHosts(current => new Set(current).add(sessionId));
          return;
        }
        if (request?.slash) pendingSlash.current.delete(`${sessionId}:${request.slash.sideId}:${request.slash.turnId}`);
        if (id && event.message === 'side_chat_restore_failed') {
          setSides(current => current[id] ? { ...current, [id]: { ...current[id], restoring: true, restoreFailed: true, ending: false } } : current);
          return;
        }
        const error = new Error(event.message ?? 'Side Chat request failed');
        // End has no request_id. Keep the child read-only after a failed
        // cleanup, but release its admission latch so End can be retried.
        const endFailed = id && !event.request_id;
        if (endFailed) ending.current.delete(`${sessionId}:${id}`);
        if (id && !request?.queued) setSides((current) => current[id] ? { ...current, [id]: { ...current[id], ...(endFailed ? { ending: false } : {}), error: error.message } } : current);
        request?.reject(error);
      }
      if (request && event.request_id && ['side_chat_created', 'side_chat_submitted', 'side_chat_error'].includes(event.type)) pending.current.delete(event.request_id);
    });
  }, [sync, reportHydration, refreshControls]);
  useEffect(() => {
    const host = window.lingxi;
    if (!host) return;
    return host.onConnectionStateChanged(({ sessionId, event }) => {
      if (event.status === 'connected') {
        // Engine recovery can publish authoritative snapshots before connected.
        if (!disconnected.current.delete(sessionId)) sync.invalidate(sessionId);
        sync.list(sessionId);
      }
      if (event.status === 'disconnected' || event.status === 'error' || event.status === 'restarting') {
        disconnected.current.add(sessionId);
        sync.reset(sessionId);
        sequences.current.delete(sessionId);
        for (const [id, request] of pending.current) if (request.hostId === sessionId) {
          request.reject(new Error('The engine disconnected. This Side Chat request will not be replayed.'));
          pending.current.delete(id);
        }
        for (const [key, slash] of pendingSlash.current) if (slash.hostId === sessionId) pendingSlash.current.delete(key);
        setSides((current) => Object.fromEntries(Object.entries(current).map(([id, side]) => [id, side.hostId === sessionId ? disconnectSideChat(side) : side])));
      }
    });
  }, [sync]);
  const retryRecovery = useCallback(() => {
    if (!hostId) return;
    setFailedHosts(current => { const next = new Set(current); next.delete(hostId); return next; });
    sync.reset(hostId);
    sync.list(hostId);
  }, [hostId, sync]);
  useEffect(() => { if (hostId) sync.list(hostId); }, [hostId, sync]);
  useEffect(() => () => { for (const request of pending.current.values()) request.reject(new Error('Side Chat closed')); pending.current.clear(); pendingSlash.current.clear(); }, []);
  const create = useCallback(async (text?: string) => {
    if (!hostId) throw new Error('Select a session first');
    if (submitting.current.has(hostId)) throw new Error('Side Chat is opening');
    submitting.current.add(hostId);
    try { return await request(hostId, { type: 'side_chat_create', ...(text ? { initial_input: text } : {}) }, undefined, { text }); }
    finally { submitting.current.delete(hostId); }
  }, [hostId, request]);
  const retried = useRef(new WeakSet<object>());
  const submit = useCallback(async (side: SideChatState, command: object, text?: string, images?: ImageAttachment[], queued?: SideSubmission['queued']) => {
    if (side.restoring) throw new Error('This Side Chat is being restored.');
    if (side.closing) throw new Error('Side Chat is closing');
    const isPrompt = text !== undefined;
    // Keep permission changes (including native confirmation) and prompt
    // admission mutually exclusive. Cancellation and approvals must stay live.
    const exclusive = !!queued || isPrompt || ('type' in command && (command.type === 'set_permission_mode' || command.type === 'set_plan_mode'));
    if (exclusive) {
      if (submitting.current.has(side.id)) throw new Error('Side Chat is processing another request.');
      submitting.current.add(side.id);
      setBusyIds(new Set(submitting.current));
    }
    try {
      const isSlash = isPrompt && 'type' in command && command.type === 'run_slash_command';
      const turnId = isSlash ? ++nextSlashTurn.current : undefined;
      const plan = text === undefined ? undefined : sidePlanPrompt(text);
      if (plan) {
        await request(side.hostId, { type: 'side_chat_submit', side_id: side.id,
          command_json: JSON.stringify({ type: 'set_plan_mode', enabled: true }) }, side.id);
      }
      const submittedCommand = turnId === undefined ? command : { ...command, turn_id: turnId };
      const slash: SideSlashSubmissionSnapshot | undefined = turnId === undefined || text === undefined
        ? undefined
        : { hostId: side.hostId, sideId: side.id, turnId, text, images: [...(images ?? [])], draftRevision: side.draftRevision, acknowledged: false, terminalError: false };
      await request(side.hostId, { type: 'side_chat_submit', side_id: side.id, command_json: JSON.stringify(submittedCommand) }, side.id, { text, images, slash, queued });
      if ('type' in command && (command.type === 'set_model' || command.type === 'set_permission_mode')) {
        await request(side.hostId, { type: 'side_chat_submit', side_id: side.id, command_json: JSON.stringify({ type: 'get_conversation_controls' }) }, side.id);
      }
    }
    catch (error) {
      // Native publishes turn_ended just before releasing its running slot.
      // Retry only an explicit rejection, never an ambiguous transport error.
      if (queued && error instanceof Error && error.message === 'side chat is busy' && !retried.current.has(queued)) {
        retried.current.add(queued);
        await new Promise(resolve => setTimeout(resolve, 100));
        return;
      }
      setSides(current => {
        const latest = current[side.id];
        if (!latest || (queued && latest.queued[0] !== queued)) return current;
        return { ...current, [side.id]: { ...(queued ? rejectQueuedPrompt(latest, queued) : latest), error: String(error) } };
      });
      if (!queued) throw error;
    }
    finally {
      if (exclusive) {
        submitting.current.delete(side.id);
        setBusyIds(new Set(submitting.current));
      }
    }
  }, [request]);
  // Native side sessions accept one turn at a time. Drain every child,
  // including hidden tabs, only after the preceding turn has finished.
  useEffect(() => {
    for (const side of Object.values(sides)) {
      const row = side.queued[0];
      if (!row || side.conversation.running || side.restoring || side.closing || submitting.current.has(side.id)) continue;
      const images = row.attachments.map(({ media_type, base64 }) => ({ media_type, base64 }));
      void submit(side, sideCommandInput(row.text, images), undefined, undefined, row);
    }
  }, [sides, busyIds, submit]);
  const visibleSides = Object.values(sides).filter((side) => side.hostId === hostId);
  const selected = visibleSides.find((side) => side.id === selectedId) ?? visibleSides.at(-1);
  useEffect(() => {
    // A sibling can arrive before the previously selected child's snapshot.
    if (!hostId || !selected || restoredFor !== hostId || (selectedId && selectedId !== selected.id)) return;
    try {
      localStorage.setItem('side-chat-view:' + hostId, JSON.stringify({ id: selected.id, open }));
    } catch { /* Private windows can still recover from the native snapshot. */ }
  }, [hostId, selected?.id, selectedId, restoredFor, open]);
  const historyId = selected?.id;
  const loadMoreHistory = useCallback(async () => {
    if (!historyId) return;
    setSides(current => {
      const side = current[historyId];
      if (!side?.historyStart || side.hostId !== hostId) return current;
      return { ...current, [side.id]: { ...side, historyStart: sidePageStart(side.conversation.items, side.historyStart) } };
    });
  }, [historyId, hostId]);
  return { loadMoreHistory, recoveryFailed: !!hostId && failedHosts.has(hostId), retryRecovery, sides: visibleSides, selected, busy: !!selected && busyIds.has(selected.id), open, setOpen, select: setSelectedId, create,
    draft(id: string, draft: string) { setSides((current) => {
      const side = current[id];
      if (!side || side.draft === draft) return current;
      return { ...current, [id]: { ...side, draft, draftRevision: side.draftRevision + 1 } };
    }); },
    images(id: string, update: ImageAttachment[] | ((current: ImageAttachment[]) => ImageAttachment[])) { setSides((current) => {
      const side = current[id];
      if (!side) return current;
      const images = typeof update === 'function' ? update(side.images) : update;
      const unchanged = side.images.length === images.length && side.images.every((image, index) => image.id === images[index]?.id);
      if (unchanged) return current;
      return { ...current, [id]: { ...side, images, draftRevision: side.draftRevision + 1 } };
    }); },
    editLastQueuedPrompt(side: SideChatState) {
      const row = side.queued.at(-1);
      // The head remains visible while native admission is in flight.
      if (!row || side.closing || side.restoring || (row === side.queued[0] && submitting.current.has(side.id))) return false;
      setSides(current => {
        const latest = current[side.id];
        if (!latest || latest.hostId !== side.hostId || latest.draftRevision !== side.draftRevision) return current;
        const next = editQueuedPrompt(latest, row);
        return next === latest ? current : { ...current, [side.id]: next };
      });
      return true;
    },
    sendPrompt(side: SideChatState) {
      if (!side.draft.trimStart().startsWith('/')) {
        const now = Date.now();
        setSides(current => current[side.id]?.draftRevision === side.draftRevision
          ? { ...current, [side.id]: queueSidePrompt(current[side.id], now) } : current);
        return Promise.resolve();
      }
      const images = side.images.map(({ media_type, base64 }): ImageRefDto => ({ media_type, base64 }));
      const plan = sidePlanPrompt(side.draft);
      if (plan !== undefined) {
        const command = plan ? { type: 'send_prompt', text: plan, images } : { type: 'set_plan_mode', enabled: true };
        return submit(side, command, side.draft, plan ? side.images : []);
      }
      const command = sideCommandInput(side.draft, images);
      return submit(side, command, side.draft, side.images);
    },
    dismissResult(id: string) {
      setSides(current => {
        const side = current[id];
        return side ? { ...current, [id]: { ...side, conversation: { ...side.conversation, commandResult: null } } } : current;
      });
    },
    submit,
    async retrySide(side: SideChatState) {
      await send(side.hostId, { type: 'side_chat_get', side_id: side.id });
    },
    async end(side: SideChatState) {
      const key = `${side.hostId}:${side.id}`;
      if (ending.current.has(key)) return;
      ending.current.add(key);
      setSides((current) => current[side.id] ? ({ ...current, [side.id]: { ...current[side.id], closing: true, ending: true, error: undefined } }) : current);
      try { await send(side.hostId, { type: 'side_chat_end', side_id: side.id }); }
      catch (error) {
        ending.current.delete(key);
        setSides((current) => current[side.id] ? ({ ...current, [side.id]: { ...current[side.id], ending: false, error: String(error) } }) : current);
      }
    },
  };
}
export type SideChatsController = ReturnType<typeof useSideChats>;
