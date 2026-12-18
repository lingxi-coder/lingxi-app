import { useCallback, useEffect, useRef, useState } from 'react';
import { executionCommand, type ExecutionScope, type TeamTaskView } from './execution.js';
import type { TeamsApi } from './index.js';

const emptyTasks: TeamTaskView[] = [];
const activeStates = new Set<TeamTaskView['state']>(['queued', 'running', 'waiting', 'awaiting_approval']);
const activeRefreshMs = 1_000;
const idleRefreshMs = 30_000;

/** One foreground observer per rendered pane; no separate Bot cache or task authority. `enabled` false (a friend chat has no Bots) keeps it idle. */
export function useTeamTasks(api: TeamsApi, scope: ExecutionScope, conversationId?: string, enabled = true) {
  const [value, setValue] = useState<{ api: TeamsApi; key: string; tasks: TeamTaskView[]; error: string }>();
  const { teamId, generation } = scope;
  const key = `${teamId}:${generation}:${conversationId ?? ''}`;
  const again = useRef<() => void>();
  /** Fetch the tasks now, after a command that changes one. */
  const refresh = useCallback(() => again.current?.(), []);
  useEffect(() => {
    if (!enabled) return;
    const page = typeof document === 'undefined' ? undefined : document;
    const isVisible = () => page?.visibilityState !== 'hidden';
    let closed = false, running = false, pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let previousTasks = '', tasks = emptyTasks;
    let previousError: string | undefined;
    const refresh = async () => {
      if (closed || !isVisible()) return;
      if (running) { pending = true; return; }
      clearTimeout(timer);
      running = true;
      try {
        const result = await api.messages<{ tasks: TeamTaskView[] }>(executionCommand({ teamId, generation }, 'listTasks', conversationId ? { conversationId } : {}));
        if (closed) return;
        // Compare the whole API payload so changes to waits, usage and artifacts also reach the pane.
        const signature = JSON.stringify(result.tasks);
        if (signature === previousTasks && previousError === '') return;
        if (signature !== previousTasks) {
          previousTasks = signature;
          tasks = result.tasks.length ? result.tasks.slice().sort((a, b) => b.createdAt - a.createdAt) : emptyTasks;
        }
        previousError = '';
        setValue({ api, key, tasks, error: '' });
      } catch (error) {
        if (closed) return;
        const code = error instanceof Error ? error.message : 'SERVICE_UNAVAILABLE';
        const revoked = ['MEMBERSHIP_REQUIRED', 'STALE_MEMBERSHIP', 'INVALID_SESSION', 'SIGN_IN_REQUIRED', 'CONVERSATION_REQUIRED'].includes(code);
        if (revoked) { previousTasks = ''; tasks = emptyTasks; }
        if (code !== previousError) {
          previousError = code;
          setValue(old => {
            const retained = !revoked && old?.api === api && old.key === key ? old.tasks : emptyTasks;
            return old?.api === api && old.key === key && old.tasks === retained && old.error === code ? old : { api, key, tasks: retained, error: code };
          });
        }
      } finally {
        running = false;
        if (!closed && isVisible()) {
          if (pending) {
            pending = false;
            void refresh();
          } else {
            // Bot and conversation signals wake idle lists immediately. Keep a slower retry for missed signals.
            const delay = tasks.some(task => activeStates.has(task.state)) ? activeRefreshMs : idleRefreshMs;
            timer = setTimeout(() => void refresh(), delay);
          }
        }
      }
    };
    again.current = () => void refresh();
    void refresh();
    const stop = api.onMessagesChanged(signal => {
      if (signal?.presenceOnly) return;
      if (!signal?.conversationId || signal.bots || !conversationId || signal.conversationId === conversationId) void refresh();
    });
    const visibilityChanged = () => {
      if (isVisible()) void refresh();
      else { pending = false; clearTimeout(timer); }
    };
    page?.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      closed = true;
      again.current = undefined;
      clearTimeout(timer);
      stop();
      page?.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [api, key, enabled, teamId, generation, conversationId]);
  return { ...(enabled && value?.api === api && value.key === key ? { key, tasks: value.tasks, error: value.error } : { tasks: emptyTasks, error: '' }), refresh };
}
