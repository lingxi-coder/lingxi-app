/** Decision host contract. Provider-native formats stay behind the Rust service. */
export const CH_DECISION = 'lingxi:decision';
export const CH_DECISION_CHANGED = 'lingxi:decision:changed';
export type DecisionProtocol = 'openai_decisions' | 'typesafe_systemone';
export interface DecisionConfiguration {
  name?: string;
  source: 'openai' | 'jev' | 'custom';
  protocol: DecisionProtocol;
  endpoint: string;
  model: string;
  accountId?: string;
}
export const decisionPresets: Record<DecisionConfiguration['source'], DecisionConfiguration> = {
  openai: { source: 'openai', protocol: 'openai_decisions', endpoint: 'https://api.openai.com/v1/decisions', model: 'gpt-6-luna' },
  jev: { source: 'jev', protocol: 'typesafe_systemone', endpoint: 'https://api.typesafe.ai/v1/systemone', model: 'jev-1.16.0' },
  custom: { source: 'custom', protocol: 'typesafe_systemone', endpoint: 'http://127.0.0.1:8000/v1/systemone', model: '' },
};
export interface DecisionProvider {
  id: string;
  configuration: DecisionConfiguration;
  credentialConfigured: boolean;
  /** A saved key cannot currently be accessed. Distinct from a keyless local service. */
  credentialUnavailable?: boolean;
}
/** A reference into the Desktop account directory. Never persist a second endpoint or key. */
export interface DecisionModelBinding {
  profileId: string;
  accountId: string;
  model: string;
  /** Distinguishes Azure resources and Bailian workspaces under a mutable profile name. */
  resourceId?: string;
}
export const DECISION_MODEL_ID = 'global-model';
export function parseDecisionModelBinding(value: unknown): DecisionModelBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['profileId', 'accountId', 'model', 'resourceId'].includes(key))) throw new Error('Invalid Decision model');
  const { profileId, accountId, model, resourceId } = value as Record<string, unknown>;
  const valid = (field: unknown): field is string => typeof field === 'string' && !!field.trim() &&
    field.length <= 512 && !/[\u0000-\u001f\u007f]/.test(field);
  if (!valid(profileId) || !valid(accountId) || !valid(model) ||
      (resourceId !== undefined && (!valid(resourceId) || !/^(azure|bailian):[a-z0-9.-]+$/.test(resourceId)))) throw new Error('Invalid Decision model');
  return { profileId, accountId, model, ...(resourceId && { resourceId }) };
}
export interface DecisionSnapshot {
  revision: string;
  activeProviderId: string | null;
  modelBinding?: DecisionModelBinding;
  providers: DecisionProvider[];
}
export interface DecisionRemoteSettings {
  snapshot: DecisionSnapshot;
  accounts?: { accountId: string; displayName: string }[];
  presets?: typeof decisionPresets;
}
export type { DecisionQuestion } from './generatedDecision.js';
export type DecisionResult = import('./generatedDecision.js').DecisionResponse;
export type DecisionInput = import('./generatedDecision.js').DecisionInput;
export type DecisionMutation =
  | { action: 'selectModel'; revision: string; binding: DecisionModelBinding; providerId?: never }
  | { action: 'save'; revision: string; providerId?: string; configuration: DecisionConfiguration; credential?: string }
  | { action: 'activate'; revision: string; providerId: string | null }
  | { action: 'remove'; revision: string; providerId: string };
export type DecisionCommand = DecisionMutation
  | { action: 'get' }
  | { action: 'evaluate'; operationId: string; input: DecisionInput; providerId?: string; revision?: string }
  | { action: 'cancel'; operationId: string };
export interface DecisionApi {
  snapshot(): Promise<DecisionSnapshot>;
  mutate(command: DecisionMutation): Promise<DecisionSnapshot>;
  evaluate(operationId: string, input: DecisionInput, providerId?: string, revision?: string): Promise<DecisionResult>;
  cancel(operationId: string): Promise<void>;
  onChanged(listener: (value: DecisionSnapshot) => void): () => void;
}
export function parseDecisionConfiguration(value: unknown): DecisionConfiguration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Decision configuration');
  const v = value as Record<string, unknown>;
  if (typeof v.source !== 'string' || !['openai', 'jev', 'custom'].includes(v.source) ||
      typeof v.protocol !== 'string' || !['openai_decisions', 'typesafe_systemone'].includes(v.protocol)
      || typeof v.endpoint !== 'string' || v.endpoint.length > 2048 || typeof v.model !== 'string' || !v.model.trim() || v.model.length > 256
      || (v.accountId !== undefined && (typeof v.accountId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(v.accountId)))) throw new Error('Invalid Decision configuration');
  if (v.accountId && v.source !== 'openai') throw new Error('Saved provider accounts can only be used with the OpenAI service');
  if (v.name !== undefined && (typeof v.name !== 'string' || v.name.length > 128 || /[\u0000-\u001f]/.test(v.name))) throw new Error('Invalid Decision service name');
  const url = new URL(v.endpoint);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Use an HTTP(S) resource URL without credentials, query or fragment');
  if (v.source === 'openai' && (url.href !== 'https://api.openai.com/v1/decisions' || v.protocol !== 'openai_decisions')) throw new Error('Invalid OpenAI Decisions endpoint');
  if (v.source === 'jev' && (url.href !== 'https://api.typesafe.ai/v1/systemone' || v.protocol !== 'typesafe_systemone')) throw new Error('Invalid Jev endpoint');
  return { source: v.source as DecisionConfiguration['source'], protocol: v.protocol as DecisionProtocol, endpoint: url.href, model: v.model.trim(), ...(v.accountId ? { accountId: v.accountId as string } : {}), ...(typeof v.name === 'string' && v.name.trim() ? { name: v.name.trim() } : {}) };
}
