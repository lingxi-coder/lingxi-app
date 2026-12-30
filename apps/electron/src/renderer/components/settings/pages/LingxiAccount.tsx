import { safetyCopy, TERMS_URL } from '../../../../shared/desktopSafety';
import { currentLocale, tr } from '../../../i18n/locale';
import { useContext, useEffect, useRef, useState, type CSSProperties } from 'react';
import type { AccountCommand, AccountState } from '../../../../shared/account';
import { AccountSignInContext, useAccountState } from '../../../bridge/useAccountState';
import { useT } from '../../../theme/ThemeContext';
import { ghostButtonStyle } from './ghostButton';
import { Icon } from '../../Icon';
import './LingxiAccount.css';

const googleIcon = new URL('../../../assets/google-g.png', import.meta.url).href;

export function LingxiAccount({ standalone = false, onSignedIn }: { standalone?: boolean; onSignedIn?: (state: AccountState) => void }) {
  const t = useT();
  const { state, setState, readError } = useAccountState();
  const requestSignIn = useContext(AccountSignInContext);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [register, setRegister] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const inFlight = useRef(false);
  const requestSequence = useRef(0);
  useEffect(() => {
    if (state && !state.busy) { inFlight.current = false; setPending(false); }
  }, [state]);
  useEffect(() => {
    if (!standalone && state && !state.user) requestSignIn?.();
  }, [standalone, state, requestSignIn]);
  const busy = pending || Boolean(state?.busy);
  const run = async (command: AccountCommand) => {
    const api = window.lingxi?.account;
    if (!api || (inFlight.current && command.type !== 'cancel')) return;
    if (command.type === 'cancel') { await api.request(command).catch(() => undefined); return; }
    const sequence = ++requestSequence.current;
    inFlight.current = true; setPending(true); setMessage('');
    try {
      const next = await api.request(command);
      if (sequence !== requestSequence.current) return;
      setState(next);
      if (next.user && ['signIn', 'register', 'oauth'].includes(command.type)) onSignedIn?.(next);
      if (next.user || command.type === 'signOut') setPassword('');
      if (!next.error) {
        if (['signIn', 'register', 'oauth', 'signOut'].includes(command.type)) setPassword('');
        if (command.type === 'resetPassword') setMessage(tr('account_reset_sent'));
        if (command.type === 'verifyEmail') setMessage(tr('account_verification_sent'));
      }
    } catch (error) { if (sequence === requestSequence.current) setMessage(error instanceof Error ? error.message : tr('desktop_shell_operation_incomplete')); }
    finally { if (sequence === requestSequence.current) { inFlight.current = false; setPending(false); } }
  };
  const button = ghostButtonStyle(t, busy);
  const inputStyle = { background: t.surface, color: t.text, border: `1px solid ${t.border}`, borderRadius: 10, padding: '12px 14px', width: '100%', boxSizing: 'border-box' as const, font: 'inherit', minHeight: 46 };
  const primaryButton = { border: 0, borderRadius: 10, minHeight: 46, padding: '11px 16px', font: 'inherit', fontWeight: 550, cursor: busy ? 'default' : 'pointer' as const, opacity: busy ? .65 : 1 };
  if (!standalone && requestSignIn && state && !state.user) return null;
  if (!standalone && !state) return <p role={readError ? 'alert' : 'status'} style={{ margin: 0, color: readError ? t.danger : t.text3 }}>{readError || tr('desktop_shell_account_loading')}</p>;
  if (state?.user) {
    const user = state.user;
    const name = user.displayName?.trim() || user.email || tr('account_signed_in');
    const initials = user.displayName?.trim().split(/\s+/).slice(0, 2).map(part => Array.from(part)[0]).join('').toLocaleUpperCase();
    const feedback = state.error || readError || message;
    return <section className="account-settings" aria-label={tr('settings_account')} style={{
      '--account-surface': t.surface,
      '--account-hover': t.surfaceHover,
      '--account-border': t.border,
      '--account-text': t.text,
      '--account-secondary': t.text3,
      '--account-accent': t.accent,
      '--account-status': user.emailVerified ? t.ok : t.text3,
      '--account-danger': t.danger,
    } as CSSProperties}>
      <div className="account-settings-card" aria-busy={busy}>
        <div className="account-settings-profile">
          <div className="account-settings-avatar" aria-hidden="true">{initials || <Icon name="user" size={26} />}</div>
          <div className="account-settings-identity">
            <h2 className="account-settings-name">{name}</h2>
            {user.email && user.email !== name && <p className="account-settings-email">{user.email}</p>}
            {user.email && <div className="account-settings-verification">
              <span className="account-settings-status"><span aria-hidden="true"><Icon name={user.emailVerified ? 'shieldCheck' : 'circle'} size={14} /></span>{user.emailVerified ? tr('account_email_verified') : tr('account_email_unverified')}</span>
              {!user.emailVerified && <button type="button" className="account-settings-link" disabled={busy} onClick={() => void run({ type: 'verifyEmail' })}>{tr('account_send_verification')}</button>}
            </div>}
          </div>
        </div>
        <div className="account-settings-actions">
          <button type="button" className="account-settings-button" disabled={busy} onClick={() => void run({ type: 'reload' })}><span aria-hidden="true"><Icon name="refresh" size={15} /></span>{tr('account_refresh')}</button>
          <button type="button" className="account-settings-button account-settings-signout" disabled={busy} onClick={() => void run({ type: 'signOut' })}>{tr('settings_logout')}</button>
        </div>
      </div>
      {busy && <p className="account-settings-feedback" role="status">{tr('plugins_working')}</p>}
      {feedback && <p className="account-settings-feedback" role={state.error || readError ? 'alert' : 'status'} style={{ color: state.error || readError ? t.danger : t.text3 }}>{feedback}</p>}
      {state.persistence === 'session' && <p className="account-settings-feedback">{tr('desktop_shell_storage_unavailable')}</p>}
      <a className="account-settings-privacy" href="https://lingxios.net/privacy" target="_blank" rel="noreferrer">{tr('desktop_shell_privacy_link')}</a>
      <a className="account-settings-privacy" href={TERMS_URL} target="_blank" rel="noreferrer">{safetyCopy[currentLocale()].terms}</a>
      <a className="account-settings-privacy" href="https://lingxios.net/data-deletion" target="_blank" rel="noreferrer">{tr('privacy_deletion_link')}</a>
    </section>;
  }
  return <div style={{ marginBottom: standalone ? 0 : 28 }}>
    <div style={{ padding: '34px 24px 28px', display: 'grid', justifyItems: 'center', gap: 22 }}>
      <h2 style={{ margin: '0 0 4px', color: t.text, fontFamily: 'inherit', fontSize: 26, lineHeight: 1.15, letterSpacing: '-.035em', fontWeight: 600 }}>{tr('desktop_shell_sign_in')}</h2>
      <div style={{ width: 'min(100%, 460px)', boxSizing: 'border-box', padding: '22px 24px 18px', display: 'grid', gap: 14, border: `1px solid ${t.border}`, borderRadius: 22, background: t.surface, boxShadow: '0 12px 40px rgba(0,0,0,.055)' }}>
      {!state && !readError ? <p role="status">{tr('desktop_shell_account_loading')}</p> : <>
        <button type="button" disabled={busy} style={{ ...primaryButton, width: '100%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 10, background: t.surfaceHover, color: t.text }} onClick={() => void run({ type: 'oauth', provider: 'google.com' })}><img src={googleIcon} alt="" width={20} height={20} />{tr('account_google')}</button>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, color: t.text3, fontSize: 13 }}><span style={{ height: 1, background: t.border, flex: 1 }} />OR<span style={{ height: 1, background: t.border, flex: 1 }} /></div>
        <form onSubmit={event => { event.preventDefault(); void run({ type: register ? 'register' : 'signIn', email, password }); }} style={{ display: 'grid', gap: 12 }}>
          <input aria-label={tr('account_email')} placeholder={tr('account_email')} type="email" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)} disabled={busy} style={inputStyle} />
          <input aria-label={tr('account_password')} placeholder={tr('account_password')} type="password" autoComplete={register ? 'new-password' : 'current-password'} minLength={register ? 6 : undefined} required value={password} onChange={e => setPassword(e.target.value)} disabled={busy} style={inputStyle} />
          <button type="submit" disabled={busy} style={{ ...primaryButton, width: '100%', background: t.text, color: t.surface }}>{register ? tr('account_create') : tr('settings_provider_login')}</button>
        </form>
        <div style={{ textAlign: 'center', color: t.text3, fontSize: 12.5, lineHeight: 1.6 }}>{tr('desktop_shell_browser_login_desc')}</div>
      </>}
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 12 }}>
        <a href="https://lingxios.net/privacy" target="_blank" rel="noreferrer" style={{ color: t.text3 }}>{tr('desktop_shell_privacy_link')}</a>
        <a href={TERMS_URL} target="_blank" rel="noreferrer" style={{ color: t.text3 }}>{safetyCopy[currentLocale()].terms}</a>
        <a href="https://lingxios.net/data-deletion" target="_blank" rel="noreferrer" style={{ color: t.text3 }}>{tr('privacy_deletion_link')}</a>
      </div>
      {busy && <div role="status">{tr('plugins_working')} <button type="button" style={ghostButtonStyle(t)} onClick={() => void run({ type: 'cancel' })}>{tr('desktop_shell_cancel_browser_login')}</button></div>}
      {(state?.error || readError || message) && <p role={state?.error || readError ? 'alert' : 'status'} style={{ margin: 0 }}>{state?.error || readError || message}</p>}
      {state?.persistence === 'session' && <small style={{ color: t.text3 }}>{tr('desktop_shell_storage_unavailable')}</small>}
      </div>
      {!state?.user && <details style={{ color: t.text3, fontSize: 13 }}><summary style={{ cursor: 'pointer', textAlign: 'center', textDecoration: 'underline', textUnderlineOffset: 3 }}>{tr('desktop_shell_account_other_signin')}</summary>
        <div style={{ display: 'flex', justifyContent: 'center', flexWrap: 'wrap', gap: 8, paddingTop: 12 }}>
          <button type="button" disabled={busy} style={button} onClick={() => void run({ type: 'oauth', provider: 'apple.com' })}>{tr('desktop_shell_apple_login')}</button>
          <button type="button" disabled={busy} style={button} onClick={() => { setRegister(!register); setPassword(''); setMessage(''); }}>{register ? tr('account_existing') : tr('account_register')}</button>
          <button type="button" disabled={busy || !email.trim()} style={button} onClick={() => void run({ type: 'resetPassword', email })}>{tr('account_forgot_password')}</button>
        </div>
      </details>}
    </div>
  </div>;
}
