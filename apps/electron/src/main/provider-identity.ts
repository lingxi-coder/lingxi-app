import type { ProviderDisplayIdentity } from '../shared/providerAccounts.js';

export class ProfileRetryLater extends Error {}

export type Profile = Omit<ProviderDisplayIdentity, 'accountId' | 'identityGeneration'>;

function safeField(value: unknown, privateValues: readonly unknown[], limit: number): string | undefined {
  if (typeof value !== 'string' || value.length > limit || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return;
  const text = value.trim();
  if (!text || /\b(?:bearer\s|sk-|gh[opusr]_|github_pat_|eyJ[\w-]+\.)|\.{3}|…|\*{3}/i.test(text)) return;
  if (privateValues.some(secret => typeof secret === 'string' && secret &&
    (text === secret || (secret.length >= 8 && text.includes(secret))))) return;
  return text;
}

/** A display allowlist shared by OAuth claims and official self-profile responses. */
export function displayProfile(name: unknown, email: unknown, privateValues: readonly unknown[]): Profile {
  const label = safeField(name, privateValues, 128);
  const address = safeField(email, privateValues, 320);
  return {
    ...(label && /\p{L}/u.test(label) && !/^(?:[\w-]{24,}|\S+\.\S+\.\S+|\S+@\S+)$/u.test(label) && { name: label }),
    ...(address && /^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/u.test(address) && { email: address }),
  };
}

/** Re-allowlist even locally cached fields before sending them to Desktop. */
export function savedKeyProfile(provider: string, key: string, value?: Profile | null): Profile {
  const github = provider === 'github-copilot';
  const profile = displayProfile(value?.name, github ? undefined : value?.email, [key]);
  const login = github ? safeField(value?.login, [key], 101) : undefined;
  if (login && /^@[a-z\d][a-z\d_-]*$/i.test(login)) profile.login = login;
  return profile;
}

// Only the Desktop host can select an endpoint. Never append a path to a
// renderer-provided URL or follow a redirect with a stored credential.
export async function readKeyProfile(provider: string, key: string, fetcher: typeof fetch): Promise<Profile> {
  const github = provider === 'github-copilot';
  if (github && !/^(?:gh[opu]_|github_pat_)/.test(key)) return {};
  if (!github && (provider !== 'openai' || !key.startsWith('sk-'))) return {};
  const response = await fetcher(github ? 'https://api.github.com/user' : 'https://api.openai.com/v1/me', {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', 'User-Agent': 'LingXi-Desktop' },
    credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000),
  });
  // Preserve the distinction between temporary unavailability and a key
  // without access to a personal profile. Never propagate the response body.
  if (response.status === 429 || (!response.ok && response.headers.has('retry-after'))) throw new ProfileRetryLater();
  if (response.status === 408 || response.status >= 500) {
    throw new Error('Provider profile temporarily unavailable');
  }
  if (!response.ok) return {};
  const data = await response.json() as Record<string, unknown>;
  if (!data || typeof data !== 'object') return {};
  if (github) {
    const login = safeField(data.login, [key], 100);
    if (data.type !== 'User' || !login || !/^[a-z\d][a-z\d_-]*$/i.test(login)) return {};
    return { ...displayProfile(data.name, undefined, [key, data.id]), login: '@' + login };
  }
  if (data.object !== 'user') return {};
  return displayProfile(data.name, data.email, [key, data.id]);
}
