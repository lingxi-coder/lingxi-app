import { createServer, request as httpRequest, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomBytes } from 'node:crypto';
import * as zlib from 'node:zlib';
import { LOCAL_APP_CREDENTIALS_HEADER } from './serviceCookies.js';

interface ServiceLease {
  appId: string; runId: string; name: string; port: number; origin?: string;
  token: string; controller: AbortController; sockets: Set<Duplex>;
}
const SERVICE_BODY_IDLE_MS = 60_000;

/** Abort a non-SSE body that stops producing bytes. Progress resets the wait. */
function idleLimitedBody(body: ReadableStream<Uint8Array>, idleMs: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const stalled = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
  const arm = () => {
    clear();
    timer = setTimeout(() => {
      stalled.abort(new Error('Service response stalled'));
      void reader.cancel(stalled.signal.reason).catch(() => undefined);
    }, idleMs);
    timer.unref?.();
  };
  return new ReadableStream({
    async pull(controller) {
      arm();
      try {
        const next = await reader.read();
        if (stalled.signal.aborted) { clear(); controller.error(stalled.signal.reason); return; }
        if (next.done) { clear(); controller.close(); return; }
        clear();
        controller.enqueue(next.value);
      } catch (error) {
        clear();
        controller.error(stalled.signal.aborted ? stalled.signal.reason : error);
      }
    },
    cancel(reason) {
      clear();
      return reader.cancel(reason);
    },
  });
}

