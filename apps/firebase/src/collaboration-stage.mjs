import { LingxiDataError } from './data-error.mjs';
import { inboxStageProject } from './inbox-stage-config.mjs';

export function stageConfiguration(env) {
  const { LINGXI_DATA_PROJECT: projectId, K_SERVICE: service, LINGXI_RELEASE_QA_WEB_ORIGIN: web } = env;
  const shared = projectId === inboxStageProject;
  if (!service || env.FIREBASE_AUTH_EMULATOR_HOST || env.FIRESTORE_EMULATOR_HOST ||
      (!shared && projectId !== 'lingxi-dataset-v2-stg-261119'))
    throw new Error('Expected a staging workload');
  const origins = [`https://${projectId}.web.app`, `https://${projectId}.firebaseapp.com`];
  if (shared) {
    if (!/^lx-release-qa-[a-f0-9]{7,12}-gateway$/u.test(service) ||
        web !== 'https://' + service.slice(0, -'-gateway'.length) + '.web.app')
      throw new Error('Stage site and gateway do not match');
    origins.push(web);
  }
  const services = [env.DATASET_ORIGIN_A, env.DATASET_ORIGIN_B].filter(Boolean);
  if (services.length !== (shared ? 1 : 2) || new Set(services).size !== services.length)
    throw new Error('Invalid Stage Data origins');
  return { projectId, services, origins, shared };
}

// Hosting rewrites for the collaboration endpoints are identical on both Stage sites.
// Preserve static content, headers, unrelated services and the final SPA rewrite.
export function stageHostingConfig(config, site, gateway) {
  if (!/^lx-release-qa-[a-f0-9]{7,12}-gateway$/u.test(gateway) ||
      ![inboxStageProject, gateway.slice(0, -'-gateway'.length)].includes(site))
    throw new Error('Invalid collaboration Stage target');
  const paths = ['/v1/teams', '/v1/friends', '/v1/services', '/v1/inbox', '/v2/dataset-runs', '/v1/dataset-browser'];
  const rewrites = config.rewrites.filter(rule =>
    !paths.some(base => [base, base + '/**', base + '{,/**}'].includes(rule.glob)));
  const routes = paths.map(base => ({
    glob: base === '/v2/dataset-runs' ? base : base + '{,/**}',
    run: { serviceId: gateway, region: 'us-central1' }
  }));
  return { ...config, rewrites: [...routes, ...rewrites] };
}

// Refuse every request whose session cannot be verified. A transient failure
// of the verification service gives the client no evidence of revocation.
export function createStageSessionVerifier(auth, lookup, request = fetch) {
  const unavailable = () => new LingxiDataError(503, 'SERVICE_UNAVAILABLE');
  const invalid = () => new LingxiDataError(401, 'INVALID_SESSION');
  return async token => {
    let claims;
    try { claims = await auth.verifyIdToken(token); }
    catch (error) {
      if (['auth/argument-error', 'auth/invalid-id-token', 'auth/id-token-expired', 'auth/id-token-revoked',
        'auth/user-disabled', 'auth/user-not-found'].includes(error?.code)) throw invalid();
      throw unavailable();
    }
    let response, body;
    try {
      response = await request(lookup, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: token }), redirect: 'error', signal: AbortSignal.timeout(5000) });
      body = await response.json();
    } catch { throw unavailable(); }
    if (!response.ok) {
      if (response.status === 400 && ['INVALID_ID_TOKEN', 'TOKEN_EXPIRED', 'USER_DISABLED', 'USER_NOT_FOUND'].includes(body?.error?.message)) {
        throw invalid();
      }
      throw unavailable();
    }
    const user = body?.users?.[0];
    const validSince = Number(user?.validSince);
    if (user?.localId !== claims.uid || user.disabled || !Number.isSafeInteger(validSince) || validSince <= 0 ||
        !Number.isSafeInteger(claims.auth_time) || claims.auth_time < validSince) throw invalid();
    return claims;
  };
}
