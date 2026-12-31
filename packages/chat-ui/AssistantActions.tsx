/** @jsxRuntime automatic */
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { composerMenuGlyph } from './ComposerMenuIcon';
import { markdownPlainText } from './markdownPlainText';
import { ResponseReactions, type ResponseReaction } from './responseReaction';

const reactions = createContext<ResponseReactions | null>(null);
export function ResponseReactionScope({ children }: { children: ReactNode }) {
  const [store] = useState(() => new ResponseReactions());
  return <reactions.Provider value={store}>{children}</reactions.Provider>;
}

type MenuItem = {
  label: string;
  icon: 'branch' | 'retry' | 'report' | 'copy' | 'good' | 'bad';
  disabled?: boolean;
  checked?: boolean;
  onSelect(): void;
};

interface Props {
  locale: string;
  tr?: (key: string) => string;
  dark?: boolean;
  messageKey: string;
  text: string;
  time?: string;
  model?: string;
  copy?: (text: string) => Promise<void>;
  speech?: { playing: boolean; disabled?: boolean; title?: string; toggle(): void };
  more?: readonly MenuItem[];
  onFeedback?: (reaction: ResponseReaction) => void;
}

// Native response paths keep their original coordinate systems.
const thumb = 'M6,8.2L9.6,4.6L10.55,1.7C11,0.3 14.05,1.15 13.5,4.5L12.85,8.15H16.55Q19.4,8.15 18.65,11L17.38,16.5Q16.94,18.65 14.67,18.65H9.15L6,17.82H3.32Q1.4,17.82 1.4,15.9V10.12Q1.4,8.2 3.32,8.2H6V17.82';
const glyphs = {
  copy: composerMenuGlyph('copy'),
  branch: <path d="M1.5 8h5a2 2 0 0 0 1.4-.6L13.5 2M10 2h3.5v3.5M8.5 10l5 4M10 14h3.5v-3.5" />,
  feedback: <path d="M3.2,5.05L4.95,2.8L5.45,1.15C5.76,0.2 7.56,0.85 7.27,2.85L6.94,5H8.9Q10.63,5 10.1,6.85L9.34,9.75Q9.05,11.1 7.63,11.1H4.75L3.2,10.62H2Q0.9,10.62 0.9,9.5V6.15Q0.9,5.05 2,5.05H3.2V10.62 M14.8,12.95L13.05,15.2L12.55,16.85C12.24,17.8 10.44,17.15 10.73,15.15L11.06,13H9.1 M12.48,6.9H13.25L14.8,7.38H16Q17.1,7.38 17.1,8.5V11.85Q17.1,12.95 16,12.95H14.8V7.38" />,
  good: <path d={thumb} />,
  bad: <path d={thumb} transform="rotate(180 10 10)" />,
  read: <path d="M3.1,4.5Q4.3,4.5 5.5,3.35L7.4,1.7Q9.35,0.1 9.35,2.8V13.2Q9.35,15.9 7.4,14.3L5.5,12.65Q4.3,11.5 3.1,11.5Q0.95,11.5 0.95,9.4V6.6Q0.95,4.5 3.1,4.5Z M12.05,5.55Q13.3,8 12.05,10.45 M14.35,4.3Q16.05,8 14.35,11.7" />,
  stop: <rect x="3" y="3" width="10" height="10" rx="2" fill="currentColor" />,
  more: <path strokeWidth="2.7" d="M2.35,8h0.01 M8,8h0.01 M13.65,8h0.01" />,
  retry: <path d="M2 7.5A6 6 0 1 1 3 12M2 3v4.5h4.5" />,
  report: <path d="m8 1 6 3v4c0 3-3 5-6 7-3-2-6-4-6-7V4zM8 4.5V8m0 3h.01" />,
  check: <path d="m2 8 4 4L14 4" />,
  error: <path d="m3 3 10 10M3 13 13 3" />,
};

function Glyph({ name, menu = false }: { name: keyof typeof glyphs; menu?: boolean }) {
  const box = name === 'copy' ? 24 : name === 'good' || name === 'bad' ? 20 : name === 'feedback' ? 18 : 16;
  // Center the entire toolbar in the same 24-unit grid as the user's Copy icon.
  const inset = menu ? 0 : (box - 24) / 2;
  const size = menu ? 16 : 13;
  const side = menu ? box : 24;
  return <svg aria-hidden="true" width={size} height={size} viewBox={`${inset} ${inset} ${side} ${side}`} fill="none"
    stroke="currentColor" strokeWidth={menu ? box * .075 : 1.7} strokeLinecap="round" strokeLinejoin="round">{glyphs[name]}</svg>;
}

