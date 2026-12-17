export const CH_ACCOUNT_SKILLS = 'lingxi:account-skills';
export const CH_ACCOUNT_SKILLS_CHANGED = 'lingxi:account-skills:changed';

export interface AccountSkill {
  name: string;
  description: string;
  body: string;
  enabled: boolean;
}
export interface AccountSkillsState {
  /** Opaque, changes on account transitions. Never a Firebase credential. */
  owner: string | null;
  enabled: boolean;
  busy: boolean;
  lastChecked: number | null;
  revision: string | null;
  skills: AccountSkill[];
  error?: 'access' | 'invalid' | 'offline' | 'conflict' | 'storage' | 'runtime';
}
export type AccountSkillsRequest =
  | { type: 'status' }
  | { type: 'configure'; owner: string; enabled: boolean }
  | { type: 'refresh'; owner: string }
  | { type: 'save'; owner: string; revision: string | null; skill: AccountSkill }
  | { type: 'remove'; owner: string; revision: string | null; name: string };

export interface AccountSkillsApi {
  request(command: AccountSkillsRequest): Promise<AccountSkillsState>;
  onChanged(callback: () => void): () => void;
}

const bytes = (value: string) => new TextEncoder().encode(value).byteLength;
export function validAccountSkill(value: unknown): value is AccountSkill {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Partial<AccountSkill>;
  return Object.keys(item).length === 4 && typeof item.name === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(item.name)
    && typeof item.description === 'string' && item.description.trim().length > 0
    && !/[\p{Cc}\p{Cs}]/u.test(item.description) && bytes(item.description) <= 1024
    && typeof item.body === 'string' && item.body.trim().length > 0 && !/[\0\p{Cs}]/u.test(item.body)
    && bytes(item.body) <= 128 * 1024 && typeof item.enabled === 'boolean';
}
