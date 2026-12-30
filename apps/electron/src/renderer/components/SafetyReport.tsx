import { useContext, useId, useLayoutEffect, useRef, useState } from 'react';
import { AccountStateContext } from '../bridge/useAccountState';
import { currentLocale, tr } from '../i18n/locale';
import { useT } from '../theme/ThemeContext';
import { REPORT_KINDS, REPORT_REASONS, safetyCopy, validReportDetails, type SafetyReport } from '../../shared/desktopSafety';
import { DESKTOP_BRIDGE_GLOBAL } from '../../shared/desktopBridge';
import { Icon } from './Icon';

interface Target {
  compact?: boolean;
  kind: SafetyReport['kind'];
  excerpt?: string;
  messages?: readonly { id: string; text: string; recalled?: boolean; seq: number }[];
}

const safetyApi = () => typeof window === 'undefined' ? undefined : window[DESKTOP_BRIDGE_GLOBAL]?.safety;

export function assistantReportAction(onSelect: () => void) {
  return safetyApi() ? { label: safetyCopy[currentLocale()].report, icon: 'report' as const, onSelect } : undefined;
}

export function ReportButton(props: Target) {
  return safetyApi() ? <ReportControl {...props} /> : null;
}

function ReportControl(props: Target) {
  const t = useT();
  const copy = safetyCopy[currentLocale()];
  const [draft, setDraft] = useState<Target>();
  return <>
    <button type="button" aria-haspopup="dialog" className="safety-link" style={{ color: t.text3 }}
      title={copy.report} aria-label={copy.report}
      onClick={() => setDraft(props)}>{props.compact ? <Icon name="shieldAlert" size={15} /> : copy.report}</button>
    {draft && <ReportForm target={draft} close={() => setDraft(undefined)} />}
  </>;
}

export function ReportForm({ target, close }: { target: Target; close(): void }) {
  const t = useT();
  const copy = safetyCopy[currentLocale()];
  const id = useId();
  const account = useContext(AccountStateContext);
  const uid = account?.user?.uid ?? null;
  const owner = useRef(uid);
  const modal = useRef<HTMLDialogElement>(null);
  const [kind, setKind] = useState(target.kind);
  const [reason, setReason] = useState<SafetyReport['reason']>('harmful');
  const [details, setDetails] = useState(() => (target.excerpt ?? '').slice(0, 2000));
  const [phase, setPhase] = useState<'editing' | 'sending' | 'failed' | 'sent'>('editing');
  const last = useRef<SafetyReport>();
  const busy = phase === 'sending';
  const messages = target.messages?.filter(message => !message.recalled).slice(-100).reverse();
  useLayoutEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useLayoutEffect(() => {
    if (!account || owner.current !== uid) close();
  }, [account, uid, close]);
  const submit = async () => {
    const api = safetyApi();
    if (!api || busy || phase === 'sent' || !validReportDetails(details) || !account || uid !== owner.current) return;
    // An uncertain network result can be retried with the same ID. Edits start a new report.
    const prior = last.current;
    const reportId = prior && prior.kind === kind && prior.reason === reason && prior.details === details
      ? prior.reportId : crypto.randomUUID();
    const report = last.current = { reportId, kind, reason, details };
    setPhase('sending');
    try { await api.report(report, uid); setPhase('sent'); }
    catch { setPhase('failed'); }
  };
  const field = { background: t.surface, color: t.text, borderColor: t.border };
  return <dialog ref={modal} aria-labelledby={id} className="safety-report" style={{ background: t.windowBg, color: t.text }}
    onKeyDown={event => event.stopPropagation()} onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <h2 id={id}>{copy.report}</h2>
    {phase === 'sent' ? <>
      <p role="status">{copy.sent} · {last.current?.reportId}</p>
      <button type="button" style={field} onClick={close}>{tr('common_close')}</button>
    </> : <>
      <p style={{ color: t.text2 }}>{copy.notice} {uid ? copy.member : copy.guest}</p>
      <label>{copy.subject}
        <select style={field} value={kind} disabled={busy} onChange={e => setKind(e.target.value as SafetyReport['kind'])}>
          {REPORT_KINDS.map(item => <option key={item} value={item}>{copy[item]}</option>)}
        </select>
      </label>
      <label>{copy.reason}
        <select style={field} value={reason} disabled={busy} onChange={e => setReason(e.target.value as SafetyReport['reason'])}>
          {REPORT_REASONS.map(item => <option key={item} value={item}>{copy[item]}</option>)}
        </select>
      </label>
      {messages?.length ? <label>{copy.message}
        <select style={field} disabled={busy} defaultValue="" onChange={event => {
          const selected = messages.find(m => m.id === event.target.value);
          if (selected) setDetails(('#' + selected.seq + ' · ' + selected.id + '\n' + selected.text).slice(0, 2000));
        }}>
          <option value="">—</option>
          {messages.map(m => <option key={m.id} value={m.id}>#{m.seq} · {m.text.slice(0, 80)}</option>)}
        </select>
      </label> : null}
      <label>{copy.details}
        <textarea style={field} rows={6} disabled={busy} maxLength={2000} value={details} onChange={e => setDetails(e.target.value)} />
      </label>
      {phase === 'failed' && <p role="alert" style={{ color: t.danger }}>{copy.failed}</p>}
      <div>
        <button type="button" style={field} disabled={busy} onClick={close}>{tr('common_cancel')}</button>
        <button type="button" style={{ ...field, color: t.accent }} disabled={busy || !validReportDetails(details)} onClick={submit}>{copy.submit}</button>
      </div>
    </>}
  </dialog>;
}

export function RevokeAiConsent() {
  const copy = safetyCopy[currentLocale()];
  const t = useT();
  const [status, setStatus] = useState('');
  const api = safetyApi();
  if (!api) return null;
  return <>
    <button type="button" className="safety-link" style={{ color: t.danger }} onClick={async () => {
      try { await api.revoke(); setStatus(copy.revoked); } catch { setStatus(copy.failed); }
    }}>{copy.revoke}</button>
    {status && <p role="status" style={{ fontSize: 12, color: t.text2 }}>{status}</p>}
  </>;
}
