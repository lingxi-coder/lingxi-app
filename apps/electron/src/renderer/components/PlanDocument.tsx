import { tr } from '../i18n/locale';
import { useI18n } from '../i18n/useI18n';
import { useState } from 'react';
import { useT } from '../theme/ThemeContext';
import { MarkdownContent } from './MarkdownContent';
import { Icon } from './Icon';
import type { SubmittedPlan } from '../bridge/submittedPlan';
export function PlanDocument({ content, status }: { content: string; status?: string }) {
  const t = useT();
  useI18n();
  const [copyStatus, setCopyStatus] = useState('');
  async function copy() {
    try {
      await (window.lingxi?.copyText(content) ?? navigator.clipboard.writeText(content));
      setCopyStatus("chat_message_copied");
    } catch { setCopyStatus("desktop_ui_copy_failed"); }
  }
  return <article style={{ padding: '20px 24px 40px', color: t.text, fontSize: 14, lineHeight: 1.7, overflowWrap: 'anywhere' }}>
    <button type="button" aria-label={tr("plan_document_copy")} onClick={() => void copy()} style={{ float: 'right', margin: '0 0 12px 16px', border: 0, background: 'transparent', color: t.text3, cursor: 'pointer', padding: 5 }}><Icon name="copy" size={16}/>{copyStatus && <span role="status">{tr(copyStatus)}</span>}</button>
    <MarkdownContent variant="plan" text={content}/>
    {status && <p role="status" style={{color:t.text3,fontSize:12,marginTop:24}}>{status}</p>}
  </article>;
}
export function PlanPreview({ content, status = 'submitted', writing = false, onOpen }: { content: string; status?: SubmittedPlan['status']; writing?: boolean; onOpen(): void }) {
 const t=useT();
  useI18n();
 const [copyStatus, setCopyStatus] = useState('');
 async function copy() {
   try {
     await (window.lingxi?.copyText(content) ?? navigator.clipboard.writeText(content));
     setCopyStatus("chat_message_copied");
   } catch { setCopyStatus("desktop_ui_copy_failed"); }
 }
 const hasContent = content.trim().length > 0;
 const label = status === 'failed' ? tr("desktop_ui_plan_failed")
   : status === 'rejected' ? tr("desktop_ui_plan_rejected")
   : status === 'pending' ? tr("desktop_ui_plan_pending")
   : status === 'approved' && !hasContent ? tr("desktop_ui_plan_exited")
   : writing && status === 'submitted' ? tr("chat_plan_document_writing") : tr("chat_summary_plan");
 return <div style={{position:'relative',width:'100%',border:`1px solid ${t.border}`,borderRadius:14,overflow:'hidden',padding:'16px 18px',background:'transparent'}}>
   <div style={{display:'flex',alignItems:'center',gap:8,color:t.text3,fontSize:13,marginBottom:18}}><Icon name="plan" size={18} stroke={1.5}/><span>{label}</span>
     {hasContent && <button type="button" aria-label={tr("plan_document_copy")} title={tr("plan_document_copy")} onClick={event => { event.stopPropagation(); void copy(); }} style={{position:'relative',zIndex:1,marginLeft:'auto',display:'flex',alignItems:'center',gap:6,border:0,background:'transparent',color:t.text3,cursor:'pointer',padding:5}}><Icon name="copy" size={16}/><span role="status" aria-live="polite">{tr(copyStatus)}</span></button>}
   </div>
   {hasContent ? <div style={{maxHeight:230,overflow:'hidden',maskImage:'linear-gradient(#000 65%, transparent)',fontSize:14,lineHeight:1.65}}><MarkdownContent variant="plan" text={content}/></div> : <p role="status" style={{margin:0,fontSize:14,lineHeight:1.65}}>{status === 'submitted' ? tr("desktop_ui_plan_preparing") : status === 'pending' ? tr("desktop_ui_approval_pending") : tr("desktop_ui_plan_missing")}</p>}
   {hasContent && <button type="button" aria-label={tr("desktop_ui_plan_open")} onClick={onOpen} style={{position:'absolute',inset:0,border:0,borderRadius:14,background:'transparent',cursor:'pointer'}}/>}
 </div>;
}
