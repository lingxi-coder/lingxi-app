import { useId, useRef, type ReactNode, type Ref } from 'react';
import { Icon, useIsoLayoutEffect, type IconName } from './ui';

export interface SettingsSection<Id extends string> { id: Id; text: string; icon: IconName }

export function PanelTabs<Id extends string>({ label, items, active, onSelect, vertical, id, className, scope }: {
  label: string;
  items: readonly { id: Id; text: string; icon?: IconName }[];
  active: Id;
  onSelect(id: Id): void;
  vertical?: boolean;
  id: string;
  className: string;
  scope?: boolean;
}) {
  return <div className={className} role="tablist" aria-label={label} aria-orientation={vertical ? 'vertical' : 'horizontal'}
    onKeyDown={event => {
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
      const index = buttons.indexOf(event.target as HTMLButtonElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : event.key === (vertical ? 'ArrowUp' : 'ArrowLeft') ? (index - 1 + buttons.length) % buttons.length
        : event.key === (vertical ? 'ArrowDown' : 'ArrowRight') ? (index + 1) % buttons.length : -1;
      if (index < 0 || next < 0) return;
      event.preventDefault();
      buttons[next]?.focus();
    }}>
    {items.map(item => <button key={item.id} type="button" role="tab" className={scope ? 'tw-tab' : undefined}
      id={id + '-' + item.id} tabIndex={active === item.id ? 0 : -1} aria-selected={active === item.id}
      aria-controls={scope ? id + '-body-' + item.id : id + '-body'} onClick={() => onSelect(item.id)}>
      {item.icon ? <Icon name={item.icon} /> : null}<span>{item.text}</span>
    </button>)}
  </div>;
}

export function SettingsLayout<Id extends string>({ label, sections, active, onSelect, heading, headingAction, children, tabs, vertical, inDialog }: {
  label: string;
  sections: readonly SettingsSection<Id>[];
  active: SettingsSection<Id>;
  onSelect(id: Id): void;
  heading?: Ref<HTMLHeadingElement>;
  headingAction?: ReactNode;
  children: ReactNode;
  tabs?: boolean;
  vertical?: boolean;
  inDialog?: boolean;
}) {
  const id = useId();
  const content = useRef<HTMLDivElement>(null);
  const navigation = useRef<HTMLElement>(null);
  useIsoLayoutEffect(() => {
    if (inDialog && content.current) content.current.scrollTop = 0;
  }, [active.id, inDialog]);
  useIsoLayoutEffect(() => {
    const nav = navigation.current;
    if (!inDialog || !nav) return;
    const revealCurrent = () => nav.querySelector('[aria-current="page"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    revealCurrent();
    const observer = new ResizeObserver(revealCurrent);
    observer.observe(nav);
    return () => observer.disconnect();
  }, [active.id, inDialog]);
  return <div className="tw-settings-layout">
    {tabs ? <PanelTabs label={label} items={sections} active={active.id} onSelect={onSelect} vertical={vertical} id={id} className="tw-settings-nav" />
      : <nav ref={navigation} className="tw-settings-nav" aria-label={label}>
      {inDialog ? null : <p>{label}</p>}
      {sections.map(item => <button key={item.id} type="button" aria-current={active.id === item.id ? 'page' : undefined}
        title={inDialog ? item.text : undefined} onClick={() => onSelect(item.id)}><Icon name={item.icon} />{inDialog ? <span>{item.text}</span> : item.text}</button>)}
    </nav>}
    <div ref={content} className="tw-settings-section" {...(tabs ? { role: 'tabpanel', id: id + '-body', 'aria-labelledby': id + '-' + active.id, tabIndex: 0 } : {})}>
      <div className="tw-settings-heading">
        <h2 ref={heading} tabIndex={-1}>{active.text}</h2>
        {headingAction}
      </div>
      {children}
    </div>
  </div>;
}

export function SettingsRole({ children, elevated = false }: { children: ReactNode; elevated?: boolean }) {
  return <span className="tw-settings-role" data-elevated={elevated || undefined}>{children}</span>;
}
