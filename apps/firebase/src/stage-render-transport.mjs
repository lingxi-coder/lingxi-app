import { request } from 'node:https';
import { GoogleAuth } from 'google-auth-library';

export function stageRenderer(origin, certificate, auth = new GoogleAuth()) {
  const endpoint = new URL(origin);
  if (endpoint.protocol !== 'https:' || endpoint.href !== endpoint.origin + '/' || !certificate)
    throw Error('Invalid renderer origin or TLS certificate');
  const ca = Buffer.from(certificate, 'base64');
  let client;
  return {
    origin,
    async authorization() {
      client ??= await auth.getIdTokenClient(endpoint.origin);
      const value = (await client.getRequestHeaders()).get('authorization');
      if (!value?.startsWith('Bearer ')) throw Error('No renderer workload token');
      return value;
    },
    fetchRequest(url, options) {
      if (url.origin !== endpoint.origin) throw Error('Unexpected renderer destination');
      return new Promise((resolve, reject) => {
        const req = request(url, { ca, method: 'POST', headers: options.headers, signal: options.signal }, response => {
          const chunks = [];
          let size = 0;
          response.on('error', reject);
          response.on('data', chunk => {
            size += chunk.length;
            if (size > 6 * 1024 * 1024) response.destroy(Error('Renderer reply too large'));
            else chunks.push(chunk);
          });
          response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode })));
        });
        req.on('error', reject);
        req.end(options.body);
      });
    },
  };
}
