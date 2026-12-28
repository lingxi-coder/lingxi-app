import type { NativeAudioResponse, NativeAudioSnapshot } from '../../shared/nativeAudio';
import { subscribeMicrophoneGrantChanges, type GrantChangeTarget } from './microphoneLifecycle';

export function watchVoiceQuotaDeadlines(deadlines: readonly number[], recheck: () => void,
  targets: { window: GrantChangeTarget; document: GrantChangeTarget & { visibilityState?: string } },
  checkedAt = Date.now()) {
  const pending = deadlines.filter(until => until > checkedAt);
  if (!pending.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const advance = () => {
    if (stopped) return;
    clearTimeout(timer);
    const time = Date.now();
    if (pending.length && pending[0] <= time) {
      // Focus, visibility and the timer can fire together after suspension.
      while (pending.length && pending[0] <= time) pending.shift();
      recheck();
    }
    if (pending.length) timer = setTimeout(advance, Math.min(pending[0] - time, 2_147_483_647));
    else unsubscribe();
  };
  const unsubscribe = subscribeMicrophoneGrantChanges(advance, targets);
  advance();
  return () => {
    stopped = true;
    clearTimeout(timer);
    unsubscribe();
  };
}

// A host preview may emit several snapshots before the IPC promise settles.
// A newer request or account owns readiness. An intervening host event owns
// the snapshot itself, even if the original request is still current.
export class VoicePreviewRequests {
  private request = 0;
  private latest?: NativeAudioSnapshot;
  private update = 0;

  get version() { return this.update; }

  invalidate() {
    this.request++;
    this.update++;
    this.latest = undefined;
  }

  published(snapshot: NativeAudioSnapshot) {
    this.latest = snapshot;
    this.update++;
  }

  async refresh(sessionId: string | null, load: () => Promise<NativeAudioResponse>,
    publish: (snapshot: NativeAudioSnapshot) => void, checked: (started: number) => void) {
    const id = ++this.request;
    const version = this.update;
    const started = Date.now();
    const response = await load();
    const context = response.snapshot.sessionContext;
    if (id !== this.request || response.type !== 'snapshot' || (context && context.sessionId !== sessionId)) return response;
    if (version === this.update) {
      this.published(response.snapshot);
      publish(response.snapshot);
    } else {
      const recent = this.latest?.sessionContext;
      if (context?.sessionId !== recent?.sessionId || context?.profileId !== recent?.profileId ||
        context?.accountScope !== recent?.accountScope) return response;
    }
    checked(started);
    return response;
  }
}
