/** Reserve before asynchronous setup. Only the exact operation can retire its claim.
 * A Flow session can keep child operations alive while its UI is closing. */
export class AudioInteraction {
  private owner?: object;
  private claims = 0;
  private readonly directions = new Set<'input' | 'output'>();

  acquire(owner: object = {}, direction?: 'input' | 'output'): (() => void) | undefined {
    if (this.owner && this.owner !== owner) return;
    if (direction && this.directions.has(direction)) return;
    if (direction) this.directions.add(direction);
    this.owner = owner;
    this.claims++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (direction) this.directions.delete(direction);
      if (--this.claims === 0) this.owner = undefined;
    };
  }

  get busy() { return this.owner !== undefined; }
}

class BrowserAudioInteraction {
  private readonly browser = new AudioInteraction();
  private nativeReservations = 0;

  get busy() { return this.nativeReservations > 0 || this.browser.busy; }

  acquire() {
    if (this.nativeReservations) return;
    return this.browser.acquire();
  }

  private preview?: { stop: () => void };

  playPreview(stop: () => void) {
    this.preview?.stop();
    const release = this.acquire();
    if (!release) return;
    const preview = { stop };
    this.preview = preview;
    return () => {
      if (this.preview === preview) this.preview = undefined;
      release();
    };
  }

  reserveNative() {
    // Native state is observed after admission and may overlap a browser drain.
    this.nativeReservations++;
    this.preview?.stop();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.nativeReservations--;
    };
  }
}

export const browserAudio = new BrowserAudioInteraction();
