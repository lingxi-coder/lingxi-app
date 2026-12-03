import firebaseConfig from '../../shared/firebaseConfig.json';
import { productWebOrigin } from '../../../../../packages/deep-links/index.js';

type AccountConfig = Pick<typeof firebaseConfig, 'projectId' | 'authDomain' | 'apiKey' | 'appId'>;

/** Resolve the account and authenticated service origins together before accepting launch links. */
export function desktopTeamEnvironment(firebase?: string, api?: string) {
  if (!firebase && !api) return { accountConfig: firebaseConfig as AccountConfig, apiOrigin: productWebOrigin, staged: false };
  if (!firebase || !api) throw new Error('Staging requires both Firebase configuration and Teams origin');
  const config = JSON.parse(firebase) as AccountConfig | null;
  const url = new URL(api);
  const production = [productWebOrigin, `https://${firebaseConfig.projectId}.web.app`, `https://${firebaseConfig.authDomain}`];
  if (!config || typeof config.projectId !== 'string' || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u.test(config.projectId)
    || config.projectId === firebaseConfig.projectId || config.authDomain !== config.projectId + '.firebaseapp.com'
    || typeof config.apiKey !== 'string' || !/^1:\d+:web:[a-f0-9]+$/u.test(config.appId)
    || url.protocol !== 'https:' || url.href !== url.origin + '/' || production.includes(url.origin)) {
    throw new Error('Invalid staging account configuration');
  }
  const { projectId, authDomain, apiKey, appId } = config;
  return { accountConfig: { projectId, authDomain, apiKey, appId }, apiOrigin: url.origin, staged: true };
}