function localPath(path: string): string {
  if (!path.startsWith('/') || path.startsWith('//') || /[\\\r\n\0]/.test(path)) throw new Error('Invalid service path');
  return path;
}
/** Routes only host-registered services. Revocation aborts streams and sockets. */
export class LocalAppServiceBroker {
  private readonly leases = new Map<string, ServiceLease>();
  private readonly tokens = new Map<string, ServiceLease>();
  private server?: Server;
  private listening?: Promise<number>;
  private readonly activeRuns = new Map<string, string>();
  private disposed = false;
  /** Only the runtime commit can admit a run. Requests never register themselves. */
  activate(appId: string, runId: string): void {
    if (this.disposed) throw new Error('Service broker has been disposed');
    const previous = this.activeRuns.get(appId);
    if (previous && previous !== runId) this.revoke(appId, previous);
    this.activeRuns.set(appId, runId);
  }
  private lease(appId: string, runId: string, name: string, port: number, origin?: string): ServiceLease {
    if (this.activeRuns.get(appId) !== runId) throw new Error('Application run has ended');
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !runId || !name) throw new Error('Invalid service registration');
    const key = `${appId}:${runId}:${name}`;
    let lease = this.leases.get(key);
    if (lease && lease.port !== port) throw new Error('Service registration changed within a run');
    if (!lease) {
      lease = { appId, runId, name, port, origin, token: randomBytes(32).toString('hex'), controller: new AbortController(), sockets: new Set() };
      this.leases.set(key, lease); this.tokens.set(lease.token, lease);
    }
    if (origin) lease.origin = origin;
    return lease;
  }
  async fetch(appId: string, runId: string, name: string, port: number, path: string, request: Request, cookieHeader = '', streamUnknownLength = false): Promise<Response> {
    const lease = this.lease(appId, runId, name, port);
    const headers = new Headers(request.headers); for (const header of ['host', 'origin', 'connection', 'upgrade', LOCAL_APP_CREDENTIALS_HEADER]) headers.delete(header);
    headers.delete('cookie');
    if (cookieHeader) headers.set('cookie', cookieHeader);
    // Byte ranges refer to the transferred representation. Avoid transparent
    // decompression changing their offsets and Content-Range metadata.
    if (headers.has('range')) headers.set('accept-encoding', 'identity');
    // Bound a localhost peer that never accepts or never sends headers.
    // Disarm once those headers arrive so a streamed body (including SSE)
    // is not cut by this budget.
    const deadline = AbortSignal.timeout(10_000);
    const budget = new AbortController();
    const expireBudget = (): void => budget.abort(deadline.reason);
    if (deadline.aborted) expireBudget();
    else deadline.addEventListener('abort', expireBudget, { once: true });
    const signal = AbortSignal.any([request.signal, lease.controller.signal, budget.signal]);
    let body: BodyInit | null | undefined = request.body;
    // Custom protocol requests do not always retain Content-Length. Materialize
    // only those request bodies, so simple HTTP backends do not receive chunked
    // framing they cannot decode. Responses (including SSE) remain streamed.
    if (body && !headers.has('content-length') && !streamUnknownLength) {
      const reader = request.body!.getReader(), chunks: Uint8Array[] = []; let size = 0;
      const cancel = () => { void reader.cancel(); }; signal.addEventListener('abort', cancel, { once: true });
      try {
        for (;;) { signal.throwIfAborted(); const next = await reader.read(); if (next.done) break; size += next.value.byteLength; if (size > 64 * 1024 * 1024) throw new Error('Service request body exceeds limit'); chunks.push(next.value); }
        signal.throwIfAborted(); body = Buffer.concat(chunks) as unknown as BodyInit; headers.set('content-length', String(size));
      } finally { signal.removeEventListener('abort', cancel); await reader.cancel(); }
    }
    const response = await fetch(`http://127.0.0.1:${lease.port}${localPath(path)}`, {
      method: request.method, headers, signal, redirect: 'manual',
      ...(request.method !== 'GET' && request.method !== 'HEAD' ? { body, duplex: 'half' } : {}),
    } as RequestInit).finally(() => deadline.removeEventListener('abort', expireBudget));
    signal.throwIfAborted();
    const eventStream = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream') === true;
    const guarded = (body: ReadableStream<Uint8Array> | null) => body && !eventStream ? idleLimitedBody(body, SERVICE_BODY_IDLE_MS) : body;
    // Node fetch transparently decodes supported Content-Encoding values while
    // retaining the upstream representation's headers. Do not advertise those
    // encodings or lengths for the decoded stream delivered to the app.
    const coding = response.headers.get('content-encoding');
    const supported = new Set(['gzip', 'x-gzip', 'deflate', 'br']);
    if (typeof (zlib as { createZstdDecompress?: unknown }).createZstdDecompress === 'function') supported.add('zstd');
    const codings = coding?.toLowerCase().split(',').map(value => value.trim()) ?? [];
    if ((response.body || request.method === 'HEAD') && codings.length && codings.every(value => supported.has(value))) {
      if (response.body && response.status === 206) {
        // A backend may ignore identity and return a compressed partial body.
        // Fetch decodes it, so its byte offsets cannot be forwarded correctly.
        await response.body.cancel().catch(() => undefined);
        return new Response('Compressed partial responses are unavailable', { status: 502 });
      }
      const decodedHeaders = new Headers(response.headers);
      for (const name of ['content-encoding', 'content-length', 'content-md5', 'digest', 'content-digest', 'repr-digest', 'etag']) decodedHeaders.delete(name);
      return new Response(guarded(response.body), { status: response.status, statusText: response.statusText, headers: decodedHeaders });
    }
    if (!eventStream && response.body) {
      return new Response(guarded(response.body), { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    return response;
  }
  private listen(): Promise<number> {
    if (this.listening) return this.listening;
    const server = this.server = createServer((_request, response) => response.writeHead(404).end());
    server.on('upgrade', (request, socket, head) => {
      const match = /^\/([a-f0-9]{64})(\/.*)?$/.exec(request.url ?? '');
      const lease = match ? this.tokens.get(match[1]!) : undefined;
      if (!lease || lease.controller.signal.aborted || request.headers.origin !== lease.origin || !lease.origin) { socket.destroy(); return; }
      let path: string; try { path = localPath(match![2] ?? '/'); } catch { socket.destroy(); return; }
      lease.sockets.add(socket);
      const upstream = httpRequest({ host: '127.0.0.1', port: lease.port, path, method: 'GET', headers: { ...request.headers, host: `127.0.0.1:${lease.port}`, origin: lease.origin } });
      const cleanup = () => { lease.sockets.delete(socket); upstream.destroy(); };
      socket.once('close', cleanup); socket.on('error', () => socket.destroy());
      upstream.once('upgrade', (response, peer, remainder) => {
        if (lease.controller.signal.aborted) { peer.destroy(); socket.destroy(); return; }
        lease.sockets.add(peer);
        peer.once('close', () => { lease.sockets.delete(peer); socket.destroy(); }); peer.on('error', () => peer.destroy());
        socket.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n` + response.rawHeaders.reduce((s, value, index, all) => index % 2 ? s : s + `${value}: ${all[index + 1]}\r\n`, '') + '\r\n');
        if (head.length) peer.write(head); if (remainder.length) socket.write(remainder);
        socket.pipe(peer); peer.pipe(socket);
      });
      upstream.once('response', response => { response.resume(); socket.destroy(); });
      upstream.once('error', () => socket.destroy()); upstream.end();
    });
    this.listening = new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { const address = server.address(); if (!address || typeof address === 'string') reject(new Error('Service gateway failed to bind')); else resolve(address.port); }); });
    return this.listening;
  }
  async socketUrl(appId: string, runId: string, name: string, port: number, path: string, origin: string): Promise<string> {
    const lease = this.lease(appId, runId, name, port, origin), gatewayPort = await this.listen();
    lease.controller.signal.throwIfAborted();
    return `ws://127.0.0.1:${gatewayPort}/${lease.token}${localPath(path)}`;
  }
  revoke(appId: string, runId: string): void {
    if (this.activeRuns.get(appId) !== runId) return;
    this.activeRuns.delete(appId);
    for (const [key, lease] of this.leases) if (lease.appId === appId && lease.runId === runId) {
      lease.controller.abort(); for (const socket of lease.sockets) socket.destroy();
      this.leases.delete(key); this.tokens.delete(lease.token);
    }
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const [appId, runId] of this.activeRuns) this.revoke(appId, runId);
    this.server?.closeAllConnections(); await new Promise<void>(resolve => this.server ? this.server.close(() => resolve()) : resolve());
  }
}