function ActionMenu({ label, icon, items, dark, model }: {
  label: string; icon: keyof typeof glyphs; items: readonly MenuItem[]; dark?: boolean; model?: string;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = () => {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    const trigger = button.current, menu = panel.current;
    if (!open || !trigger || !menu) return;
    const doc = trigger.ownerDocument;
    const view = doc.defaultView!;
    const position = () => {
      const rect = trigger.getBoundingClientRect();
      const below = rect.bottom + 6;
      const top = below + menu.offsetHeight <= view.innerHeight - 8 ? below : rect.top - menu.offsetHeight - 6;
      menu.style.top = Math.max(8, top) + 'px';
      menu.style.left = Math.max(8, Math.min(rect.left, view.innerWidth - menu.offsetWidth - 8)) + 'px';
    };
    const dismiss = (event: Event) => {
      if (!menu.contains(event.target as Node) && !trigger.contains(event.target as Node)) setOpen(false);
    };
    position();
    menu.querySelector<HTMLElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    doc.addEventListener('pointerdown', dismiss, true);
    doc.addEventListener('focusin', dismiss, true);
    doc.addEventListener('scroll', dismiss, true);
    view.addEventListener('resize', position);
    return () => {
      doc.removeEventListener('pointerdown', dismiss, true);
      doc.removeEventListener('focusin', dismiss, true);
      doc.removeEventListener('scroll', dismiss, true);
      view.removeEventListener('resize', position);
    };
  }, [open]);

  const menu = open && <div ref={panel} className="assistant-action-menu" data-dark={dark} role="menu" id={id} aria-label={label}
    onKeyDown={event => {
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'));
      const i = buttons.indexOf(event.target as HTMLButtonElement);
      switch (event.key) {
        case 'Escape': close(); break;
        case 'Tab': close(); return;
        case 'ArrowDown': buttons[(i + 1) % buttons.length]?.focus(); break;
        case 'ArrowUp': buttons[(i + buttons.length - 1) % buttons.length]?.focus(); break;
        case 'Home': buttons[0]?.focus(); break;
        case 'End': buttons.at(-1)?.focus(); break;
        default: return;
      }
      event.preventDefault();
      event.stopPropagation();
    }}>
    {items.map(item => <button type="button" key={item.icon} role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
      aria-checked={item.checked} disabled={item.disabled} tabIndex={-1} onClick={() => { close(); item.onSelect(); }}>
      <Glyph name={item.icon} menu />{item.label}{item.checked && <Glyph name="check" menu />}
    </button>)}
    {model && <small title={model}>{model}</small>}
  </div>;

  return <>
    <button ref={button} type="button" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open}
      data-rated={icon === 'good' || icon === 'bad' || undefined} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}
      onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true); } }}>
      <Glyph name={icon} />
    </button>
    {menu && (button.current ? createPortal(menu, button.current.ownerDocument.body) : menu)}
  </>;
}

export function AssistantActions(props: Props) {
  return <MessageActions key={props.messageKey} {...props} />;
}

function MessageActions({ locale, tr, dark, messageKey, text, time, model, copy, speech, more, onFeedback }: Props) {
  const scope = useContext(reactions);
  const [store] = useState(() => scope ?? new ResponseReactions());
  const [rating, setRating] = useState(() => store.get(messageKey)?.rating ?? 'none');
  const [result, setResult] = useState<'check' | 'error'>();
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const t = (key: string, en: string, zh: string) => tr?.(key) ?? (locale === 'zh' ? zh : en);
  const copyText = async (value: string) => {
    try {
      if (copy) await copy(value);
      else await navigator.clipboard.writeText(value);
      setResult('check');
    } catch { setResult('error'); }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setResult(undefined), 1800);
  };
  const choose = (choice: 'good' | 'bad') => {
    const next = store.choose(messageKey, choice);
    setRating(next.rating);
    if (next.response_id) onFeedback?.(next);
  };
  const copyLabel = t('chat_message_copy', 'Copy', '复制');
  const status = result === 'check' ? t('chat_message_copied', 'Copied', '已复制')
    : result === 'error' ? t('chat_copy_failed', 'Couldn’t copy to the clipboard.', '复制失败') : '';
  const read = speech?.playing ? t('chat_response_stop', 'Stop reading', '停止朗读') : t('audio_settings_output', 'Read aloud', '朗读');
  const good = t('chat_response_good', 'Good response', '回答得好');
  const bad = t('chat_response_bad', 'Bad response', '回答得不好');
  const feedback = t('chat_response_feedback', 'Rate response', '评价回答');
  const moreActions = [...(more ?? [])];
  if (!moreActions.some(item => item.icon === 'branch' && !item.disabled)) {
    moreActions.push({ label: t('chat_response_copy_plain', 'Copy as plain text', '复制为纯文本'), icon: 'copy',
      onSelect: () => void copyText(markdownPlainText(text, true)) });
  }
  return <div className="assistant-actions" data-dark={dark}>
    <button type="button" aria-label={copyLabel} title={status || copyLabel} onClick={() => void copyText(text)}>
      <Glyph name={result ?? 'copy'} />
    </button>
    <ActionMenu dark={dark} label={rating === 'none' ? feedback : feedback + ' · ' + (rating === 'good' ? good : bad)}
      icon={rating === 'none' ? 'feedback' : rating} items={[
        { label: good, icon: 'good', checked: rating === 'good', onSelect: () => choose('good') },
        { label: bad, icon: 'bad', checked: rating === 'bad', onSelect: () => choose('bad') },
      ]} />
    <button type="button" aria-label={read} title={speech?.title || read} disabled={!speech || speech.disabled} onClick={speech?.toggle}>
      <Glyph name={speech?.playing ? 'stop' : 'read'} />
    </button>
    <ActionMenu dark={dark} label={t('composer_more', 'More', '更多')} icon="more" model={model} items={moreActions} />
    {time && <time>{time}</time>}
    <span aria-live="polite">{status}</span>
  </div>;
}
