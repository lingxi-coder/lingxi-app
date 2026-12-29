import { useRef, useState } from 'react';
import type { Locale } from '../utils/locale';

const kinds = {
  ai: { en: 'AI response', zh: 'AI 回复' },
  message: { en: 'Message or channel', zh: '消息或频道' },
  user: { en: 'User or publisher', zh: '用户或发布者' },
  bot: { en: 'Bot or service', zh: 'Bot 或服务' },
};
const reasons = {
  harmful: { en: 'Harmful content', zh: '有害内容' },
  abuse: { en: 'Harassment or abuse', zh: '骚扰或滥用' },
  privacy: { en: 'Privacy violation', zh: '侵犯隐私' },
  other: { en: 'Other', zh: '其他' },
};

export function SafetyReportForm({ locale }: { locale: Locale }) {
  const zh = locale === 'zh';
  const [kind, setKind] = useState('ai');
  const [reason, setReason] = useState('harmful');
  const [details, setDetails] = useState('');
  const [state, setState] = useState<'ready' | 'sending' | 'sent' | 'limited' | 'failed'>('ready');
  const pending = useRef<{ id: string; payload: string }>();
  const busy = state === 'sending';
  const valid = /[^\p{C}\s]/u.test(details) && details.length <= 2000;

  async function report() {
    if (!valid || busy || state === 'sent') return;
    setState('sending');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const fields = { anonymous: true, kind, reason, details: details.trim() };
      const payload = JSON.stringify(fields);
      // A lost response can be retried safely. Edits are a new report.
      if (pending.current?.payload !== payload) pending.current = { id: crypto.randomUUID(), payload };
      const reportId = pending.current.id;
      const response = await fetch('/v1/safety/reports', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'origin',
        body: JSON.stringify({ ...fields, reportId }), signal: controller.signal,
      });
      if (response.status === 429) {
        setState('limited');
        return;
      }
      const result = await response.json();
      if (!response.ok || result?.ok !== true || result.reportId !== reportId) throw new Error();
      pending.current = { id: reportId, payload: '' };
      setDetails('');
      setState('sent');
    } catch {
      setState('failed');
    } finally {
      clearTimeout(timer);
    }
  }

  if (state === 'sent') return <div>
    <p role="status">{zh ? '已收到举报，请保存编号。' : 'Report received. Save this reference.'} <code>{pending.current?.id}</code></p>
    <button type="button" className="button secondary" onClick={() => setState('ready')}>{zh ? '提交另一份举报' : 'Report another issue'}</button>
  </div>;

  return <form className="legal-form safety-report" onSubmit={event => { event.preventDefault(); void report(); }}>
    <h3>{zh ? '无需登录即可举报' : 'Report without signing in'}</h3>
    <p id="report-disclosure">{zh
      ? '表单会发送下方填写的内容及举报编号，不附加账号、截图或对话记录。服务会根据 IP 地址限制提交频率。请勿填写敏感资料。'
      : 'This form sends your entries and a report ID. It attaches no account, screenshots or chat history. The service uses your IP address to limit submissions. Omit sensitive information.'}</p>
    <label>{zh ? '举报对象' : 'What are you reporting?'}
      <select disabled={busy} value={kind} onChange={event => setKind(event.target.value)}>
        {Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{label[locale]}</option>)}
      </select>
    </label>
    <label>{zh ? '原因' : 'Reason'}
      <select disabled={busy} value={reason} onChange={event => setReason(event.target.value)}>
        {Object.entries(reasons).map(([key, label]) => <option key={key} value={key}>{label[locale]}</option>)}
      </select>
    </label>
    <label>{zh ? '说明（最多 2000 个字符）' : 'Details (up to 2,000 characters)'}
      <textarea disabled={busy} required rows={5} maxLength={2000} value={details} onChange={event => setDetails(event.target.value)} aria-describedby="report-disclosure" />
    </label>
    <button className="button primary" disabled={!valid || busy}>{busy ? (zh ? '正在提交…' : 'Submitting…') : (zh ? '提交举报' : 'Submit report')}</button>
    {state === 'limited' && <p role="alert">{zh ? '已达到提交上限，请稍后重试或使用下方邮箱。' : 'Report limit reached. Try later or use the email below.'}</p>}
    {state === 'failed' && <p role="alert">{zh ? '无法确认是否已收到举报。可重试，或使用下方邮箱。' : 'Could not confirm delivery. Retry or use the email below.'}</p>}
  </form>;
}
