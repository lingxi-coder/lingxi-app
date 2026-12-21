import { dialog, type BrowserWindow } from 'electron';
import { nativeTr } from '../../shared/nativeLocale.js';

const pending = new WeakSet<BrowserWindow>();

/** A native sheet belongs to the signed-in host window. Never create a
 * detached app-modal prompt that can outlive the room or its approval. */
export async function reviewRoomSpeech(
  parent: BrowserWindow | undefined,
  name: string,
  reply: string,
  signal: AbortSignal,
): Promise<boolean> {
  return confirmVoice(parent, nativeTr('native_room_review', name), reply, signal);
}

// Share one approval slot across private calls, transcription and room speech.
export async function confirmVoice(
  parent: BrowserWindow | undefined,
  message: string,
  detail: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (!parent || parent.isDestroyed() || parent.webContents.isDestroyed() || pending.has(parent) || signal.aborted)
    return false;
  const closed = new AbortController();
  const stop = () => closed.abort();
  const owner = parent.webContents;
  // Electron keeps its abort handler even after the user has answered.
  // Detach the upstream cancellation before the host retires this job.
  const navigate = (event: { isMainFrame: boolean; isSameDocument: boolean }) => {
    if (event.isMainFrame && !event.isSameDocument) stop();
  };
  const timer = setTimeout(stop, 30000);
  timer.unref();
  signal.addEventListener('abort', stop, { once: true });
  pending.add(parent);
  parent.once('closed', stop);
  owner.once('render-process-gone', stop);
  owner.on('did-start-navigation', navigate);
  try {
    const result = await dialog.showMessageBox(parent, {
      type: 'question',
      message,
      detail,
      buttons: [nativeTr('common_cancel'), nativeTr('permission_allow')],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      signal: closed.signal,
    });
    return (
      result.response === 1 &&
      !closed.signal.aborted &&
      !signal.aborted &&
      !parent.isDestroyed() &&
      !owner.isDestroyed()
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    pending.delete(parent);
    parent.off('closed', stop);
    owner.off('render-process-gone', stop);
    owner.off('did-start-navigation', navigate);
  }
}
