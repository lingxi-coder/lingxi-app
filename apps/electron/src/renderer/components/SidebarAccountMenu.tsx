import { useContext, useId, useRef, useState, type CSSProperties } from 'react';
import { AccountSignInContext, AccountStateContext } from '../bridge/useAccountState';
import { tr } from '../i18n/locale';
import { useT } from '../theme/ThemeContext';
import { DesktopIcon } from './DesktopIcon';
import { Icon } from './Icon';
import { SETTINGS_NAV, navPageLabel } from './settings/nav';
import './SidebarAccountMenu.css';

const shortcuts = ['account', 'usage', 'appearance'].map(id => SETTINGS_NAV.find(page => page.id === id)!);

export function SidebarAccountMenu({ onOpenSettings }: { onOpenSettings(pageId?: string): void }) {
  const state = useContext(AccountStateContext);
  const signIn = useContext(AccountSignInContext);
  const t = useT();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const settings = tr('settings_title_main');
  if (!state) return <button type="button" className="desktop-rail-button desktop-rail-settings" aria-label={settings}
    title={settings} onClick={() => onOpenSettings()}><DesktopIcon name="cog" size={20} /></button>;

  const { user } = state;
  const name = user ? user.displayName?.trim() || user.email || tr('account_signed_in') : tr('desktop_shell_sign_in');
  const parts = name.split(/\s+/);
  const initials = (parts.length > 1 ? parts.slice(0, 2).map(part => Array.from(part)[0]) : Array.from(name).slice(0, 2)).join('').toLocaleUpperCase();
  const avatar = user && (user.displayName?.trim() || user.email)
    ? <span className="sidebar-account-avatar" aria-hidden="true">{initials}</span>
    : <Icon name="user" size={20} />;
  function close() {
    popup.current?.hidePopover();
    trigger.current?.focus();
  }
  function open(pageId?: string) {
    close();
    onOpenSettings(pageId);
  }
  async function signOut() {
    if (!window.lingxi || pending) return;
    setPending(true);
    setError('');
    try {
      const next = await window.lingxi.account.request({ type: 'signOut' });
      if (next.user || next.error) setError(next.error || tr('desktop_shell_operation_incomplete'));
      else close();
    } catch {
      setError(tr('desktop_shell_operation_incomplete'));
    } finally {
      setPending(false);
    }
  }
  return <>
    <button ref={trigger} type="button" className="desktop-rail-button desktop-rail-settings" title={name}
      aria-label={name} {...{ popovertarget: id }} onClick={() => setError('')}>{avatar}</button>
    <div ref={popup} id={id} {...{ popover: 'auto' }} className="sidebar-account-menu no-drag"
      role="group" aria-label={tr('settings_account')} style={{
        background: t.surface, color: t.text, borderColor: t.border,
        '--account-muted': t.text3, '--account-hover': t.surfaceHover, '--account-line': t.border,
      } as CSSProperties}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      }}>
      {user && <>
        <div className="sidebar-account-identity">{avatar}
          <div><strong>{name}</strong>{user.email && name !== user.email && <small>{user.email}</small>}</div>
        </div>
        <hr />
      </>}
      {shortcuts.map(page => page.id === 'account' && !user
        ? <button key={page.id} type="button" onClick={() => { close(); signIn?.(); }}><Icon name="user" />{name}</button>
        : <button key={page.id} type="button" onClick={() => open(page.id)}>
          <Icon name={page.id === 'account' ? 'user' : page.icon} />{navPageLabel(page)}
        </button>)}
      <button type="button" onClick={() => open()}><Icon name="cog" />{settings}
        <kbd>{globalThis.window?.lingxi?.platform === 'darwin' ? '⌘,' : 'Ctrl+,'}</kbd>
      </button>
      <hr />
      <button type="button" onClick={() => open('about')}><Icon name="info" />{tr('settings_group_about')}</button>
      {user && <button type="button" disabled={pending || state.busy} onClick={signOut}><Icon name="logOut" />{tr('settings_logout')}</button>}
      {error && <div role="alert" style={{ color: t.danger }}>{error}</div>}
    </div>
  </>;
}
