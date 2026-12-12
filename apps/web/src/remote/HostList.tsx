import type { ReactNode } from 'react';
import { IconDesktop } from '../components/Icons';
import type { Locale } from '../utils/locale';
import type { PinnedHost } from './deviceKey';
import { t } from './strings';
import type { HostsState } from './useRemote';

interface HostListProps {
  locale: Locale;
  hosts: HostsState;
  pins: PinnedHost[];
  selectedHostId: string | null;
  onConnect(hostId: string): void;
  onForget(hostId: string): void;
  onRetry(): void;
  children?: ReactNode;
}

const PLATFORMS: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };

export function HostList({ locale, hosts, pins, selectedHostId, onConnect, onForget, onRetry, children }: HostListProps) {
  const pinned = new Set(pins.map((pin) => pin.host_id));
  return (
    <aside className="rc-device-sidebar" aria-label={t(locale, 'computers')}>
      <h2>{t(locale, 'computers')}</h2>
      {hosts.status === 'loading' && <p className="rc-note" role="status">{t(locale, 'loading')}</p>}
      {hosts.status === 'error' && <>
        <p className="rc-note rc-danger" role="alert">{t(locale, 'hostsError')}</p>
        <button type="button" className="button secondary" onClick={onRetry}>{t(locale, 'retry')}</button>
      </>}
      {hosts.status === 'ready' && hosts.hosts.length === 0 && (
        <div className="rc-empty">
          <h3>{t(locale, 'noComputers')}</h3>
          <p className="rc-note">{t(locale, 'noComputersHelp')}</p>
        </div>
      )}
      <ul className="rc-list rc-device-list">
        {hosts.hosts.map(host => {
          const selected = host.hostId === selectedHostId;
          const paired = pinned.has(host.hostId);
          return (
            <li key={host.hostId} className="rc-device">
              <div className="rc-device-row">
                <button type="button" className="rc-device-button" aria-current={selected || undefined}
                  title={host.online ? host.name : t(locale, 'offlineHelp')} onClick={() => onConnect(host.hostId)}>
                  <IconDesktop width={18} height={18} aria-hidden="true" />
                  <span className="rc-row-main">
                    <strong>{host.name}</strong>
                    <span className="rc-row-sub">
                      {PLATFORMS[host.platform] ?? host.platform}
                      {' · '}
                      <span className={host.online ? 'rc-online' : 'rc-offline'}>{t(locale, host.online ? 'online' : 'offline')}</span>
                      {' · '}
                      {t(locale, paired ? 'paired' : 'notPaired')}
                    </span>
                  </span>
                </button>
                {paired && (
                  <button type="button" className="rc-device-forget" aria-label={t(locale, 'forgetComputer', { name: host.name })}
                    title={t(locale, 'forgetHelp')} onClick={() => onForget(host.hostId)}>{t(locale, 'forgetPairing')}</button>
                )}
              </div>
              {selected ? children : null}
            </li>
          );
        })}
      </ul>
    </aside>
  );
}
