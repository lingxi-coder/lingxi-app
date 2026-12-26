import { GoogleAuth } from 'google-auth-library';

/** The workload authorizes the hop to Cloud Run; the separate Firebase or Task bearer reaches Core. */
export function createPrivateDatasetFetch(origin, auth = new GoogleAuth(), transport = fetch) {
  const service = new URL(origin);
  if (service.protocol !== 'https:' || service.pathname !== '/' || service.username || service.password ||
      service.search || service.hash || service.port || !service.hostname.endsWith('.run.app')) {
    throw new Error('Expected a private Cloud Run service origin');
  }
  let client, refreshing;
  async function serviceIdentity() {
    client ??= await auth.getIdTokenClient(service.origin);
    const bearer = (await client.getRequestHeaders()).get('authorization');
    if (!bearer?.startsWith('Bearer ')) throw new Error('Missing Cloud Run service identity');
    return bearer;
  }
  return async function fetchDataset(resource, options) {
    const url = new URL(resource);
    if (url.origin !== service.origin || url.username || url.password) throw new Error('Unexpected Dataset destination');
    const signal = options?.signal;
    signal?.throwIfAborted();
    const headers = new Headers(options?.headers);
    // The SDK owns token expiry. Share only concurrent lookups, never a caller's headers or cancellation.
    refreshing ??= serviceIdentity().finally(() => { refreshing = undefined; });
    if (!signal) headers.set('X-Serverless-Authorization', await refreshing);
    else {
      let abort;
      const cancelled = new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      });
      try {
        headers.set('X-Serverless-Authorization', await Promise.race([refreshing, cancelled]));
        signal.throwIfAborted();
      } finally {
        signal.removeEventListener('abort', abort);
      }
    }
    return transport(url, { ...options, headers, redirect: 'error' });
  };
}
