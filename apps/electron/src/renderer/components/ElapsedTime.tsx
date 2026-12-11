import { useEffect, useState } from 'react';
import { useI18n } from '../i18n/useI18n';
import { formatElapsed } from './ToolCall';

export function ElapsedTime({ startedAt, className }: { startedAt: number; className: string }) {
  const { tr } = useI18n();
  const [elapsed, setElapsed] = useState(() => Date.now() - startedAt);
  useEffect(() => {
    const update = () => setElapsed(Date.now() - startedAt);
    update();
    const timer = setInterval(update, 1_000);
    return () => clearInterval(timer);
  }, [startedAt]);

  return <span className={className} role="timer" aria-live="off"
    aria-label={tr('desktop_ui_elapsed', Math.max(0, Math.floor(elapsed / 1_000)))}>
    {formatElapsed(elapsed)}
  </span>;
}
