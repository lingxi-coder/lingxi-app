// Each host has one ordered stream. A list/get is complete only when the
// corresponding event arrives, not when IPC accepts the command.
export class SideChatSync {
  private readonly hosts = new Map<string, Map<string, ReturnType<typeof setTimeout> | null>>();

  constructor(private readonly send: (host: string, command: object) => Promise<unknown>,
    private readonly onFailure: (host: string) => void) {}

  private state(host: string) {
    let state = this.hosts.get(host);
    if (!state) this.hosts.set(host, state = new Map());
    return state;
  }

  // Child IDs cannot be empty. The empty key denotes the host listing.
  private request(host: string, id: string) {
    const state = this.state(host);
    if (state.has(id)) return;
    const fail = () => {
      if (state.get(id) === timer) this.failed(host, id);
    };
    const timer = setTimeout(fail, 15_000);
    state.set(id, timer);
    void this.send(host, id ? { type: 'side_chat_get', side_id: id } : { type: 'side_chat_list' }).catch(fail);
  }

  list(host: string) { this.request(host, ''); }

  listed(host: string, ids: string[]) {
    this.received(host, '');
    for (const id of ids) this.request(host, id);
  }

  received(host: string, id: string) {
    this.forget(host, id);
    this.state(host).set(id, null);
  }

  waiting(host: string, id: string) { return this.hosts.get(host)?.get(id) != null; }

  forget(host: string, id: string) {
    const state = this.hosts.get(host);
    const timer = state?.get(id);
    if (timer != null) clearTimeout(timer);
    state?.delete(id);
  }

  failed(host: string, id: string) {
    this.forget(host, id);
    this.forget(host, '');
    this.onFailure(host);
  }

  invalidate(host: string) {
    this.hosts.get(host)?.forEach((timer, id, state) => { if (timer === null) state.delete(id); });
  }

  reset(host: string) {
    this.hosts.get(host)?.forEach((_, id) => this.forget(host, id));
    this.hosts.delete(host);
  }

  clear() { for (const host of this.hosts.keys()) this.reset(host); }
}
