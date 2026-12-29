import { useEffect, useRef, useState } from 'react';
import {
  EmailAuthProvider, GoogleAuthProvider, OAuthProvider, reauthenticateWithCredential, reauthenticateWithPopup,
  signInWithEmailAndPassword, signInWithPopup, signOut, type User,
} from 'firebase/auth';
import { auth } from '../app/firebase';
import { useAuthUser } from '../app/useAuthUser';
import type { Locale } from '../utils/locale';
import { DeletionError, deletionRequest, statusText, type DeletionResult } from './deletionApi';

function appleProvider() {
  const provider = new OAuthProvider('apple.com');
  provider.addScope('email');
  return provider;
}

function DeletionSignIn({ locale }: { locale: Locale }) {
  const zh = locale === 'zh';
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  async function login(action: () => Promise<unknown>) {
    if (busy) return;
    setError(false);
    setBusy(true);
    try { await action(); }
    catch { setError(true); }
    finally { setBusy(false); setPassword(''); }
  }

  return <>
    <p>{zh ? '用原账号登录，再核对并确认删除。若账号已删除或从未关联，Google 或 Apple 登录可能创建新账号。' : 'Sign in to your existing account, then review and confirm deletion. Google or Apple sign-in may create a new account if yours was deleted or never linked.'}</p>
    <div className="deletion-actions">
      <button className="button secondary" disabled={busy} onClick={() => void login(() => signInWithPopup(auth, new GoogleAuthProvider()))}>
        {zh ? '通过 Google 登录' : 'Sign in with Google'}
      </button>
      <button className="button secondary" disabled={busy} onClick={() => void login(() => signInWithPopup(auth, appleProvider()))}>
        {zh ? '通过 Apple 登录' : 'Sign in with Apple'}
      </button>
    </div>
    <form className="legal-form" onSubmit={event => {
      event.preventDefault();
      void login(() => signInWithEmailAndPassword(auth, email.trim(), password));
    }}>
      <label>{zh ? '邮箱' : 'Email'}<input required type="email" autoComplete="username" disabled={busy} value={email} onChange={e => setEmail(e.target.value)} /></label>
      <label>{zh ? '密码' : 'Password'}<input required type="password" autoComplete="current-password" disabled={busy} value={password} onChange={e => setPassword(e.target.value)} /></label>
      <button className="button primary" disabled={busy}>{zh ? '通过邮箱登录' : 'Sign in with email'}</button>
    </form>
    {error && <p role="alert">{zh ? '登录未完成。请检查账号及浏览器弹窗设置，或通过下方邮箱申请。' : 'Sign-in did not finish. Check your credentials and popup settings, or use email support below.'}</p>}
  </>;
}

function checkAccount(user: User) {
  if (auth.currentUser !== user) throw new DeletionError('unauthorized');
}

type Method = 'password' | 'google.com' | 'apple.com';

async function verify(user: User, method: Method, password: string) {
  checkAccount(user);
  if (method === 'password' && user.email) {
    await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, password));
  } else if (method === 'google.com') {
    await reauthenticateWithPopup(user, new GoogleAuthProvider());
  } else if (method === 'apple.com') {
    const result = await reauthenticateWithPopup(user, appleProvider());
    const token = OAuthProvider.credentialFromResult(result)?.accessToken;
    if (!token) throw new DeletionError('apple_authorization_required');
    return token;
  } else {
    throw new DeletionError('unauthorized');
  }
}

function failureText(error: unknown, zh: boolean, submitted: boolean) {
  if (error instanceof DeletionError) {
    if (['unauthorized', 'recent_login_required'].includes(error.message)) {
      return zh ? '请重新登录并验证当前账号。' : 'Sign in again and verify your current account.';
    }
    if (['apple_authorization_required', 'apple_revocation_unavailable'].includes(error.message)) {
      return zh ? '未能确认 Apple 授权撤销。请重新验证 Apple 账号或联系支持团队。' : 'Could not confirm Apple authorization revocation. Verify with Apple again or contact support.';
    }
  }
  if (submitted) return zh ? '无法确认是否已收到申请。重试前，请先用回执查询进度。' : 'Could not confirm receipt of your request. Check its status with your receipt before retrying.';
  return zh ? '验证未完成。请检查密码或浏览器弹窗设置，或联系支持团队。' : 'Verification did not finish. Check your password or popup settings, or contact support.';
}

