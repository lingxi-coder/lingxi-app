import { lazy, Suspense, useState } from 'react';
import type { Locale } from '../utils/locale';
import { DeletionError, deletionRequest, statusText, type DeletionStatus } from './deletionApi';

// Keep the instructions, support address and receipt lookup available if Firebase cannot load.
const DeletionAccount = lazy(() => import('./DeletionAccount').catch(() => ({
  default: ({ locale }: { locale: Locale }) => <p role="alert">{locale === 'zh'
    ? '登录服务未能加载。请刷新页面或通过下方邮箱申请删除。'
    : 'Sign-in could not load. Refresh or request deletion by email below.'}</p>,
})));

export function DeletionEntry({ locale }: { locale: Locale }) {
  const zh = locale === 'zh';
  const [receipt, setReceipt] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<DeletionStatus>();
  const [error, setError] = useState(false);

  async function lookup() {
    if (busy) return;
    setBusy(true);
    setError(false);
    setStatus(undefined);
    try {
      setStatus((await deletionRequest({ receipt: receipt.trim().toLowerCase() })).status);
    } catch (e) {
      if (e instanceof DeletionError && e.message === 'invalid_receipt') setStatus('none');
      else setError(true);
    } finally {
      setBusy(false);
    }
  }

  return <>
    <section>
      <h2>{zh ? '在线申请删除灵犀账号' : 'Delete your LingXi account online'}</h2>
      <p>{zh ? '可在浏览器中操作，无需安装应用。已有回执请直接用下方表单查询。' : 'Use this page in a browser without installing the app. Already have a receipt? Check its status below.'}</p>
      <Suspense fallback={<p role="status">{zh ? '正在加载登录服务…' : 'Loading sign-in…'}</p>}>
        <DeletionAccount locale={locale} />
      </Suspense>
    </section>
    <section id="receipt">
      <h2>{zh ? '凭回执查询进度' : 'Track a request without signing in'}</h2>
      <p>{zh ? '删除完成后还可查询 30 天。请勿分享回执或通过邮件发送。' : 'You can check progress for up to 30 days after deletion. Keep your receipt private, including in emails.'}</p>
      <form className="legal-form" onSubmit={event => { event.preventDefault(); void lookup(); }}>
        <label>{zh ? '私密回执' : 'Private receipt'}
          <input required autoComplete="off" autoCapitalize="off" spellCheck={false} disabled={busy} value={receipt}
            onChange={event => { setReceipt(event.target.value); setStatus(undefined); setError(false); }} />
        </label>
        <button className="button secondary" disabled={busy || !receipt.trim()}>{zh ? '查询进度' : 'Check status'}</button>
      </form>
      <p role="status">{busy ? (zh ? '查询中…' : 'Checking…') : status ? statusText(status, locale) : null}</p>
      {error && <p role="alert">{zh ? '暂时无法查询，请稍后重试或联系支持团队。' : 'Could not check progress. Try again later or contact support.'}</p>}
    </section>
  </>;
}
