import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Generate the Hosting configuration alongside firebase.json. Only the
// participant service belongs in a browser policy, never the host registry.
export function voiceHosting(base, address, mediaOrigin) {
  const url = new URL(address);
  if (
    url.protocol !== 'wss:' ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.href !== address ||
    !/^[a-z0-9.-]+$/.test(url.hostname)
  ) {
    throw Error('Expected a canonical participant WSS URL');
  }
  const media = new URL(mediaOrigin);
  if (media.protocol !== 'wss:' || media.origin !== mediaOrigin || !/^[a-z0-9.-]+$/.test(media.hostname))
    throw Error('Expected a canonical LiveKit WSS origin');
  const config = structuredClone(base);
  const site = [config.hosting].flat().find((s) => s.public === 'apps/web/dist');
  const policies = site?.headers
    ?.filter((rule) => rule.source.startsWith('/{chat,') && rule.source.includes(',teams,'))
    .flatMap((rule) => rule.headers)
    .filter((h) => h.key === 'Content-Security-Policy');
  if (policies?.length !== 1 || !policies[0].value.includes("connect-src 'self'")) {
    throw Error('Missing unique Web conversation policy');
  }
  const header = policies[0];
  header.value = header.value.replace(
    "connect-src 'self'",
    "connect-src 'self' " + url.origin + ' ' + media.origin + ' ' + media.origin.replace(/^wss:/, 'https:'),
  );
  return { config, policy: header.value };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const base = JSON.parse(readFileSync(new URL('../../firebase.json', import.meta.url), 'utf8'));
  const { config } = voiceHosting(base, process.env.LINGXI_TEAM_VOICE_URL, process.env.LIVEKIT_URL);
  console.log(JSON.stringify(config, null, 2));
}