function AccountRequest({ locale, user, onAccepted }: { locale: Locale; user: User; onAccepted: (result: DeletionResult) => void }) {
  const zh = locale === 'zh';
  const [result, setResult] = useState<DeletionResult>();
  const [revision, setRevision] = useState(0);
  const [requestId, setRequestId] = useState('');
  const [checked, setChecked] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(false);
  const submitting = useRef(false);
  const linked = user.providerData.map(info => info.providerId);
  const apple = linked.includes('apple.com');
  const google = !apple && linked.includes('google.com');
  const passwordAuth = !apple && linked.includes('password') && !!user.email;

  useEffect(() => {
    let live = true;
    active.current = true;
    setResult(undefined);
    setError('');
    void user.getIdToken().then(token => deletionRequest({ token })).then(response => {
      if (!live) return;
      if (response.status === 'none') {
        const proposed = crypto.randomUUID();
        setRequestId(id => id || proposed);
      }
      setResult(response);
    }).catch(() => { if (live) setError('status'); });
    return () => { live = false; active.current = false; };
  }, [user, revision]);

  async function submit(method: Method) {
    if (!requestId || !checked || submitting.current || result?.status !== 'none') return;
    submitting.current = true;
    setBusy(true);
    setError('');
    let submitted = false;
    try {
      const appleAccessToken = await verify(user, method, password);
      const token = await user.getIdToken(true);
      if (!active.current) return;
      checkAccount(user);
      submitted = true;
      const response = await deletionRequest({ token, submit: { requestId, appleAccessToken } });
      if (auth.currentUser && auth.currentUser !== user) return;
      onAccepted({ ...response, requestId: response.requestId ?? requestId });
    } catch (e) {
      submitting.current = false;
      setError(failureText(e, zh, submitted));
      setChecked(false);
    } finally {
      setPassword('');
      setBusy(false);
    }
  }

  return <>
    <p>{zh ? '当前账号' : 'Signed in as'} <strong>{user.email || user.uid}</strong></p>
    {result && <p role="status">{statusText(result.status, locale)}</p>}
    {!result && !error && <p role="status">{zh ? '正在查询进度…' : 'Checking status…'}</p>}
    {result?.status === 'none' && (apple || google || passwordAuth) && requestId && <>
      <p>{zh ? '请先私密保存回执。重新验证成功后会立即提交，账号可能随即退出，删除无法撤销。' : 'Save this private receipt first. Verification submits the request immediately and may sign you out. Deletion is irreversible.'}</p>
      <p><code>{requestId}</code></p>
      <label className="deletion-check"><input type="checkbox" checked={checked} disabled={busy} onChange={e => setChecked(e.target.checked)} />
        {zh ? '我已保存回执，确认永久删除此账号及关联数据。' : 'I saved my receipt and confirm permanent deletion of this account and associated data.'}
      </label>
      {apple && <p>{zh ? '重新验证后，灵犀将使用 Apple 访问令牌撤销此登录授权。' : 'LingXi will use the Apple access token from verification to revoke this sign-in authorization.'}</p>}
      {(apple || google) && <button className="button primary deletion-submit" disabled={!checked || busy} onClick={() => void submit(apple ? 'apple.com' : 'google.com')}>
        {zh ? `通过 ${apple ? 'Apple' : 'Google'} 验证并申请删除` : `Verify with ${apple ? 'Apple' : 'Google'} and request deletion`}
      </button>}
      {passwordAuth && <form className="legal-form" onSubmit={event => { event.preventDefault(); if (password) void submit('password'); }}>
        <label>{zh ? '重新输入密码' : 'Enter your password again'}<input type="password" required disabled={busy} autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} /></label>
        <button className="button primary deletion-submit" disabled={!checked || !password || busy}>{zh ? '验证密码并申请删除' : 'Verify password and request deletion'}</button>
      </form>}
    </>}
    {result?.status === 'none' && !apple && !google && !passwordAuth &&
      <p role="alert">{zh ? '此账号请通过下方邮箱申请。' : 'Use email support below for this account.'}</p>}
    {busy && <p role="status">{zh ? '正在验证并提交…' : 'Verifying and submitting…'}</p>}
    {error && <p role="alert">{error === 'status' ? (zh ? '无法查询进度，请重试或联系支持团队。' : 'Cannot check status. Retry or contact support.')
      : error === 'signout' ? (zh ? '退出登录失败，请重试。' : 'Sign-out failed. Try again.') : error}</p>}
    <div className="deletion-actions">
      <button className="button secondary" disabled={busy || (!result && !error)} onClick={() => { setChecked(false); setPassword(''); setRevision(value => value + 1); }}>
        {zh ? '刷新进度' : 'Refresh status'}
      </button>
      <button className="button secondary" disabled={busy} onClick={() => void signOut(auth).catch(() => setError('signout'))}>{zh ? '退出登录' : 'Sign out'}</button>
    </div>
  </>;
}

export default function DeletionAccount({ locale }: { locale: Locale }) {
  const user = useAuthUser();
  const [accepted, setAccepted] = useState<DeletionResult & { uid: string }>();
  const [signOutFailed, setSignOutFailed] = useState(false);
  useEffect(() => {
    if (accepted && user && user.uid !== accepted.uid) setAccepted(undefined);
  }, [accepted, user]);
  function endSession() {
    if (auth.currentUser !== user) return;
    setSignOutFailed(false);
    void signOut(auth).catch(() => setSignOutFailed(true));
  }
  if (accepted && (!user || user.uid === accepted.uid)) return <>
    <p role="status">{statusText(accepted.status, locale)}</p>
    <p>{locale === 'zh' ? '私密回执' : 'Private receipt'} <code>{accepted.requestId}</code></p>
    {user && signOutFailed && <>
      <p role="alert">{locale === 'zh' ? '退出登录失败，请重试。' : 'Sign-out failed. Try again.'}</p>
      <button className="button secondary" onClick={endSession}>{locale === 'zh' ? '退出登录' : 'Sign out'}</button>
    </>}
  </>;
  if (user === undefined) return <p role="status">{locale === 'zh' ? '正在检查登录状态…' : 'Checking sign-in…'}</p>;
  if (!user) return <DeletionSignIn locale={locale} />;
  return <AccountRequest key={user.uid} user={user} locale={locale} onAccepted={response => {
    setAccepted({ ...response, uid: user.uid });
    endSession();
  }} />;
}
