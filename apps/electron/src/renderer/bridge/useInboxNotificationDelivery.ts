import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopInboxApi, InboxNotification } from '../../shared/inbox';

const retryable = new Set(['INBOX_OFFLINE', 'INVALID_SESSION', 'INBOX_REQUEST_FAILED', 'NAVIGATION_BLOCKED', 'WORKSPACE_NOT_READY']);

export function useInboxNotificationDelivery(
  api: DesktopInboxApi | undefined,
  uid: string | null,
  ready: boolean,
  onOpen: (notice: InboxNotification) => Promise<void>,
  onError: (error: unknown) => void,
  presentationReady: boolean,
) {
  const [presentation, setPresentation] = useState<InboxNotification>();
  const canPresent = ready && presentationReady;
  const notice = canPresent && presentation?.recipient === uid ? presentation : undefined;
  const callbacks = useRef({ onOpen, onError });
  callbacks.current = { onOpen, onError };

  useEffect(() => {
    if (!api) return;
    let active = true, reading = false, requested = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (delay = 0) => {
      if (!active || !ready || timer !== undefined) return;
      if (reading) { requested = true; return; }
      timer = setTimeout(() => {
        timer = undefined;
        void read();
      }, delay);
    };
    const read = async () => {
      reading = true;
      requested = false;
      let retry = false;
      try {
        for (const notice of await api.pendingNotificationActivations(uid)) {
          if (!active || !notice.activationId || notice.recipient !== uid) break;
          try {
            await callbacks.current.onOpen(notice);
          } catch (error) {
            if (!active) return;
            if (error instanceof Error && retryable.has(error.message)) {
              retry = true;
              break;
            }
            callbacks.current.onError(error);
          }
          if (!active) return;
          await api.acknowledgeNotificationActivation(uid, notice.activationId);
        }
      } catch (error) {
        retry = error instanceof Error && retryable.has(error.message);
      } finally {
        reading = false;
        if (retry || requested) schedule(retry ? 2_000 : 0);
      }
    };
    const stop = api.onNotification(notice => {
      if (notice.activate && notice.recipient === uid) schedule();
    });
    const focus = () => schedule();
    window.addEventListener('focus', focus);
    schedule();
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener('focus', focus);
      stop();
    };
  }, [api, uid, ready]);

  useEffect(() => {
    if (!api || !canPresent) return;
    let active = true, reading = false, requested = false, focusRevision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hasForeground = () => document.visibilityState === 'visible' && document.hasFocus();
    const schedule = (delay = 0) => {
      if (!active || notice || !hasForeground() || timer !== undefined) return;
      if (reading) { requested = true; return; }
      timer = setTimeout(() => {
        timer = undefined;
        void read();
      }, delay);
    };
    const read = async () => {
      if (!hasForeground()) return;
      reading = true;
      requested = false;
      const revision = focusRevision;
      let retry = false, received = false;
      try {
        const candidate = await api.pendingNotificationPresentation(uid);
        if (active && revision === focusRevision && hasForeground() && candidate?.presentationId && candidate.recipient === uid) {
          received = true;
          setPresentation(candidate);
        }
      } catch (error) {
        retry = error instanceof Error && retryable.has(error.message);
      } finally {
        reading = false;
        if (!received && (requested || retry)) schedule(retry ? 2_000 : 0);
      }
    };
    const blur = () => {
      focusRevision++;
      setPresentation(undefined);
    };
    const focus = () => schedule();
    const visibility = () => {
      if (hasForeground()) schedule();
      else blur();
    };
    const stop = api.watchNotificationPresentations(uid, reset => {
      if (reset) blur();
      else schedule();
    });
    window.addEventListener('focus', focus);
    window.addEventListener('blur', blur);
    document.addEventListener('visibilitychange', visibility);
    schedule();
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener('focus', focus);
      window.removeEventListener('blur', blur);
      document.removeEventListener('visibilitychange', visibility);
      stop();
    };
  }, [api, uid, canPresent, notice]);

  useEffect(() => {
    setPresentation(current => canPresent && current?.recipient === uid ? current : undefined);
  }, [canPresent, uid]);

  const dismiss = useCallback((notice: InboxNotification) => {
    setPresentation(current => current === notice ? undefined : current);
  }, []);
  const presented = useCallback(async (notice: InboxNotification) => {
    if (!api || !notice.presentationId || notice.recipient !== uid) return;
    try {
      if (await api.acknowledgeNotificationPresentation(uid, notice.presentationId)) return;
    } catch { /* A new request can recover the unacknowledged card. */ }
    dismiss(notice);
  }, [api, uid, dismiss]);
  return { notice, dismiss, presented };
}
