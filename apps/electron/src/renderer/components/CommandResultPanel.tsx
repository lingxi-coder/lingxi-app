import { tr } from '../i18n/locale';
import { useI18n } from '../i18n/useI18n';
import { useEffect, useLayoutEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import { commandName, commandPresentation, type CommandRunItem } from '../model/runItem';
import { useT } from '../theme/ThemeContext';
import type { UsagePanelSource } from './SessionUsage';
import { CommandBody } from './CommandOutput';
import { Icon } from './Icon';
import { CommandIcon } from './CommandIdentity';
import { commandPaletteColor } from './commandPaletteIcons';

const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;
type UsageModule = typeof import('./SessionUsage');
let loadedUsageModule: UsageModule | undefined;

/** Ephemeral utility output, intentionally independent of the conversation transcript. */
export function CommandResultPanel({ item, onClose, onDismiss = onClose, usageSource }: {
  item: CommandRunItem; usageSource?: UsagePanelSource; onClose(): void; onDismiss?(): void;
}) {
  const t = useT();
  useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const [maxHeight, setMaxHeight] = useState(448);
  const titleId = useId();
  const presentation = commandPresentation(item);
  const structuredUsage = !item.isError && commandName(item) === 'usage' && /^\s*\{/.test(item.output);
  const [usageModule, setUsageModule] = useState<UsageModule | null | undefined>(() => loadedUsageModule);
  useEffect(() => {
    if (!structuredUsage || usageModule !== undefined) return;
    let current = true;
    void import('./SessionUsage').then(
      (module) => {
        loadedUsageModule = module;
        if (current) setUsageModule(module);
      },
      () => { if (current) setUsageModule(null); },
    );
    return () => { current = false; };
  }, [structuredUsage, usageModule]);
  const report = useMemo(
    () => structuredUsage && usageModule ? usageModule.parseSessionUsage(item.output) : null,
    [structuredUsage, usageModule, item.output],
  );
  const loadingUsage = structuredUsage && usageModule === undefined;
  const SessionUsage = usageModule?.SessionUsage;
  const commandColor = commandPaletteColor(item.name, t.dark);
  useBrowserLayoutEffect(() => {
    const anchor = ref.current?.parentElement;
    if (!anchor) return;
    const measure = () => setMaxHeight(Math.max(0, anchor.getBoundingClientRect().top - 64));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(anchor);
    window.addEventListener('resize', measure);
    return () => { observer.disconnect(); window.removeEventListener('resize', measure); };
  }, []);
  useEffect(() => {
    const keyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    const pointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !ref.current?.contains(event.target)) onDismiss();
    };
    document.addEventListener('keydown', keyDown);
    document.addEventListener('pointerdown', pointerDown);
    return () => {
      document.removeEventListener('keydown', keyDown);
      document.removeEventListener('pointerdown', pointerDown);
    };
  }, [onClose, onDismiss]);
  return (
    <div ref={ref} className="command-utility-popover" role="dialog" aria-modal="false"
      aria-labelledby={titleId} data-command-name={commandName(item)}
      style={{ '--command-surface': t.surface, '--command-surface-muted': t.surfaceHover,
        '--command-text': t.text, '--command-text-muted': t.text3, '--command-ring': t.border,
        '--command-accent': item.isError ? t.danger : commandColor, '--command-danger': t.danger,
        '--command-identity-color': commandColor, '--command-available-height': `${maxHeight}px`,
      } as CSSProperties}>
      <header className="command-utility-header">
        <CommandIcon command={item.name} size={28} />
        <div className="command-utility-heading">
          <h2 id={titleId} data-error={item.isError || undefined}>
            {item.isError && <Icon name="shieldAlert" size={17} />}{report || loadingUsage ? tr('su_session_usage') : presentation.title}
          </h2>
          <p>{item.name || tr("slash_command_output_title")}</p>
        </div>
        <button type="button" aria-label={tr("desktop_ui_close_command")} onClick={onClose}><Icon name="x" size={18} /></button>
      </header>
      <div className="command-utility-content" role={item.isError ? 'alert' : undefined} aria-live={item.isError || report || loadingUsage ? undefined : 'polite'} data-error={item.isError || undefined}>
        {loadingUsage ? <p role="status">{tr('desktop_shell_reading')}</p> :
          report && SessionUsage ? <SessionUsage key={item.id} report={report} source={usageSource} /> :
          structuredUsage ? <pre className="command-result-pre mono">{item.output}</pre> : <CommandBody item={item} />}
      </div>
      {!report && !loadingUsage && <footer className="command-utility-footer">{tr('slash_result_temporary')}</footer>}
    </div>
  );
}
