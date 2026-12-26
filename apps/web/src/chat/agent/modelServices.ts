import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { VaultProvider } from '../../../../../packages/llm-vault/contracts';
import { LlmError, type LlmClient } from './client';

export type Providers = { state: 'loading' } | { state: 'ready'; list: VaultProvider[] } | { state: 'error'; code: string };
export interface ModelServices { providers: Providers; load(): void; saved(provider: VaultProvider | undefined): void }

/** The account's model services: loaded on first use, then kept current by what this page saves or deletes. */
export function useModelServices(client: LlmClient, enabled = true): ModelServices {
  const [providers, setProviders] = useState<Providers>({ state: 'loading' });
  const request = useRef<AbortController>();
  const load = useCallback(() => {
    request.current?.abort();
    const owner = request.current = new AbortController();
    setProviders({ state: 'loading' });
    void client.listProviders(owner.signal).then(
      list => { if (!owner.signal.aborted) setProviders({ state: 'ready', list }); },
      error => { if (!owner.signal.aborted) setProviders({ state: 'error', code: error instanceof LlmError ? error.code : 'UNAVAILABLE' }); },
    );
  }, [client]);
  // Keep the account's request and saved changes alive across pane switches.
  useEffect(() => {
    if (enabled && !request.current) load();
  }, [load, enabled]);
  useEffect(() => () => {
    request.current?.abort();
    request.current = undefined;
  }, [load]);
  const saved = useCallback((provider: VaultProvider | undefined) => {
    if (!provider || providers.state !== 'ready') { load(); return; }
    setProviders(current => current.state !== 'ready' ? current
      : { state: 'ready', list: [...current.list.filter(p => p.id !== provider.id), provider] });
  }, [load, providers.state]);
  return useMemo(() => ({ providers, load, saved }), [providers, load, saved]);
}
