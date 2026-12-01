// One playback owner per app surface. A newer user action takes focus even while the old media is buffering.
class MediaPlaybackFocus {
  private current?: { owner: object; pause: () => void };
  private channel?: BroadcastChannel;

  claim(owner: object, pause: () => void): void {
    if (this.current?.owner === owner) return;
    const previous = this.current;
    this.current = { owner, pause };
    previous?.pause();
    if (typeof window !== 'undefined' && typeof window.BroadcastChannel === 'function') {
      if (!this.channel) {
        this.channel = new window.BroadcastChannel('lingxi-media-playback');
        this.channel.onmessage = () => this.pause();
      }
      this.channel.postMessage('play');
    }
  }

  owns(owner: object): boolean { return this.current?.owner === owner; }
  release(owner: object): void { if (this.owns(owner)) this.current = undefined; }
  pause(): void {
    const previous = this.current;
    this.current = undefined;
    previous?.pause();
  }
}

export const mediaPlayback = new MediaPlaybackFocus();
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => { if (document.hidden) mediaPlayback.pause(); });
}
