import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useTeamsText } from './i18n.js';
import { Icon, nextEnabled, useIsoLayoutEffect } from './ui';
import { messageStyles } from './message-format.js';

export type FormatAction = keyof typeof messageStyles;
const actions = [
  ['bold', 'B', 'tw_format_bold'], ['italic', 'I', 'tw_format_italic'],
  ['underline', 'U', 'tw_format_underline'], ['strikeThrough', 'S', 'tw_format_strike'],
] as const;

export function ComposerActions({ locale, onOpen, onAttach, onMention, onAddData, onAddVisualization, onFormat, activeStyles, canAttachVideo }: {
  locale: string;
  onOpen(): void;
  onAttach?: (kind: 'photos' | 'video' | 'files') => void;
  canAttachVideo?: boolean;
  onMention?: () => void;
  onAddData?: () => void;
  onAddVisualization?: () => void;
  onFormat(action: FormatAction): void;
  activeStyles: number;
}) {
  const t = useTeamsText(locale);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<'add' | 'format'>();
  const items = () => Array.from(root.current?.querySelectorAll<HTMLButtonElement>('button[role^="menuitem"]') ?? []);

  useIsoLayoutEffect(() => {
    if (menu) root.current?.querySelector<HTMLButtonElement>('button[role^="menuitem"]')?.focus();
  }, [menu]);

  useEffect(() => {
    if (!menu || !root.current) return;
    const document = root.current.ownerDocument;
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setMenu(undefined);
    };
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('focusin', dismiss);
    };
  }, [menu]);

  const hasAddActions = Boolean(onAttach || onMention || onAddData || onAddVisualization);
  const open = () => {
    onOpen();
    setMenu(hasAddActions ? 'add' : 'format');
  };

  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!menu) return;
    const buttons = items(), index = buttons.indexOf(event.target as HTMLButtonElement);
    const direction = event.key === 'ArrowDown' ? 1 : -1;
    switch (event.key) {
      case 'ArrowDown': case 'ArrowUp':
        buttons[nextEnabled(buttons, index < 0 && direction < 0 ? 0 : index, direction)]?.focus();
        break;
      case 'Home': buttons[0]?.focus(); break;
      case 'End': buttons.at(-1)?.focus(); break;
      case 'ArrowRight':
        if (menu !== 'add' || buttons[index]?.getAttribute('aria-haspopup') !== 'menu') return;
        setMenu('format');
        break;
      case 'ArrowLeft':
        if (menu !== 'format' || !hasAddActions) return;
        setMenu('add');
        break;
      case 'Escape':
        setMenu(undefined);
        trigger.current?.focus();
        break;
      case 'Tab':
        trigger.current?.focus();
        setMenu(undefined);
        return;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  const openFromTrigger = (action: () => void) => {
    trigger.current?.focus();
    setMenu(undefined);
    action();
  };
  const label = t('tw_composer_add');
  const format = t('tw_composer_format');
  return <div ref={root} className="tw-compose-actions" onKeyDown={keys}>
    <button ref={trigger} type="button" className="tw-icon-btn tw-compose-add" aria-label={label} title={label} aria-haspopup="menu"
      aria-expanded={!!menu} aria-controls={menu ? id : undefined}
      onMouseDown={event => event.preventDefault()}
      onKeyDown={event => {
        if (!menu && event.key === 'ArrowDown') { event.preventDefault(); open(); }
      }}
      onClick={() => { if (menu) { setMenu(undefined); trigger.current?.focus(); } else open(); }}><Icon name="plus" size={19} /></button>
    {menu ? <div id={id} role="menu" aria-label={menu === 'add' ? label : format} className="tw-compose-menu" data-page={menu} key={menu}>
      {menu === 'add' ? <>
        {onAttach ? <>
          <button type="button" role="menuitem" tabIndex={-1} onClick={() => openFromTrigger(() => onAttach('photos'))}>
            <span className="tw-compose-menu-icon"><Icon name="image" size={17} /></span>{t('teams_file_add_photos')}
          </button>
          {canAttachVideo && <button type="button" role="menuitem" tabIndex={-1} onClick={() => openFromTrigger(() => onAttach('video'))}>
            <span className="tw-compose-menu-icon"><Icon name="playCircle" size={17} /></span>{t('teams_media_add_video')}
          </button>}
          <button type="button" role="menuitem" tabIndex={-1} title={t('tw_composer_attach')}
            onClick={() => openFromTrigger(() => onAttach('files'))}>
            <span className="tw-compose-menu-icon"><Icon name="clip" size={17} /></span>{t('teams_file_add_documents')}
          </button>
        </> : null}
        {onMention ? <button type="button" role="menuitem" tabIndex={-1} onClick={() => { setMenu(undefined); onMention(); }}>
          <span className="tw-compose-menu-icon" aria-hidden="true">@</span>{t('teams_composer_mention')}
        </button> : null}
        {onAddData ? <button type="button" role="menuitem" tabIndex={-1} aria-haspopup="dialog" onClick={() => openFromTrigger(onAddData)}>
          <span className="tw-compose-menu-icon"><Icon name="dataset" size={17} /></span>{t('tw_dataset_add')}
        </button> : null}
        {onAddVisualization ? <button type="button" role="menuitem" tabIndex={-1} aria-haspopup="dialog" onClick={() => openFromTrigger(onAddVisualization)}>
          <span className="tw-compose-menu-icon"><Icon name="views" size={17} /></span>{t('teams_visualization_add')}
        </button> : null}
        <button type="button" role="menuitem" tabIndex={-1} aria-haspopup="menu" onClick={() => setMenu('format')}>
          <span className="tw-compose-menu-icon tw-compose-menu-letters" aria-hidden="true">Aa</span>{format}
          <span className="tw-compose-menu-next" aria-hidden="true">›</span>
        </button>
      </> : <>
        {hasAddActions ? <button type="button" role="menuitem" tabIndex={-1} className="tw-compose-menu-back" onClick={() => setMenu('add')}>
          <span aria-hidden="true">‹</span>{t('remote_back')}
        </button> : null}
        {actions.map(([action, glyph, title]) => {
          const checked = Boolean(activeStyles & messageStyles[action]);
          return <button key={action} type="button" role="menuitemcheckbox" aria-checked={checked} tabIndex={-1}
            onClick={() => { setMenu(undefined); onFormat(action); }}>
            <span className="tw-compose-menu-icon tw-compose-format-symbol" data-style={action} aria-hidden="true">{glyph}</span>{t(title)}
            {checked ? <Icon name="check" size={16} /> : null}
          </button>;
        })}
      </>}
    </div> : null}
  </div>;
}
