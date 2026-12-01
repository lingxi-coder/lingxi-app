import type { Session } from 'electron';
import { mediaTicketPath } from '../../../../../packages/teams/attachments.js';

export const TEAM_MEDIA_SCHEME = 'lingxi-team-media';

/** Keep media requests on the configured Team origin and leave renderer networking disabled. */
export function installTeamMediaProtocol(session: Session, origin: string): void {
  session.protocol.handle(TEAM_MEDIA_SCHEME, async request => {
    const route = /^lingxi-team-media:\/\/attachment\/([A-Za-z0-9_-]{32})$/u.exec(request.url);
    if (!route || !['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 404 });
    const range = request.headers.get('Range');
    try {
      const source = await fetch(`${origin}/v1/teams${mediaTicketPath(route[1])}`, {
        method: request.method, headers: range ? { Range: range } : {}, redirect: 'error', signal: request.signal,
      });
      const headers = new Headers();
      for (const name of ['Accept-Ranges', 'Content-Range', 'Content-Length', 'Content-Type', 'Cache-Control']) {
        const value = source.headers.get(name);
        if (value) headers.set(name, value);
      }
      if (source.ok && !['audio/wav', 'video/mp4'].includes(headers.get('Content-Type') ?? '')) {
        await source.body?.cancel();
        return new Response(null, { status: 502 });
      }
      return new Response(source.body, { status: source.status, headers });
    } catch {
      return new Response(null, { status: 503 });
    }
  });
}
