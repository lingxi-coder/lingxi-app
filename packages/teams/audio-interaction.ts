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

class BrowserAudioInteraction extends AudioInteraction {
  private readonly native = {};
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
    this.preview?.stop();
    return this.acquire(this.native);
  }
}

export const browserAudio = new BrowserAudioInteraction();
