import { randomUUID } from 'node:crypto';
import { get } from 'node:http';

// The MCP handshake only proves that stdio works. Check the actual chat
// endpoint, including instance identity, before advertising or opening it.
function probe(url: string, instance: string): Promise<boolean> {
  return new Promise((resolve) => {
    const request = get(url, { method: 'HEAD', agent: false }, (response) => {
      const valid =
        response.statusCode === 200 &&
        response.headers['x-fakechat-instance'] === instance &&
        response.headers['content-type']?.split(';')[0] === 'text/html';
      response.destroy();
      resolve(valid);
    });
    const deadline = setTimeout(() => request.destroy(new Error('Fakechat did not respond')), 800);
    request.once('error', () => resolve(false));
    request.once('close', () => clearTimeout(deadline));
  });
}

export class FakechatListener {
  readonly instance = randomUUID();
  readonly url: string;
  private closed = false;
  private ready = false;
  private failures = 0;
  private checking?: Promise<boolean>;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(
    port: number,
    private report: (state: 'running' | 'retrying' | 'failed') => void,
  ) {
    this.url = 'http://127.0.0.1:' + port + '/';
    this.timer = setTimeout(() => this.report('failed'), 10000);
  }
  handshake() {
    if (this.ready || this.closed) return;
    this.ready = true;
    void this.check();
  }
  check(): Promise<boolean> {
    if (this.closed || !this.ready) return Promise.resolve(false);
    if (this.checking) return this.checking;
    clearTimeout(this.timer);
    this.checking = probe(this.url, this.instance).then((ok) => {
      this.checking = undefined;
      if (this.closed) return false;
      this.failures = ok ? 0 : this.failures + 1;
      if (this.failures >= 3) {
        this.report('failed');
        return false;
      }
      this.report(ok ? 'running' : 'retrying');
      this.timer = setTimeout(() => void this.check(), ok ? 1500 : 350);
      return ok;
    });
    return this.checking;
  }
  dispose() {
    this.closed = true;
    clearTimeout(this.timer);
  }
}
